/**
 * ERP 数据获取层（Fetcher）：把「从 Campfire 拉数据」抽象成接口。
 *
 * 设计意图（本练习的关键取舍）：
 *   - 题目明确「不需要真的接入，用 seed 数据即可」。所以这里把「数据来源」抽象成
 *     ErpFetcher 接口，真实 HTTP 实现与 mock 实现都满足同一契约。
 *   - 默认注入 MockErpFetcher（读本地 seed），既守住「不真接入」的前提，
 *     又让同步链路（cursor → 拉取 → 幂等 upsert → 推进 cursor）真实可跑、可测。
 *   - 未来要真接 Campfire，只需实现 HttpErpFetcher（见文件尾部 TODO 骨架）并在
 *     composition root 注入，上层 service/repository 一行都不用改。
 *
 * 翻页封装：列表接口的 limit/offset 翻页是易错细节，统一藏进 fetcher 的
 * async generator 里。上层 service 只需 `for await`，逐条消费，不感知页边界。
 *
 * 增量同步契约（对齐 doc/compfire_erp_finance_api_mapping.md §2.4 / §10.3）：
 *   - lastModifiedGte = 上次成功同步游标，映射到 last_modified_at__gte。
 *   - 已删除记录通过 fetchDeletedInvoices 单独拉取（对齐 include_deleted=true），
 *     只带极少字段（id / deleted_at / last_modified_at 等）。
 */

import { readFile } from "node:fs/promises";

import { ProjectionEntities, type ProjectionEntity } from "../shared/keys.js";
import defaultSnapshot from "./erp_snapshot.json";

/** 一条来自 ERP 的发票原始记录（贴近 Campfire invoice 字段子集）。 */
export interface ErpInvoice {
  id: string;
  supplier_id: string;
  amount: string;
  currency: string;
  issue_date: string;
  status: string;
  last_modified_at: string;
}

/** 一条来自 ERP 的供应商原始记录（贴近 Campfire vendor 字段子集）。 */
export interface ErpSupplier {
  id: string;
  name: string;
  email: string;
  phone: string;
  tax_id: string;
  last_modified_at: string;
}

/**
 * 一条已删除发票（tombstone）。
 *
 * 真实 Campfire 的 include_deleted=true 通常只回 id / is_deleted / deleted_at /
 * last_modified_at（§2.4），并不含 supplier_id / issue_date。但要定位业务表里的
 * INVOICE# SK 又恰恰需要这两个字段。这是个真实缺口：生产实现需要靠 GSI（按
 * invoice_id 反查）或维护 id→SK 映射来补齐。本练习的 mock 直接在快照里带上这两个
 * 字段，把缺口在文档里讲清而不是假装不存在。
 */
export interface ErpDeletedInvoice {
  id: string;
  supplier_id: string;
  issue_date: string;
  deleted_at: string;
  last_modified_at: string;
}

/** 增量拉取选项。lastModifiedGte 为空表示首次全量。 */
export interface FetchOptions {
  lastModifiedGte?: string;
}

export interface ErpPage<T> {
  entity: ProjectionEntity;
  pageNo: number;
  raw: unknown;
  records: T[];
}

/**
 * ERP 数据来源契约。真实实现打 Campfire HTTP API；mock 实现读本地 seed。
 * 上层同步逻辑只依赖此接口，不关心数据从哪来、怎么翻页。
 */
export interface ErpFetcher {
  fetchSuppliers(opts: FetchOptions): AsyncIterable<ErpSupplier>;
  fetchInvoices(opts: FetchOptions): AsyncIterable<ErpInvoice>;
  fetchDeletedInvoices(opts: FetchOptions): AsyncIterable<ErpDeletedInvoice>;
  fetchSupplierPages(opts: FetchOptions): AsyncIterable<ErpPage<ErpSupplier>>;
  fetchInvoicePages(opts: FetchOptions): AsyncIterable<ErpPage<ErpInvoice>>;
  fetchDeletedInvoicePages(
    opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpDeletedInvoice>>;
}

// --------------------------------------------------------------------------- //
// Mock 实现：读 src/sync-erp/erp_snapshot.json，模拟增量过滤 + 分页翻页。
// --------------------------------------------------------------------------- //

interface ErpSnapshot {
  suppliers: ErpSupplier[];
  invoices: ErpInvoice[];
  deleted_invoices?: ErpDeletedInvoice[];
}

/** 模拟服务端每页条数，刻意取小，让翻页逻辑在 seed 数据量下也真实触发。 */
const PAGE_SIZE = 2;

export class MockErpFetcher implements ErpFetcher {
  private snapshotPromise?: Promise<ErpSnapshot>;

