/**
 * 转换层（Serializers）：DynamoDB item ↔ 对外 DTO 的映射。
 *
 * 职责边界：
 *   - 把持久层取出的原始 item 投影成对外返回的发票结构。
 *   - 金额（amount）以字符串存储与输出 —— 精度优先（JS number 是 IEEE-754 双精度，
 *     无法安全表示财务金额；存/出都用 string，调用方需要运算时自行 parse）。
 *   - 不关心 HTTP、不关心查询，纯数据形状转换。
 */

export interface InvoiceDto {
  invoice_id: string | undefined;
  supplier_id: string | undefined;
  amount: string | undefined;
  currency: string | undefined;
  issue_date: string | undefined;
  status: string | undefined;
  last_modified_at: string | undefined;
  raw_file_id: string | undefined;
}

/** DynamoDB item（原始属性）投影成对外返回的发票对象。 */
export function toInvoiceDto(item: Record<string, unknown>): InvoiceDto {
  return {
    invoice_id: asStr(item.invoice_id),
    supplier_id: asStr(item.supplier_id),
    amount: amountToStr(item.amount),
    currency: asStr(item.currency),
    issue_date: asStr(item.issue_date),
    status: asStr(item.status),
    last_modified_at: asStr(item.last_modified_at),
    raw_file_id: asStr(item.raw_file_id),
  };
}

/**
 * 金额归一为字符串。
 *
 * 表里 amount 以 String 存储（见 doc/data-model.md 的精度取舍），正常就是 string；
 * 若历史数据混入了 number，这里兜底转成 string，避免把 IEEE-754 误差泄露给调用方。
 */
function amountToStr(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  // 兜底：历史数据若混入 number（或其它类型），统一转成 string，
  // 不把 IEEE-754 误差泄露给调用方。正常路径 amount 本就是 string。
  return String(value);
}

function asStr(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value);
}
