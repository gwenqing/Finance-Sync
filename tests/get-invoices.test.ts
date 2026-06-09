/**
 * 查询 Lambda 的分层测试。
 *
 * 策略：
 *   - serializers / service：纯逻辑，直接单测，不碰 AWS。
 *   - repository：用 aws-sdk-client-mock mock DocumentClient，验证 Query 入参与翻页。
 *   - handler：端到端走一遍 HTTP 事件 → 响应，覆盖正常 / 缺参 / 空结果 / 异常四条路径。
 */

import { mockClient } from "aws-sdk-client-mock";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { toInvoiceDto } from "../src/get-invoices/serializers.js";
import { InvoiceRepository } from "../src/get-invoices/repository.js";
import { InvoiceService, ValidationError } from "../src/get-invoices/service.js";
import { getDocClient } from "../src/shared/dynamo.js";

const docMock = mockClient(getDocClient());

beforeEach(() => {
  docMock.reset();
});

// --------------------------------------------------------------------------- //
// 转换层
// --------------------------------------------------------------------------- //
describe("toInvoiceDto", () => {
  it("投影出对外字段，amount 维持字符串", () => {
    const dto = toInvoiceDto({
      PK: "SUPPLIER#SUP001",
      SK: "INVOICE#2026-01-15#INV001",
      entity_type: "INVOICE",
      invoice_id: "INV001",
      supplier_id: "SUP001",
      amount: "1234.56",
      currency: "USD",
      issue_date: "2026-01-15",
      status: "PAID",
    });

    expect(dto).toEqual({
      invoice_id: "INV001",
      supplier_id: "SUP001",
      amount: "1234.56",
      currency: "USD",
      issue_date: "2026-01-15",
      status: "PAID",
    });
  });

  it("amount 若意外是 number 也兜底转成 string", () => {
    const dto = toInvoiceDto({ amount: 10 });
    expect(dto.amount).toBe("10");
  });
});

