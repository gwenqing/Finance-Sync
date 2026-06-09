/**
 * 同步服务层（Sync Service）：编排「拉取 → 落库 → 推进游标」的增量同步用例。
 *
 * 职责边界：
 *   - 持有同步业务规则：增量窗口（last_modified_at__gte）、翻页、删除语义、
 *     游标只在成功后推进。
 *   - 编排 fetcher（取数）与 repository（落库），不关心 HTTP/事件源细节。
 *
 * 增量同步策略（对齐 doc/compfire_erp_finance_api_mapping.md §10.3）：
 *   1. 读游标 last_successful_sync_at（首次为空 → 全量）。
 *   2. 以 last_modified_at__gte=<游标> 翻页拉取「活跃」记录，幂等 upsert。
 *   3. 以 include_deleted=true 拉「已删除」记录，写 tombstone。
 *   4. 全部成功后，把游标推进到本轮开始时间。
 */

import { CursorEntity } from "../shared/keys.js";
import type { ErpFetcher, ErpInvoice, ErpSupplier } from "./fetcher.js";
import type { FileService } from "../files/service.js";
import type { ProjectionQueue } from "../project-raw/types.js";

export interface SyncStore {
  getCursor(entity: string): Promise<string | undefined>;
  setCursor(entity: string, value: string): Promise<void>;
  startSyncRun(input: SyncRunStart): Promise<void>;
  completeSyncRun(input: SyncRunComplete): Promise<void>;
  failSyncRun(input: SyncRunFailure): Promise<void>;
  markPageProjected(input: SyncPageProjected): Promise<void>;
  markPageFailed(input: SyncPageFailed): Promise<void>;
  upsertSupplier(supplier: ErpSupplier, rawFileId?: string): Promise<void>;
  upsertInvoice(invoice: ErpInvoice, rawFileId?: string): Promise<void>;
  tombstoneInvoice(
    supplierId: string,
    issueDate: string,
    invoiceId: string,
    deletedAt: string,
    lastModifiedAt: string,
    rawFileId?: string,
  ): Promise<void>;
}

export interface SyncRunStart {
  sync_run_id: string;
  cursor_from: string | undefined;
  started_at: string;
}

export interface SyncRunComplete extends SyncRunStart {
  finished_at: string;
  cursor_to: string;
  suppliers_upserted: number;
  invoices_upserted: number;
  invoices_deleted: number;
  raw_files_archived: number;
  pages_queued: number;
}

export interface SyncRunFailure extends SyncRunStart {
  failed_at: string;
  error_type: string;
  error_message: string;
}

export interface SyncPageProjected {
  sync_run_id: string;
  entity: string;
  page_no: number;
  raw_file_id: string;
  record_count: number;
  projected_at: string;
}

export interface SyncPageFailed {
  sync_run_id: string;
  entity: string;
  page_no: number;
  raw_file_id: string;
  error_type: string;
  error_message: string;
  failed_at: string;
}

export interface SyncReport {
  suppliers_upserted: number;
  invoices_upserted: number;
  invoices_deleted: number;
  raw_files_archived: number;
  pages_queued: number;
  cursor_from: string | undefined;
  cursor_to: string;
  sync_run_id: string;
}

export class SyncService {
  constructor(
    private readonly fetcher: ErpFetcher,
    private readonly repository: SyncStore,
    private readonly fileService?: FileService,
    private readonly projectionQueue?: ProjectionQueue,
  ) {}

