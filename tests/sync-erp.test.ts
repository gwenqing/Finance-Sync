/**
 * 同步 Lambda 的分层测试。
 *
 * 策略：
 *   - fetcher：用临时快照文件验证增量过滤（lastModifiedGte）与翻页逐条产出。
 *   - repository：用 aws-sdk-client-mock 验证 cursor 读写、幂等 upsert 的 Key/属性。
 *   - service：注入假 fetcher + 假 repository，验证编排顺序与「游标只在成功后推进」。
 */

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockClient } from "aws-sdk-client-mock";
import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  MockErpFetcher,
  type ErpDeletedInvoice,
  type ErpFetcher,
  type ErpInvoice,
  type ErpPage,
  type ErpSupplier,
} from "../src/sync-erp/fetcher.js";
import { RandomErpFetcher } from "../src/sync-erp/random-fetcher.js";
import { SyncRepository } from "../src/sync-erp/repository.js";
import { SyncService } from "../src/sync-erp/service.js";
import { getDocClient } from "../src/shared/dynamo.js";

// --------------------------------------------------------------------------- //
// fetcher：增量过滤 + 翻页
// --------------------------------------------------------------------------- //
describe("MockErpFetcher", () => {
  const dir = mkdtempSync(join(tmpdir(), "erp-snap-"));
  const snapshotPath = join(dir, "snap.json");

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function writeSnapshot(snapshot: unknown) {
    writeFileSync(snapshotPath, JSON.stringify(snapshot));
  }

  async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const x of it) out.push(x);
    return out;
  }

  it("无游标时全量产出，且跨页逐条取全", async () => {
    writeSnapshot({
      suppliers: [],
      invoices: [
        mkInvoice("A", "2026-01-01"),
        mkInvoice("B", "2026-02-01"),
        mkInvoice("C", "2026-03-01"),
      ],
    });
    const fetcher = new MockErpFetcher(snapshotPath);

    const invoices = await collect(fetcher.fetchInvoices({}));
    expect(invoices.map((i) => i.id)).toEqual(["A", "B", "C"]);
  });

  it("有游标时只产出 last_modified_at >= 游标 的记录", async () => {
    writeSnapshot({
      suppliers: [],
      invoices: [
        mkInvoice("A", "2026-01-01", "2026-01-01T00:00:00Z"),
        mkInvoice("B", "2026-02-01", "2026-06-01T00:00:00Z"),
      ],
    });
    const fetcher = new MockErpFetcher(snapshotPath);

    const invoices = await collect(
      fetcher.fetchInvoices({ lastModifiedGte: "2026-05-01T00:00:00Z" }),
    );
    expect(invoices.map((i) => i.id)).toEqual(["B"]);
  });

  it("已删除发票从 deleted_invoices 单独产出", async () => {
    writeSnapshot({
      suppliers: [],
      invoices: [],
      deleted_invoices: [
        {
          id: "X",
          supplier_id: "SUP001",
          issue_date: "2026-01-01",
          deleted_at: "2026-06-02T00:00:00Z",
          last_modified_at: "2026-06-02T00:00:00Z",
        } satisfies ErpDeletedInvoice,
      ],
    });
    const fetcher = new MockErpFetcher(snapshotPath);

    const deleted = await collect(fetcher.fetchDeletedInvoices({}));
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.id).toBe("X");
  });
});