// --------------------------------------------------------------------------- //
// 服务层
// --------------------------------------------------------------------------- //
describe("InvoiceService", () => {
  /** 构造一个返回固定单页的 fake repository。 */
  function fakeRepo(
    items: Record<string, unknown>[],
    lastEvaluatedKey?: Record<string, unknown>,
  ) {
    return {
      queryInvoicesPage: vi.fn().mockResolvedValue({ items, lastEvaluatedKey }),
    } as unknown as InvoiceRepository;
  }

  it("缺 supplier_id 抛 ValidationError", async () => {
    const service = new InvoiceService(fakeRepo([]));

    await expect(
      service.listInvoicesBySupplier({ supplierId: undefined }),
    ).rejects.toThrow(ValidationError);
    await expect(
      service.listInvoicesBySupplier({ supplierId: "   " }),
    ).rejects.toThrow(ValidationError);
  });

  it("supplier_id 含非法字符时抛 ValidationError", async () => {
    const repo = fakeRepo([]);
    const service = new InvoiceService(repo);

    await expect(
      service.listInvoicesBySupplier({ supplierId: "SUP001/../../x" }),
    ).rejects.toThrow(ValidationError);
    expect(repo.queryInvoicesPage).not.toHaveBeenCalled();
  });

  it("非法 limit（越界 / 非整数）抛 ValidationError", async () => {
    const repo = fakeRepo([]);
    const service = new InvoiceService(repo);

    await expect(
      service.listInvoicesBySupplier({ supplierId: "SUP001", limit: "0" }),
    ).rejects.toThrow(ValidationError);
    await expect(
      service.listInvoicesBySupplier({ supplierId: "SUP001", limit: "1000" }),
    ).rejects.toThrow(ValidationError);
    await expect(
      service.listInvoicesBySupplier({ supplierId: "SUP001", limit: "abc" }),
    ).rejects.toThrow(ValidationError);
    expect(repo.queryInvoicesPage).not.toHaveBeenCalled();
  });

  it("trim 入参、按默认 limit 取数并组装 count/invoices", async () => {
    const repo = fakeRepo([
      { invoice_id: "INV001", supplier_id: "SUP001", amount: "10.00" },
    ]);
    const service = new InvoiceService(repo);

    const result = await service.listInvoicesBySupplier({
      supplierId: "  SUP001 ",
    });

    // supplier_id 被 trim；未传 limit 时用默认值；首页 cursor 为 undefined。
    expect(repo.queryInvoicesPage).toHaveBeenCalledWith("SUP001", 25, undefined);
    expect(result.supplier_id).toBe("SUP001");
    expect(result.count).toBe(1);
    expect(result.invoices[0]?.invoice_id).toBe("INV001");
    expect(result.next_cursor).toBeNull();
  });

  it("有下一页时返回不透明 next_cursor，且能往返解码为同一个 key", async () => {
    const lastKey = { PK: "SUPPLIER#SUP001", SK: "INVOICE#2026-01-15#INV001" };
    const repo = fakeRepo(
      [{ invoice_id: "INV001", supplier_id: "SUP001", amount: "10.00" }],
      lastKey,
    );
    const service = new InvoiceService(repo);

    const first = await service.listInvoicesBySupplier({ supplierId: "SUP001" });
    expect(first.next_cursor).toBeTypeOf("string");

    // 把 next_cursor 回传作为下一页 cursor，service 应解码回原始 key 透传给 repo。
    await service.listInvoicesBySupplier({
      supplierId: "SUP001",
      cursor: first.next_cursor!,
    });
    expect(repo.queryInvoicesPage).toHaveBeenLastCalledWith("SUP001", 25, lastKey);
  });

  it("非法 cursor 抛 ValidationError", async () => {
    const repo = fakeRepo([]);
    const service = new InvoiceService(repo);

    await expect(
      service.listInvoicesBySupplier({ supplierId: "SUP001", cursor: "!!!not-base64!!!" }),
    ).rejects.toThrow(ValidationError);
    expect(repo.queryInvoicesPage).not.toHaveBeenCalled();
  });

  it("查不到发票返回空列表（正常业务态，不报错）", async () => {
    const service = new InvoiceService(fakeRepo([]));

    const result = await service.listInvoicesBySupplier({ supplierId: "SUP999" });
    expect(result).toEqual({
      supplier_id: "SUP999",
      count: 0,
      invoices: [],
      next_cursor: null,
    });
  });

  it("过滤 tombstone 发票，不把软删除记录暴露给 API", async () => {
    const service = new InvoiceService(
      fakeRepo([
        { invoice_id: "INV001", supplier_id: "SUP001", amount: "10.00" },
        { invoice_id: "INV002", supplier_id: "SUP001", is_deleted: true },
      ]),
    );

    const result = await service.listInvoicesBySupplier({ supplierId: "SUP001" });
    expect(result.count).toBe(1);
    expect(result.invoices.map((i) => i.invoice_id)).toEqual(["INV001"]);
  });
});

// --------------------------------------------------------------------------- //
// 持久层
// --------------------------------------------------------------------------- //
describe("InvoiceRepository", () => {
  it("走主键 Query：PK 锁分区 + begins_with(SK, INVOICE#)，并透传 Limit", async () => {
    docMock.on(QueryCommand).resolves({ Items: [{ invoice_id: "INV001" }] });
    const repo = new InvoiceRepository(getDocClient(), "test-table");

    const page = await repo.queryInvoicesPage("SUP001", 25);

    expect(page.items).toHaveLength(1);
    expect(page.lastEvaluatedKey).toBeUndefined();
    const call = docMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(call?.TableName).toBe("test-table");
    expect(call?.KeyConditionExpression).toContain("begins_with(SK,");
    expect(call?.ExpressionAttributeValues?.[":pk"]).toBe("SUPPLIER#SUP001");
    expect(call?.ExpressionAttributeValues?.[":skPrefix"]).toBe("INVOICE#");
    expect(call?.Limit).toBe(25);
  });

  it("单页查询：只发一次 Query，并把 LastEvaluatedKey 透出作为下一页游标", async () => {
    docMock.on(QueryCommand).resolves({
      Items: [{ invoice_id: "A" }],
      LastEvaluatedKey: { PK: "SUPPLIER#SUP001", SK: "INVOICE#x" },
    });
    const repo = new InvoiceRepository(getDocClient(), "test-table");

    const page = await repo.queryInvoicesPage("SUP001", 1);

    // 服务端分页：不再自动翻页取全，只取一页并透出续页 key。
    expect(docMock.commandCalls(QueryCommand)).toHaveLength(1);
    expect(page.items.map((i) => i.invoice_id)).toEqual(["A"]);
    expect(page.lastEvaluatedKey).toEqual({ PK: "SUPPLIER#SUP001", SK: "INVOICE#x" });
  });

  it("续页：把 cursor 作为 ExclusiveStartKey 传给 Query", async () => {
    docMock.on(QueryCommand).resolves({ Items: [] });
    const repo = new InvoiceRepository(getDocClient(), "test-table");
    const startKey = { PK: "SUPPLIER#SUP001", SK: "INVOICE#x" };

    await repo.queryInvoicesPage("SUP001", 25, startKey);

    const call = docMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(call?.ExclusiveStartKey).toEqual(startKey);
  });
});

