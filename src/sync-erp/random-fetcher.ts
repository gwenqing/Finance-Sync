/**
 * 随机数据 Fetcher（RandomErpFetcher）：实现 ErpFetcher 契约，但数据不是读 seed，
 * 而是每次调用现造一批随机记录。
 *
 * 用途：
 *   - 让定时同步链路在「没有真实 Campfire、也不想被写死 seed 局限」时，能持续灌入
 *     变化的数据，验证增量过滤、翻页、投影、游标推进在「数据每轮都不同」下的行为。
 *   - 与 MockErpFetcher / HttpErpFetcher 并列，三者满足同一接口，由 composition root
 *     （app.ts）按环境变量选择，上层 service/repository 一行不改。
 *
 * 设计要点：
 *   - 金额全程 String（与 data-model.md §5 精度取舍一致），不经过 JS number。
 *   - last_modified_at 落在「本轮窗口内」（最近 N 秒），保证增量游标能把它们拉到，
 *     不会因时间戳早于游标而被 applyIncremental 过滤掉。
 *   - 复用 fetcher.ts 的 paginate，保持与 mock 相同的翻页/原文(raw)结构。
 */

import {
  type ErpDeletedInvoice,
  type ErpFetcher,
  type ErpInvoice,
  type ErpPage,
  type ErpSupplier,
  type FetchOptions,
  paginate,
} from "./fetcher.js";
import { ProjectionEntities } from "../shared/keys.js";

/** 随机数据生成参数，便于按需调量或在测试里固定。 */
export interface RandomErpOptions {
  /** 本轮随机生成的供应商数量。默认 1~3 个。 */
  supplierCount?: number;
  /** 每个供应商随机生成的发票数量上界。默认 1~4 张。 */
  maxInvoicesPerSupplier?: number;
  /** 随机生成已删除发票的概率（0~1）。默认 0.3。 */
  deletedProbability?: number;
  /** 注入随机源，便于测试可复现；默认 Math.random。 */
  rng?: () => number;
}

const CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CNY"] as const;
const STATUSES = ["PAID", "PENDING", "OVERDUE", "VOID"] as const;

export class RandomErpFetcher implements ErpFetcher {
  private readonly rng: () => number;
  private readonly supplierCount: number;
  private readonly maxInvoicesPerSupplier: number;
  private readonly deletedProbability: number;

  // 一次同步内三个实体方法共用同一批随机数据：先 build 一次再缓存，
  // 否则 fetchSuppliers / fetchInvoices 各造各的会对不上 supplier_id。
  private snapshot?: {
    suppliers: ErpSupplier[];
    invoices: ErpInvoice[];
    deleted_invoices: ErpDeletedInvoice[];
  };

  constructor(opts: RandomErpOptions = {}) {
    this.rng = opts.rng ?? Math.random;
    this.supplierCount = opts.supplierCount ?? this.randInt(1, 3);
    this.maxInvoicesPerSupplier = opts.maxInvoicesPerSupplier ?? 4;
    this.deletedProbability = opts.deletedProbability ?? 0.3;
  }

  async *fetchSuppliers(opts: FetchOptions): AsyncIterable<ErpSupplier> {
    for await (const page of this.fetchSupplierPages(opts)) yield* page.records;
  }

  async *fetchInvoices(opts: FetchOptions): AsyncIterable<ErpInvoice> {
    for await (const page of this.fetchInvoicePages(opts)) yield* page.records;
  }

  async *fetchDeletedInvoices(
    opts: FetchOptions,
  ): AsyncIterable<ErpDeletedInvoice> {
    for await (const page of this.fetchDeletedInvoicePages(opts)) {
      yield* page.records;
    }
  }

  async *fetchSupplierPages(
    _opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpSupplier>> {
    yield* paginate(ProjectionEntities.SUPPLIERS, this.build().suppliers);
  }

  async *fetchInvoicePages(
    _opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpInvoice>> {
    yield* paginate(ProjectionEntities.INVOICES, this.build().invoices);
  }

  async *fetchDeletedInvoicePages(
    _opts: FetchOptions,
  ): AsyncIterable<ErpPage<ErpDeletedInvoice>> {
    yield* paginate(ProjectionEntities.DELETED_INVOICES, this.build().deleted_invoices);
  }

  /** 现造一批随机数据并缓存（同一实例只造一次）。 */
  private build() {
    if (this.snapshot) return this.snapshot;

    const now = Date.now();
    const suppliers: ErpSupplier[] = [];
    const invoices: ErpInvoice[] = [];
    const deleted_invoices: ErpDeletedInvoice[] = [];

    for (let i = 0; i < this.supplierCount; i += 1) {
      const supplierId = `SUP${this.randId()}`;
      // last_modified_at 落在最近 60s 内，确保增量窗口能拉到。
      const modifiedAt = new Date(now - this.randInt(0, 60_000)).toISOString();
      suppliers.push({
        id: supplierId,
        name: `Random Vendor ${supplierId}`,
        email: `ap+${supplierId.toLowerCase()}@example.com`,
        phone: `+1-555-${String(this.randInt(0, 9999)).padStart(4, "0")}`,
        tax_id: `US-${this.randInt(100000000, 999999999)}`,
        last_modified_at: modifiedAt,
      });

      const invoiceCount = this.randInt(1, this.maxInvoicesPerSupplier);
      for (let j = 0; j < invoiceCount; j += 1) {
        const invoiceId = `INV${this.randId()}`;
        const issueDate = this.randDate();
        const invModifiedAt = new Date(
          now - this.randInt(0, 60_000),
        ).toISOString();
        invoices.push({
          id: invoiceId,
          supplier_id: supplierId,
          amount: this.randAmount(),
          currency: this.pick(CURRENCIES),
          issue_date: issueDate,
          status: this.pick(STATUSES),
          last_modified_at: invModifiedAt,
        });

        // 以一定概率把这张发票同时造一条 tombstone（已删除）。
        if (this.rng() < this.deletedProbability) {
          const deletedAt = new Date(now - this.randInt(0, 30_000)).toISOString();
          deleted_invoices.push({
            id: invoiceId,
            supplier_id: supplierId,
            issue_date: issueDate,
            deleted_at: deletedAt,
            last_modified_at: deletedAt,
          });
        }
      }
    }

    this.snapshot = { suppliers, invoices, deleted_invoices };
    return this.snapshot;
  }

  // --- 随机原语 ----------------------------------------------------------- //

  /** 闭区间 [min, max] 的随机整数。 */
  private randInt(min: number, max: number): number {
    return Math.floor(this.rng() * (max - min + 1)) + min;
  }

  private pick<T>(arr: readonly T[]): T {
    return arr[this.randInt(0, arr.length - 1)];
  }

  /** 短随机 ID 片段（大写字母数字混合），用于拼 SUP/INV 前缀。 */
  private randId(): string {
    return Math.floor(this.rng() * 0xfff_fff)
      .toString(36)
      .toUpperCase()
      .padStart(4, "0");
  }

  /** 随机金额：String，两位小数，保精度不经过 number 运算丢失。 */
  private randAmount(): string {
    const dollars = this.randInt(1, 9999);
    const cents = String(this.randInt(0, 99)).padStart(2, "0");
    return `${dollars}.${cents}`;
  }

  /** 随机零填充 ISO 日期 YYYY-MM-DD（用于 SK 排序，必须固定宽度）。 */
  private randDate(): string {
    const year = 2026;
    const month = String(this.randInt(1, 12)).padStart(2, "0");
    const day = String(this.randInt(1, 28)).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
}