  constructor(private readonly snapshotPath?: string) {}

  async *fetchSuppliers(opts: FetchOptions): AsyncIterable<ErpSupplier> {
    for await (const page of this.fetchSupplierPages(opts)) {
      yield* page.records;
    }
  }

  async *fetchInvoices(opts: FetchOptions): AsyncIterable<ErpInvoice> {
    for await (const page of this.fetchInvoicePages(opts)) {
      yield* page.records;
    }
  }

  async *fetchDeletedInvoices(
    opts: FetchOptions,
  ): AsyncIterable<ErpDeletedInvoice> {
    for await (const page of this.fetchDeletedInvoicePages(opts)) {
      yield* page.records;
    }
  }

  async *fetchSupplierPages(
    opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpSupplier>> {
    const { suppliers } = await this.load();
    yield* paginate(
      ProjectionEntities.SUPPLIERS,
      applyIncremental(suppliers, opts.lastModifiedGte),
    );
  }

  async *fetchInvoicePages(
    opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpInvoice>> {
    const { invoices } = await this.load();
    yield* paginate(
      ProjectionEntities.INVOICES,
      applyIncremental(invoices, opts.lastModifiedGte),
    );
  }

  async *fetchDeletedInvoicePages(
    opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpDeletedInvoice>> {
    const { deleted_invoices = [] } = await this.load();
    yield* paginate(
      ProjectionEntities.DELETED_INVOICES,
      applyIncremental(deleted_invoices, opts.lastModifiedGte),
    );
  }

  private load(): Promise<ErpSnapshot> {
    // 懒加载并缓存：一次同步内多实体复用同一份快照，不重复读盘。
    if (!this.snapshotPromise) {
      this.snapshotPromise = this.snapshotPath
        ? readFile(this.snapshotPath, "utf-8").then(
            (raw) => JSON.parse(raw) as ErpSnapshot,
          )
        : Promise.resolve(defaultSnapshot as ErpSnapshot);
    }
    return this.snapshotPromise;
  }
}

/** 模拟 last_modified_at__gte 的服务端增量过滤。 */
function applyIncremental<T extends { last_modified_at: string }>(
  records: T[],
  lastModifiedGte: string | undefined,
): T[] {
  if (!lastModifiedGte) return records;
  return records.filter((r) => r.last_modified_at >= lastModifiedGte);
}

/**
 * 把一个完整列表按 PAGE_SIZE 切片逐条 yield，模拟服务端 limit/offset 翻页。
 * 真实实现这里会是「请求一页 → yield 完 → 用 offset/next 请求下一页」的循环。
 */
export async function* paginate<T>(
  entity: ErpPage<T>["entity"],
  records: T[],
): AsyncIterable<ErpPage<T>> {
  let pageNo = 1;
  for (let offset = 0; offset < records.length; offset += PAGE_SIZE) {
    const page = records.slice(offset, offset + PAGE_SIZE);
    yield {
      entity,
      pageNo,
      raw: {
        count: records.length,
        limit: PAGE_SIZE,
        offset,
        next_offset: offset + PAGE_SIZE < records.length ? offset + PAGE_SIZE : null,
        results: page,
      },
      records: page,
    };
    pageNo += 1;
  }
}

// --------------------------------------------------------------------------- //
// 真实实现骨架（当前不启用，展示未来如何无侵入替换数据来源）。
// 要启用：填入 base URL + 从 SSM 取的 API key，按 §2 通用规则翻页解析。
// --------------------------------------------------------------------------- //
//
// export class HttpErpFetcher implements ErpFetcher {
//   constructor(private readonly baseUrl: string, private readonly apiKey: string) {}
//
//   async *fetchInvoices(opts: FetchOptions): AsyncIterable<ErpInvoice> {
//     let next: string | null =
//       `${this.baseUrl}/coa/api/v1/invoice/?limit=100` +
//       (opts.lastModifiedGte
//         ? `&last_modified_at__gte=${encodeURIComponent(opts.lastModifiedGte)}`
//         : "");
//     while (next) {
//       const resp = await fetch(next, {
//         headers: { Authorization: `Token ${this.apiKey}` },
//       });
//       if (!resp.ok) throw new Error(`Campfire API ${resp.status}`);
//       const body = await resp.json();
//       for (const row of body.results) yield mapCampfireInvoice(row);
//       next = body.next; // Campfire 返回下一页绝对 URL
//     }
//   }
//   // fetchSuppliers 打 /coa/api/vendor；fetchDeletedInvoices 加 include_deleted=true
// }