// --------------------------------------------------------------------------- //
// RandomErpFetcher：现造随机数据，注入固定 rng 保证可复现
// --------------------------------------------------------------------------- //
describe("RandomErpFetcher", () => {
  async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const x of it) out.push(x);
    return out;
  }

  /** 把一串固定值做成可复现的 rng；用尽后回落到末值，避免 NaN。 */
  function seqRng(values: number[]): () => number {
    let i = 0;
    return () => values[Math.min(i++, values.length - 1)] ?? 0;
  }

  it("按 supplierCount / maxInvoicesPerSupplier 生成对应数量", async () => {
    const fetcher = new RandomErpFetcher({
      supplierCount: 2,
      maxInvoicesPerSupplier: 1, // randInt(1,1) 恒为 1，发票数确定
      deletedProbability: 0,
      rng: () => 0,
    });

    const suppliers = await collect(fetcher.fetchSuppliers({}));
    const invoices = await collect(fetcher.fetchInvoices({}));

    expect(suppliers).toHaveLength(2);
    expect(invoices).toHaveLength(2); // 2 个供应商 × 每个 1 张
  });

  it("金额是两位小数的 String，不经过 number", async () => {
    const fetcher = new RandomErpFetcher({
      supplierCount: 1,
      maxInvoicesPerSupplier: 1,
      deletedProbability: 0,
      rng: () => 0,
    });

    const [invoice] = await collect(fetcher.fetchInvoices({}));
    expect(typeof invoice?.amount).toBe("string");
    expect(invoice?.amount).toMatch(/^\d+\.\d{2}$/);
  });

  it("issue_date 是零填充 ISO YYYY-MM-DD（保证 SK 字典序排序）", async () => {
    const fetcher = new RandomErpFetcher({
      supplierCount: 1,
      maxInvoicesPerSupplier: 1,
      deletedProbability: 0,
      rng: () => 0,
    });

    const [invoice] = await collect(fetcher.fetchInvoices({}));
    expect(invoice?.issue_date).toMatch(/^2026-\d{2}-\d{2}$/);
  });

  it("last_modified_at 落在最近窗口内，增量游标能拉到", async () => {
    const before = Date.now();
    const fetcher = new RandomErpFetcher({
      supplierCount: 1,
      maxInvoicesPerSupplier: 1,
      deletedProbability: 0,
      rng: () => 0,
    });

    const [invoice] = await collect(fetcher.fetchInvoices({}));
    const modifiedMs = Date.parse(invoice!.last_modified_at);
    // 落在 [now-60s, now] 区间：不早于 60s 前，不晚于生成时刻。
    expect(modifiedMs).toBeGreaterThanOrEqual(before - 60_000);
    expect(modifiedMs).toBeLessThanOrEqual(Date.now());
  });

  it("发票的 supplier_id 必落在已生成的供应商集合内（共用同一批快照）", async () => {
    const fetcher = new RandomErpFetcher({
      supplierCount: 3,
      maxInvoicesPerSupplier: 2,
      deletedProbability: 0,
      // 让 supplier id 片段各不相同，避免恒定 rng 把 3 个供应商 id 撞成同一个
      rng: seqRng([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]),
    });

    const suppliers = await collect(fetcher.fetchSuppliers({}));
    const invoices = await collect(fetcher.fetchInvoices({}));

    const supplierIds = new Set(suppliers.map((s) => s.id));
    for (const inv of invoices) {
      expect(supplierIds.has(inv.supplier_id)).toBe(true);
    }
  });

  it("deletedProbability=1 → 每张发票都造 tombstone；=0 → 不造", async () => {
    const always = new RandomErpFetcher({
      supplierCount: 1,
      maxInvoicesPerSupplier: 2,
      deletedProbability: 1,
      rng: () => 0,
    });
    const never = new RandomErpFetcher({
      supplierCount: 1,
      maxInvoicesPerSupplier: 2,
      deletedProbability: 0,
      rng: () => 0,
    });

    const alwaysInvoices = await collect(always.fetchInvoices({}));
    const alwaysDeleted = await collect(always.fetchDeletedInvoices({}));
    const neverDeleted = await collect(never.fetchDeletedInvoices({}));

    expect(alwaysDeleted).toHaveLength(alwaysInvoices.length);
    // tombstone 必须携带 supplier_id 与 issue_date（定位业务表 SK 所需）。
    expect(alwaysDeleted[0]?.supplier_id).toBeTruthy();
    expect(alwaysDeleted[0]?.issue_date).toMatch(/^2026-\d{2}-\d{2}$/);
    expect(neverDeleted).toHaveLength(0);
  });

  it("同一实例多次取数返回同一批数据（snapshot 缓存）", async () => {
    const fetcher = new RandomErpFetcher({
      supplierCount: 2,
      maxInvoicesPerSupplier: 2,
      deletedProbability: 0,
      rng: seqRng([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]),
    });

    const first = await collect(fetcher.fetchInvoices({}));
    const second = await collect(fetcher.fetchInvoices({}));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});