// --------------------------------------------------------------------------- //
// 接口层（handler）
// --------------------------------------------------------------------------- //
describe("handler", () => {
  // handler 在模块加载时装配 service（用共享 docClient），需在 mock 就位后再 import。
  async function loadHandler() {
    const mod = await import("../src/get-invoices/app.js");
    return mod.handler;
  }

  function event(qs: Record<string, string> | null) {
    return { queryStringParameters: qs } as never;
  }

  it("正常请求 → 200 + JSON body", async () => {
    docMock.on(QueryCommand).resolves({
      Items: [
        {
          invoice_id: "INV001",
          supplier_id: "SUP001",
          amount: "10.00",
          currency: "USD",
          issue_date: "2026-01-15",
          status: "PAID",
        },
      ],
    });
    const handler = await loadHandler();

    const resp = await handler(event({ supplier_id: "SUP001" }));

    expect(resp.statusCode).toBe(200);
    expect(resp.headers?.["Content-Type"]).toBe("application/json");
    const body = JSON.parse(resp.body!);
    expect(body.count).toBe(1);
    expect(body.invoices[0].amount).toBe("10.00");
  });

  it("缺 supplier_id → 400", async () => {
    const handler = await loadHandler();
    const resp = await handler(event(null));
    expect(resp.statusCode).toBe(400);
    expect(JSON.parse(resp.body!).error).toContain("supplier_id");
  });

  it("非法 supplier_id → 400", async () => {
    const handler = await loadHandler();
    const resp = await handler(event({ supplier_id: "SUP001/../../x" }));
    expect(resp.statusCode).toBe(400);
    expect(JSON.parse(resp.body!).error).toContain("supplier_id");
  });

  it("无发票 → 200 + 空列表", async () => {
    docMock.on(QueryCommand).resolves({ Items: [] });
    const handler = await loadHandler();
    const resp = await handler(event({ supplier_id: "SUP999" }));
    expect(resp.statusCode).toBe(200);
    expect(JSON.parse(resp.body!)).toMatchObject({ count: 0, invoices: [] });
  });

  it("分页：透传 limit/cursor 给 Query，并在有下一页时回 next_cursor", async () => {
    const lastKey = { PK: "SUPPLIER#SUP001", SK: "INVOICE#2026-01-15#INV001" };
    docMock.on(QueryCommand).resolves({
      Items: [{ invoice_id: "INV001", supplier_id: "SUP001", amount: "10.00" }],
      LastEvaluatedKey: lastKey,
    });
    const handler = await loadHandler();

    const resp = await handler(event({ supplier_id: "SUP001", limit: "1" }));

    expect(resp.statusCode).toBe(200);
    const body = JSON.parse(resp.body!);
    expect(body.next_cursor).toBeTypeOf("string");
    const call = docMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(call?.Limit).toBe(1);

    // next_cursor 回传作为下一页 cursor，应解码回原始 key 当 ExclusiveStartKey。
    await handler(event({ supplier_id: "SUP001", limit: "1", cursor: body.next_cursor }));
    const nextCall = docMock.commandCalls(QueryCommand)[1]?.args[0].input;
    expect(nextCall?.ExclusiveStartKey).toEqual(lastKey);
  });

  it("非法 limit → 400", async () => {
    const handler = await loadHandler();
    const resp = await handler(event({ supplier_id: "SUP001", limit: "0" }));
    expect(resp.statusCode).toBe(400);
    expect(JSON.parse(resp.body!).error).toContain("limit");
  });

  it("底层异常 → 500，且不泄露内部细节", async () => {
    docMock.on(QueryCommand).rejects(new Error("dynamo boom"));
    const handler = await loadHandler();
    const resp = await handler(event({ supplier_id: "SUP001" }));
    expect(resp.statusCode).toBe(500);
    const body = JSON.parse(resp.body!);
    expect(body.error).toBe("internal server error");
    expect(JSON.stringify(body)).not.toContain("boom");
  });
});