  async run(): Promise<SyncReport> {
    // 本轮窗口上界 = 启动时刻；只有本轮全部成功才把它写回游标，避免漏数据。
    const runStartedAt = new Date().toISOString();
    const syncRunId = makeSyncRunId(runStartedAt);
    const cursor = await this.repository.getCursor(CursorEntity.INVOICE);
    const runStart: SyncRunStart = {
      sync_run_id: syncRunId,
      cursor_from: cursor,
      started_at: runStartedAt,
    };
    await this.repository.startSyncRun(runStart);

    let suppliers = 0;
    let invoices = 0;
    let deleted = 0;
    let rawFiles = 0;
    let pagesQueued = 0;

    try {
      // 1) 活跃供应商：增量 upsert
      for await (const page of this.fetcher.fetchSupplierPages({
        lastModifiedGte: cursor,
      })) {
        const rawFileId = await this.archiveRawPage(page, syncRunId, runStartedAt);
        rawFiles += rawFileId ? 1 : 0;
        if (rawFileId && this.projectionQueue) {
          await this.projectionQueue.send({
            sync_run_id: syncRunId,
            entity: page.entity,
            page_no: page.pageNo,
            raw_file_id: rawFileId,
          });
          pagesQueued += 1;
          continue;
        }
        for (const s of page.records) {
          await this.repository.upsertSupplier(s, rawFileId);
          suppliers += 1;
        }
      }

      // 2) 活跃发票：增量 upsert
      for await (const page of this.fetcher.fetchInvoicePages({
        lastModifiedGte: cursor,
      })) {
        const rawFileId = await this.archiveRawPage(page, syncRunId, runStartedAt);
        rawFiles += rawFileId ? 1 : 0;
        if (rawFileId && this.projectionQueue) {
          await this.projectionQueue.send({
            sync_run_id: syncRunId,
            entity: page.entity,
            page_no: page.pageNo,
            raw_file_id: rawFileId,
          });
          pagesQueued += 1;
          continue;
        }
        for (const inv of page.records) {
          await this.repository.upsertInvoice(inv, rawFileId);
          invoices += 1;
        }
      }

      // 3) 已删除发票：写 tombstone
      for await (const page of this.fetcher.fetchDeletedInvoicePages({
        lastModifiedGte: cursor,
      })) {
        const rawFileId = await this.archiveRawPage(page, syncRunId, runStartedAt);
        rawFiles += rawFileId ? 1 : 0;
        if (rawFileId && this.projectionQueue) {
          await this.projectionQueue.send({
            sync_run_id: syncRunId,
            entity: page.entity,
            page_no: page.pageNo,
            raw_file_id: rawFileId,
          });
          pagesQueued += 1;
          continue;
        }
        for (const d of page.records) {
          await this.repository.tombstoneInvoice(
            d.supplier_id,
            d.issue_date,
            d.id,
            d.deleted_at,
            d.last_modified_at,
            rawFileId,
          );
          deleted += 1;
        }
      }

      // 4) 收尾：记录本轮候选游标（= 本轮窗口上界）。
      //
      // 关键修复（避免丢数据）：游标不在「入队那一刻」推进。若此刻推进，而某个 page
      // 投影耗尽 SQS 重试进了 DLQ，游标已越过这些记录、下轮又不会回源 ERP，数据就永久漏了。
      //   - 有 page 入队（pages_queued > 0）：completeSyncRun 只把候选游标记在 RUN# 上、
      //     状态置 QUEUED，不动 CURSOR#。待该 run 的全部 page 都 PROJECTED 后，
      //     由 repository 在 updateRunPageCounts 里把候选游标提升为真正的 CURSOR#。
      //     任一 page 进 DLQ → run 停在 PARTIAL_FAILED，游标原地不动，下轮安全重拉。
      //   - 无 page 入队（pages_queued === 0，内联落库路径）：completeSyncRun 直接推进游标。
      // 投影写入带 last_modified_at 版本守卫，可重复/乱序重放，因此「失败就重拉」是安全的。
      await this.repository.completeSyncRun({
        ...runStart,
        finished_at: new Date().toISOString(),
        cursor_to: runStartedAt,
        suppliers_upserted: suppliers,
        invoices_upserted: invoices,
        invoices_deleted: deleted,
        raw_files_archived: rawFiles,
        pages_queued: pagesQueued,
      });
    } catch (err) {
      await this.repository.failSyncRun({
        ...runStart,
        failed_at: new Date().toISOString(),
        error_type: err instanceof Error ? err.name : "UnknownError",
        error_message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    return {
      suppliers_upserted: suppliers,
      invoices_upserted: invoices,
      invoices_deleted: deleted,
      raw_files_archived: rawFiles,
      pages_queued: pagesQueued,
      cursor_from: cursor,
      cursor_to: runStartedAt,
      sync_run_id: syncRunId,
    };
  }

  private async archiveRawPage(
    page: { entity: string; pageNo: number; raw: unknown },
    syncRunId: string,
    createdAt: string,
  ): Promise<string | undefined> {
    if (!this.fileService) return undefined;
    const metadata = await this.fileService.archiveRawJson({
      entity: page.entity,
      runId: syncRunId,
      pageNo: page.pageNo,
      raw: page.raw,
      createdAt,
    });
    return metadata.file_id;
  }
}

function makeSyncRunId(iso: string): string {
  return iso.replace(/[-:.]/g, "");
}