// --------------------------------------------------------------------------- //
// repository：cursor + upsert
// --------------------------------------------------------------------------- //
describe("SyncRepository", () => {
  const docMock = mockClient(getDocClient());
  beforeEach(() => docMock.reset());

  it("getCursor 读 SyncStateTable 的 CURSOR#<entity>，无记录返回 undefined", async () => {
    docMock.on(GetCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    const cursor = await repo.getCursor("INVOICE");

    expect(cursor).toBeUndefined();
    const call = docMock.commandCalls(GetCommand)[0]?.args[0].input;
    expect(call?.TableName).toBe("sync-table");
    expect(call?.Key).toEqual({ sync_key: "CURSOR#INVOICE" });
  });

  it("upsertInvoice 写 PK/SK 与 String 金额", async () => {
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.upsertInvoice(mkInvoice("INV001", "2026-01-15"));

    const call = docMock.commandCalls(PutCommand)[0]?.args[0].input;
    expect(call?.TableName).toBe("finance-table");
    const item = call?.Item;
    expect(item?.PK).toBe("SUPPLIER#SUP001");
    expect(item?.SK).toBe("INVOICE#2026-01-15#INV001");
    expect(item?.amount).toBe("10.00");
    expect(typeof item?.amount).toBe("string");
    // 版本守卫：仅当不存在旧 item 或传入版本不更旧时才覆盖（防 SQS 乱序复活）。
    expect(call?.ConditionExpression).toBe(
      "attribute_not_exists(PK) OR last_modified_at <= :lma",
    );
    expect(call?.ExpressionAttributeValues?.[":lma"]).toBe(
      "2026-01-01T00:00:00Z",
    );
  });

  it("tombstoneInvoice 写 is_deleted + last_modified_at，并带版本守卫", async () => {
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.tombstoneInvoice(
      "SUP001",
      "2026-01-15",
      "INV001",
      "2026-06-02T00:00:00Z",
      "2026-06-02T00:00:00Z",
    );

    const item = docMock.commandCalls(PutCommand)[0]?.args[0].input.Item;
    expect(item?.is_deleted).toBe(true);
    expect(item?.deleted_at).toBe("2026-06-02T00:00:00Z");
    // tombstone 必须存 last_modified_at，否则守卫无版本可比、无法挡住晚到的活跃 upsert。
    expect(item?.last_modified_at).toBe("2026-06-02T00:00:00Z");
  });

  it("版本守卫失败（ConditionalCheckFailedException）当 no-op 吞掉，不抛错", async () => {
    const err = new Error("The conditional request failed");
    err.name = "ConditionalCheckFailedException";
    docMock.on(PutCommand).rejects(err);
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    // 过期的活跃记录晚到、表里已是更新的 tombstone —— 写入被守卫拒绝，应当静默返回。
    await expect(
      repo.upsertInvoice(mkInvoice("INV001", "2026-01-15")),
    ).resolves.toBeUndefined();
  });

  it("completeSyncRun：内联路径(pages_queued=0)立即推进游标", async () => {
    docMock.on(GetCommand).resolves({});
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.completeSyncRun({
      sync_run_id: "RUN1",
      cursor_from: undefined,
      started_at: "2026-06-09T00:00:00Z",
      finished_at: "2026-06-09T00:00:01Z",
      cursor_to: "2026-06-09T00:00:00Z",
      suppliers_upserted: 0,
      invoices_upserted: 1,
      invoices_deleted: 0,
      raw_files_archived: 0,
      pages_queued: 0,
    });

    const cursorPut = docMock
      .commandCalls(PutCommand)
      .find((c) => (c.args[0].input.Item as { sync_key?: string })?.sync_key === "CURSOR#INVOICE");
    expect(cursorPut).toBeDefined();
    expect(
      (cursorPut?.args[0].input.Item as { last_successful_sync_at?: string })
        ?.last_successful_sync_at,
    ).toBe("2026-06-09T00:00:00Z");
  });

  it("completeSyncRun：入队路径(pages_queued>0)不推进游标，只记候选游标", async () => {
    // 缺陷 A 修复后：QUEUED 路径用 UpdateItem 写 RUN#（不整条覆盖、不清计数），
    // 写完读一次 run 评估提升。这里 run 计数未到位（projected<queued），不应提升。
    docMock.on(UpdateCommand).resolves({});
    docMock.on(GetCommand).resolves({
      Item: {
        sync_key: "RUN#RUN1",
        pages_queued: 2,
        projected_pages: 0,
        failed_pages: 0,
        candidate_cursor: "2026-06-09T00:00:00Z",
        cursor_promoted: false,
        status: "QUEUED",
      },
    });
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.completeSyncRun({
      sync_run_id: "RUN1",
      cursor_from: undefined,
      started_at: "2026-06-09T00:00:00Z",
      finished_at: "2026-06-09T00:00:01Z",
      cursor_to: "2026-06-09T00:00:00Z",
      suppliers_upserted: 0,
      invoices_upserted: 0,
      invoices_deleted: 0,
      raw_files_archived: 2,
      pages_queued: 2,
    });

    // 关键：入队时绝不能写 CURSOR#（否则 page 进 DLQ 就丢数据）。
    expect(
      docMock
        .commandCalls(PutCommand)
        .some((c) => (c.args[0].input.Item as { sync_key?: string })?.sync_key === "CURSOR#INVOICE"),
    ).toBe(false);
    // RUN# 用 UpdateItem 写候选游标与 QUEUED 状态，不整条覆盖计数字段。
    const runUpdate = docMock
      .commandCalls(UpdateCommand)
      .find((c) => (c.args[0].input.Key as { sync_key?: string })?.sync_key === "RUN#RUN1");
    expect(runUpdate).toBeDefined();
    const values = runUpdate?.args[0].input.ExpressionAttributeValues as Record<string, unknown>;
    expect(values?.[":status"]).toBe("QUEUED");
    expect(values?.[":cursor"]).toBe("2026-06-09T00:00:00Z");
    // UpdateExpression 不能直接 SET projected_pages/failed_pages（只能 if_not_exists 初始化）。
    const expr = runUpdate?.args[0].input.UpdateExpression as string;
    expect(expr).not.toMatch(/SET[^]*\bprojected_pages = :/);
  });

  it("markPageProjected：最后一页 PROJECTED 时把候选游标提升为 CURSOR#", async () => {
    // run 已 QUEUED：2 页，已投影 1 页，本次投影第 2 页 → 全部完成 → 提升游标。
    // 缺陷 A 修复后：putPageStatus 用 UpdateItem(ALL_OLD) 拿旧状态；addRunPageCounts
    // 用原子 ADD(ALL_NEW) 返回自增后的 run 记录，据此评估提升。
    docMock.on(UpdateCommand).callsFake((input) => {
      if (input.UpdateExpression?.startsWith("ADD")) {
        // ADD 后返回全部 page 已投影的 run 记录（projected=2 == pages_queued）。
        return {
          Attributes: {
            sync_key: "RUN#RUN1",
            sync_run_id: "RUN1",
            pages_queued: 2,
            projected_pages: 2,
            failed_pages: 0,
            candidate_cursor: "2026-06-09T00:00:00Z",
            cursor_promoted: false,
            status: "QUEUED",
          },
        };
      }
      // putPageStatus / 状态推进 / 提升锁：返回旧状态为空（首次写该 page）。
      return { Attributes: {} };
    });
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.markPageProjected({
      sync_run_id: "RUN1",
      entity: "invoices",
      page_no: 2,
      raw_file_id: "raw_x",
      record_count: 1,
      projected_at: "2026-06-09T00:00:02Z",
    });

    // 游标提升仍走 setCursor（PutCommand 写 CURSOR#INVOICE）。
    const cursorPut = docMock
      .commandCalls(PutCommand)
      .find((c) => (c.args[0].input.Item as { sync_key?: string })?.sync_key === "CURSOR#INVOICE");
    expect(cursorPut).toBeDefined();
    expect(
      (cursorPut?.args[0].input.Item as { last_successful_sync_at?: string })
        ?.last_successful_sync_at,
    ).toBe("2026-06-09T00:00:00Z");
  });

  it("markPageFailed：有页失败则停在 PARTIAL_FAILED，绝不提升游标", async () => {
    // ADD 后返回 projected=1 + failed=1 == pages_queued=2 → 全部完成但有失败 → 不提升。
    docMock.on(UpdateCommand).callsFake((input) => {
      if (input.UpdateExpression?.startsWith("ADD")) {
        return {
          Attributes: {
            sync_key: "RUN#RUN1",
            sync_run_id: "RUN1",
            pages_queued: 2,
            projected_pages: 1,
            failed_pages: 1,
            candidate_cursor: "2026-06-09T00:00:00Z",
            cursor_promoted: false,
            status: "QUEUED",
          },
        };
      }
      return { Attributes: {} };
    });
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.markPageFailed({
      sync_run_id: "RUN1",
      entity: "invoices",
      page_no: 2,
      raw_file_id: "raw_x",
      error_type: "Error",
      error_message: "boom",
      failed_at: "2026-06-09T00:00:02Z",
    });

    // 一页失败（最终会进 DLQ）→ 游标必须原地不动，下轮从 ERP 安全重拉。
    expect(
      docMock
        .commandCalls(PutCommand)
        .some((c) => (c.args[0].input.Item as { sync_key?: string })?.sync_key === "CURSOR#INVOICE"),
    ).toBe(false);
    // 状态推进到 PARTIAL_FAILED（条件写 UpdateItem，仅当当前 QUEUED）。
    const statusUpdate = docMock
      .commandCalls(UpdateCommand)
      .find(
        (c) =>
          (c.args[0].input.ExpressionAttributeValues as Record<string, unknown>)?.[":next"] ===
          "PARTIAL_FAILED",
      );
    expect(statusUpdate).toBeDefined();
  });

  it("缺陷 A：run 计数用原子 ADD（非 read-modify-write），并发投影不丢自增", async () => {
    docMock.on(UpdateCommand).callsFake((input) => {
      if (input.UpdateExpression?.startsWith("ADD")) {
        // 计数未到位（projected=1 < queued=3），不触发提升。
        return {
          Attributes: {
            sync_key: "RUN#RUN1",
            sync_run_id: "RUN1",
            pages_queued: 3,
            projected_pages: 1,
            failed_pages: 0,
            candidate_cursor: "2026-06-09T00:00:00Z",
            cursor_promoted: false,
            status: "QUEUED",
          },
        };
      }
      return { Attributes: {} };
    });
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.markPageProjected({
      sync_run_id: "RUN1",
      entity: "invoices",
      page_no: 1,
      raw_file_id: "raw_x",
      record_count: 1,
      projected_at: "2026-06-09T00:00:02Z",
    });

    // 计数自增必须是原子 ADD，而不是先 Get 再 Put 整条覆盖（后者并发会丢更新）。
    const addCall = docMock
      .commandCalls(UpdateCommand)
      .find((c) => (c.args[0].input.UpdateExpression as string)?.startsWith("ADD"));
    expect(addCall).toBeDefined();
    expect(addCall?.args[0].input.UpdateExpression).toContain("projected_pages :pd");
    // ADD 只在 run 记录存在时执行，不凭空建半条记录。
    expect(addCall?.args[0].input.ConditionExpression).toBe("attribute_exists(sync_key)");
    // 计数未到位 → 不提升游标。
    expect(
      docMock
        .commandCalls(PutCommand)
        .some((c) => (c.args[0].input.Item as { sync_key?: string })?.sync_key === "CURSOR#INVOICE"),
    ).toBe(false);
  });

  it("缺陷 A：同一 page 重投（旧状态已 PROJECTED）不重复计数（幂等）", async () => {
    let addCalled = false;
    docMock.on(UpdateCommand).callsFake((input) => {
      if (input.UpdateExpression?.startsWith("ADD")) {
        addCalled = true;
        return { Attributes: {} };
      }
      // putPageStatus 返回旧状态已是 PROJECTED → 调用方应跳过计数。
      return { Attributes: { status: "PROJECTED" } };
    });
    docMock.on(PutCommand).resolves({});
    const repo = new SyncRepository(getDocClient(), "finance-table", "sync-table");

    await repo.markPageProjected({
      sync_run_id: "RUN1",
      entity: "invoices",
      page_no: 1,
      raw_file_id: "raw_x",
      record_count: 1,
      projected_at: "2026-06-09T00:00:02Z",
    });

    expect(addCalled).toBe(false); // 旧状态已 PROJECTED，不再 ADD
  });
});

// --------------------------------------------------------------------------- //
// service：编排顺序 + 游标推进时机
// --------------------------------------------------------------------------- //
describe("SyncService", () => {
  function fakeFetcher(data: {
    suppliers?: ErpSupplier[];
    invoices?: ErpInvoice[];
    deleted?: ErpDeletedInvoice[];
  }): ErpFetcher {
    async function* gen<T>(items: T[]): AsyncIterable<T> {
      for (const x of items) yield x;
    }
    async function* pageGen<T>(
      entity: ErpPage<T>["entity"],
      items: T[],
    ): AsyncIterable<ErpPage<T>> {
      if (items.length === 0) return;
      yield {
        entity,
        pageNo: 1,
        raw: { results: items },
        records: items,
      };
    }
    return {
      fetchSuppliers: () => gen(data.suppliers ?? []),
      fetchInvoices: () => gen(data.invoices ?? []),
      fetchDeletedInvoices: () => gen(data.deleted ?? []),
      fetchSupplierPages: () => pageGen("suppliers", data.suppliers ?? []),
      fetchInvoicePages: () => pageGen("invoices", data.invoices ?? []),
      fetchDeletedInvoicePages: () =>
        pageGen("deleted_invoices", data.deleted ?? []),
    };
  }

  it("拉取→落库→推进游标，报告计数正确", async () => {
    const repo = {
      getCursor: vi.fn().mockResolvedValue(undefined),
      setCursor: vi.fn().mockResolvedValue(undefined),
      startSyncRun: vi.fn().mockResolvedValue(undefined),
      completeSyncRun: vi.fn().mockResolvedValue(undefined),
      failSyncRun: vi.fn().mockResolvedValue(undefined),
      upsertSupplier: vi.fn().mockResolvedValue(undefined),
      upsertInvoice: vi.fn().mockResolvedValue(undefined),
      tombstoneInvoice: vi.fn().mockResolvedValue(undefined),
    } as unknown as SyncRepository;
    const fetcher = fakeFetcher({
      suppliers: [mkSupplier("SUP001")],
      invoices: [mkInvoice("INV001", "2026-01-15")],
      deleted: [
        {
          id: "INV999",
          supplier_id: "SUP001",
          issue_date: "2026-01-01",
          deleted_at: "2026-06-02T00:00:00Z",
          last_modified_at: "2026-06-02T00:00:00Z",
        },
      ],
    });

    const report = await new SyncService(fetcher, repo).run();

    expect(report.suppliers_upserted).toBe(1);
    expect(report.invoices_upserted).toBe(1);
    expect(report.invoices_deleted).toBe(1);
    expect(report.raw_files_archived).toBe(0);
    expect(report.sync_run_id).toBeTruthy();
    expect(repo.startSyncRun).toHaveBeenCalledOnce();
    expect(repo.completeSyncRun).toHaveBeenCalledOnce();
    expect(repo.failSyncRun).not.toHaveBeenCalled();
    // 游标推进不再由 service 直接做（已下沉到 repository.completeSyncRun）。
    // service 的契约是：把本轮候选游标（cursor_to）交给 completeSyncRun。
    expect(repo.setCursor).not.toHaveBeenCalled();
    const completeArg = (repo.completeSyncRun as unknown as Mock).mock
      .calls[0][0] as { cursor_to: string; pages_queued: number };
    expect(completeArg.cursor_to).toBe(report.cursor_to);
    expect(completeArg.pages_queued).toBe(0);
  });

  it("落库失败则不推进游标（下轮可安全重试）", async () => {
    const repo = {
      getCursor: vi.fn().mockResolvedValue(undefined),
      setCursor: vi.fn().mockResolvedValue(undefined),
      startSyncRun: vi.fn().mockResolvedValue(undefined),
      completeSyncRun: vi.fn().mockResolvedValue(undefined),
      failSyncRun: vi.fn().mockResolvedValue(undefined),
      upsertSupplier: vi.fn().mockResolvedValue(undefined),
      upsertInvoice: vi.fn().mockRejectedValue(new Error("dynamo boom")),
      tombstoneInvoice: vi.fn().mockResolvedValue(undefined),
    } as unknown as SyncRepository;
    const fetcher = fakeFetcher({ invoices: [mkInvoice("INV001", "2026-01-15")] });

    await expect(new SyncService(fetcher, repo).run()).rejects.toThrow("boom");
    expect(repo.setCursor).not.toHaveBeenCalled();
    expect(repo.completeSyncRun).not.toHaveBeenCalled();
    expect(repo.failSyncRun).toHaveBeenCalledOnce();
  });
});

// --------------------------------------------------------------------------- //
// 测试夹具
// --------------------------------------------------------------------------- //
function mkInvoice(
  id: string,
  issueDate: string,
  lastModifiedAt = "2026-01-01T00:00:00Z",
): ErpInvoice {
  return {
    id,
    supplier_id: "SUP001",
    amount: "10.00",
    currency: "USD",
    issue_date: issueDate,
    status: "PAID",
    last_modified_at: lastModifiedAt,
  };
}

function mkSupplier(id: string): ErpSupplier {
  return {
    id,
    name: "Acme",
    email: "a@b.example",
    phone: "+1-555-0100",
    tax_id: "US-1",
    last_modified_at: "2026-01-01T00:00:00Z",
  };
}
