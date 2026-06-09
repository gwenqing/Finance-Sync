/**
 * 服务层（Service）：业务规则与编排。
 *
 * 职责边界：
 *   - 持有「业务规则」：supplier_id / limit 的校验、空结果是正常业务态、
 *     游标的编解码（对外是不透明 token，对内是 DynamoDB 主键）等领域语义。
 *   - 编排持久层（取数）与转换层（投影成 DTO），对接口层暴露干净的业务方法。
 *   - 不关心 HTTP（status code、header 由接口层负责），不直接碰 DynamoDB SDK。
 *
 * 未来若新增「按状态过滤」「金额汇总」「跨供应商聚合」等规则，都落在这里，
 * 而不会渗进 handler 或 repository。
 */

import type { InvoiceRepository, PageKey } from "./repository.js";
import { toInvoiceDto, type InvoiceDto } from "./serializers.js";

/** 入参不满足业务规则。由接口层捕获并映射为 400。 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const SUPPLIER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 分页大小边界：默认与上限，避免单页过大或非法值。 */
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

export interface ListInvoicesParams {
  supplierId: string | undefined;
  /** 每页发票数；缺省取 DEFAULT_LIMIT，超出 [1, MAX_LIMIT] 抛 ValidationError。 */
  limit?: string | number | undefined;
  /** 不透明分页游标（上一页响应里的 next_cursor），首页不传。 */
  cursor?: string | undefined;
}

export interface InvoicesResult {
  supplier_id: string;
  /** 本页返回的发票数（非全量总数；服务端分页下不预先统计总数）。 */
  count: number;
  invoices: InvoiceDto[];
  /** 还有下一页时返回的不透明游标；已到末页则为 null。 */
  next_cursor: string | null;
}

export class InvoiceService {
  constructor(private readonly repository: InvoiceRepository) {}

  /**
   * 按 supplier_id 分页列出该供应商的发票。
   *
   * 业务规则：
   *   - supplier_id 必填、非空白、且符合字符集 —— 否则抛 ValidationError（接口层转 400）。
   *   - limit 缺省 DEFAULT_LIMIT，须为 [1, MAX_LIMIT] 内整数 —— 否则 ValidationError。
   *   - cursor 不透明：内部是 DynamoDB 主键的 base64url 编码；非法 cursor 抛 ValidationError。
   *   - 查不到发票是正常业务态 —— 返回空列表 + next_cursor=null，不视为错误。
   *   - 过滤 tombstone（is_deleted=true），不把软删除发票暴露给调用方。
   */
  async listInvoicesBySupplier(
    params: ListInvoicesParams,
  ): Promise<InvoicesResult> {
    const cleaned = (params.supplierId ?? "").trim();
    if (!cleaned) {
      throw new ValidationError(
        "missing required query parameter: supplier_id",
      );
    }
    if (!SUPPLIER_ID_PATTERN.test(cleaned)) {
      throw new ValidationError(
        "supplier_id must be 1-64 chars and contain only letters, numbers, underscore, or hyphen",
      );
    }

    const limit = parseLimit(params.limit);
    const exclusiveStartKey = decodeCursor(params.cursor);

    const page = await this.repository.queryInvoicesPage(
      cleaned,
      limit,
      exclusiveStartKey,
    );
    const invoices = page.items
      .filter((item) => item.is_deleted !== true)
      .map(toInvoiceDto);

    return {
      supplier_id: cleaned,
      count: invoices.length,
      invoices,
      next_cursor: encodeCursor(page.lastEvaluatedKey),
    };
  }
}

/** 解析并校验 limit。缺省 → DEFAULT_LIMIT；非整数 / 越界 → ValidationError。 */
function parseLimit(raw: string | number | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_LIMIT;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new ValidationError(
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  return value;
}

/**
 * 游标编解码：对外是不透明 token，对内是 DynamoDB 的 LastEvaluatedKey。
 *
 * 用 base64url 编码 JSON，既隐藏了内部主键结构（调用方不该依赖其形状），
 * 又让游标可安全放进 query string。解码失败一律当非法入参（400），不抛 500。
 */
function encodeCursor(key: PageKey | undefined): string | null {
  if (!key) return null;
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): PageKey | undefined {
  const cleaned = cursor?.trim();
  if (!cleaned) return undefined;
  try {
    const json = Buffer.from(cleaned, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PageKey;
    }
  } catch {
    /* fall through to ValidationError */
  }
  throw new ValidationError("invalid cursor");
}
