/**
 * 同步持久层（Sync Repository）：业务摘要写入 + 同步状态记录。
 *
 * 职责边界：
 *   - FinanceTable 只存供应商/发票查询摘要。
 *   - SyncStateTable 存同步游标与每次定时任务运行记录。
 *   - upsert 用 PutItem，按主键覆盖 —— 同一条记录重复同步是幂等的（关键：同步必须可重试）。
 *   - 删除走 soft delete：写 is_deleted=true + deleted_at，保留 tombstone 而非物理删，
 *     便于审计与下游对账（对齐 §2.4 删除语义）。
 *
 * 顺序无关写入（关键修复）：active 投影与 deleted 投影走同一条 standard SQS 队列，
 * standard SQS 不保证投递顺序，因此一条「活跃 upsert」可能晚于「tombstone」到达并把
 * 已删除发票覆盖复活。这里给 FinanceTable 的每次写入加 last_modified_at 版本守卫
 * （ConditionExpression）：只有当传入记录的 last_modified_at >= 表中已存的，才允许覆盖。
 * 这样：
 *   - 旧的活跃记录晚到，无法覆盖更新的 tombstone（不再复活）。
 *   - 同一条消息被 SQS at-least-once 重复投递，重复应用结果一致（幂等）。
 *   - 投影与 SQS 顺序无关、可任意重放——这也是「投影确认后才推进游标」能安全重拉的前提。
 * 守卫未通过抛 ConditionalCheckFailedException，这是过期写入的预期结果，内部吞掉当 no-op，
 * 不让它冒泡成 page 失败。
 */

import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";

import { getDocClient } from "../shared/dynamo.js";
import {
  CursorEntity,
  EntityType,
  FinanceKeys,
  SyncKeys,
  SyncPageStatus,
  SyncRunStatus,
} from "../shared/keys.js";
import type { ErpInvoice, ErpSupplier } from "./fetcher.js";
import type {
  SyncRunComplete,
  SyncRunFailure,
  SyncRunStart,
  SyncPageFailed,
  SyncPageProjected,
} from "./service.js";

export class SyncRepository {
  private readonly client: DynamoDBDocumentClient;
  private readonly financeTableName: string;
  private readonly syncStateTableName: string;

  constructor(
    client?: DynamoDBDocumentClient,
    financeTableName?: string,
    syncStateTableName?: string,
  ) {
    this.client = client ?? getDocClient();
    this.financeTableName = financeTableName ?? process.env.TABLE_NAME ?? "";
    this.syncStateTableName =
      syncStateTableName ?? process.env.SYNC_STATE_TABLE ?? "";
  }

  /** 读某实体的同步游标（last_modified_at）。无游标（首次同步）返回 undefined。 */
  async getCursor(entity: string): Promise<string | undefined> {
    const response = await this.client.send(
      new GetCommand({
        TableName: this.syncStateTableName,
        Key: { sync_key: SyncKeys.cursor(entity) },
      }),
    );
    return response.Item?.last_successful_sync_at as string | undefined;
  }

  /**
   * 推进同步游标，仅在「本轮窗口内所有记录都已成功落库/投影」后调用：
   *   - 无 page 入队的内联路径：completeSyncRun 直接调用。
   *   - 有 page 入队的异步路径：由 updateRunPageCounts 在该 run 全部 PROJECTED 后调用。
   *
   * 前向单调（关键）：用 ConditionExpression 保证只升不降。并发的 run、乱序到达的
   * 投影确认都可能拿着较旧的候选游标调用，这里拒掉「比已存游标更旧」的写入，
   * 避免游标回退造成重复或漏数据。游标回退被拒是预期结果，当 no-op 吞掉。
   */
  async setCursor(entity: string, value: string): Promise<void> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.syncStateTableName,
          Item: {
            sync_key: SyncKeys.cursor(entity),
            entity_type: EntityType.SYNC_CURSOR,
            entity,
            last_successful_sync_at: value,
            updated_at: new Date().toISOString(),
          },
          ConditionExpression:
            "attribute_not_exists(sync_key) OR last_successful_sync_at <= :v",
          ExpressionAttributeValues: { ":v": value },
        }),
      );
    } catch (err) {
      if (
        err instanceof Error &&
        err.name === "ConditionalCheckFailedException"
      ) {
        return;
      }
      throw err;
    }
  }

  async startSyncRun(input: SyncRunStart): Promise<void> {
    await this.putSyncRun({
      ...input,
      status: SyncRunStatus.RUNNING,
      entity_type: EntityType.SYNC_RUN,
      updated_at: input.started_at,
    });
  }

  /**
   * 收尾本轮 run。
   *   - 无 page 入队（内联落库路径）：本轮记录已全部落库，直接推进游标，状态 SUCCESS。
   *   - 有 page 入队（异步投影路径）：投影尚未完成，绝不在此推进游标。只把候选游标
   *     （cursor_to）记在 RUN# 上，状态置 QUEUED；待全部 page PROJECTED 后由
   *     updateRunPageCounts 把它提升为真正的 CURSOR#。
   *
   * 缺陷 A 修复：QUEUED 路径用 UpdateItem 只写候选游标/状态等「Ingest 拥有的」字段，
   * 【绝不】整条覆盖。否则若某个 page 的投影确认（projected_pages 自增）早于本次
   * QUEUED 写入到达（standard SQS + 并发，完全可能），PutItem 会把已自增的计数清回 0，
   * 计数永远到不了 pages_queued，游标永不提升。UpdateItem 不触碰 projected_pages/
   * failed_pages，两条写入路径各改各的字段、互不覆盖。写完再评估一次提升，闭合
   * 「投影先到、QUEUED 后到」的对称竞态。
   */
  async completeSyncRun(input: SyncRunComplete): Promise<void> {
    if (input.pages_queued > 0) {
      await this.client.send(
        new UpdateCommand({
          TableName: this.syncStateTableName,
          Key: { sync_key: SyncKeys.run(input.sync_run_id) },
          UpdateExpression:
            "SET #status = :status, candidate_cursor = :cursor, " +
            "pages_queued = :pq, raw_files_archived = :rfa, " +
            "suppliers_upserted = :su, invoices_upserted = :iu, " +
            "invoices_deleted = :id, cursor_from = :cf, finished_at = :fa, " +
            "updated_at = :ua, cursor_promoted = if_not_exists(cursor_promoted, :false), " +
            "projected_pages = if_not_exists(projected_pages, :zero), " +
            "failed_pages = if_not_exists(failed_pages, :zero)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":status": SyncRunStatus.QUEUED,
            ":cursor": input.cursor_to,
            ":pq": input.pages_queued,
            ":rfa": input.raw_files_archived,
            ":su": input.suppliers_upserted,
            ":iu": input.invoices_upserted,
            ":id": input.invoices_deleted,
            ":cf": input.cursor_from ?? null,
            ":fa": input.finished_at,
            ":ua": input.finished_at,
            ":false": false,
            ":zero": 0,
          },
        }),
      );
      // 投影确认可能已先于本次 QUEUED 写入把计数推到位 —— 立刻评估一次提升。
      await this.promoteCursorIfComplete(input.sync_run_id);
      return;
    }
    await this.setCursor(CursorEntity.INVOICE, input.cursor_to);
    await this.putSyncRun({
      ...input,
      status: SyncRunStatus.SUCCESS,
      candidate_cursor: input.cursor_to,
      cursor_promoted: true,
      entity_type: EntityType.SYNC_RUN,
      updated_at: input.finished_at,
    });
  }

  async failSyncRun(input: SyncRunFailure): Promise<void> {
    await this.putSyncRun({
      ...input,
      status: SyncRunStatus.FAILED,
      entity_type: EntityType.SYNC_RUN,
      updated_at: input.failed_at,
    });
  }

  /**
   * 标记某 page 投影成功。缺陷 A 修复：
   *   1. page 状态写用 UpdateItem + ALL_OLD，原子拿到旧状态，仅当发生「真正的状态跃迁」
   *      （旧状态不是 PROJECTED）时才去动 run 计数 —— 重投同一 page 不重复 +1（幂等）。
   *   2. run 计数用原子 ADD，并发投影无 lost update。
   */
  async markPageProjected(input: SyncPageProjected): Promise<void> {
    const syncKey = SyncKeys.runPage(input.sync_run_id, input.entity, input.page_no);
    const previousStatus = await this.putPageStatus(syncKey, {
      entity_type: EntityType.SYNC_PAGE,
      status: SyncPageStatus.PROJECTED,
      ...input,
      updated_at: input.projected_at,
    });
    if (previousStatus === SyncPageStatus.PROJECTED) return; // 已计过数，幂等返回
    await this.addRunPageCounts(input.sync_run_id, {
      projectedDelta: 1,
      // 从 FAILED 翻成 PROJECTED：扣回之前记的失败数。
      failedDelta: previousStatus === SyncPageStatus.FAILED ? -1 : 0,
    });
  }

  async markPageFailed(input: SyncPageFailed): Promise<void> {
    const syncKey = SyncKeys.runPage(input.sync_run_id, input.entity, input.page_no);
    const previousStatus = await this.putPageStatus(syncKey, {
      entity_type: EntityType.SYNC_PAGE,
      status: SyncPageStatus.FAILED,
      ...input,
      updated_at: input.failed_at,
    });
    if (previousStatus === SyncPageStatus.FAILED) return; // 已计过数，幂等返回
    await this.addRunPageCounts(input.sync_run_id, {
      projectedDelta: previousStatus === SyncPageStatus.PROJECTED ? -1 : 0,
      failedDelta: 1,
    });
  }

  /** 幂等写入供应商 metadata（按主键覆盖，带 last_modified_at 版本守卫）。 */
  async upsertSupplier(s: ErpSupplier, rawFileId?: string): Promise<void> {
    await this.putFinanceItemVersioned(
      {
        PK: FinanceKeys.supplierPk(s.id),
        SK: FinanceKeys.metadataSk,
        entity_type: EntityType.SUPPLIER,
        supplier_id: s.id,
        name: s.name,
        email: s.email,
        phone: s.phone,
        tax_id: s.tax_id,
        last_modified_at: s.last_modified_at,
        raw_file_id: rawFileId,
      },
      s.last_modified_at,
    );
  }

  /**
   * 幂等写入发票。
   * SK = INVOICE#<issue_date>#<invoice_id>，让发票按日期天然有序（见 data-model §3）。
   * amount 以 String 存储，保精度。带 last_modified_at 版本守卫，过期的活跃记录不能覆盖
   * 更新的 tombstone（见文件头注释）。
   */
  async upsertInvoice(inv: ErpInvoice, rawFileId?: string): Promise<void> {
    await this.putFinanceItemVersioned(
      {
        PK: FinanceKeys.supplierPk(inv.supplier_id),
        SK: FinanceKeys.invoiceSk(inv.issue_date, inv.id),
        entity_type: EntityType.INVOICE,
        supplier_id: inv.supplier_id,
        invoice_id: inv.id,
        amount: inv.amount,
        currency: inv.currency,
        issue_date: inv.issue_date,
        status: inv.status,
        last_modified_at: inv.last_modified_at,
        raw_file_id: rawFileId,
      },
      inv.last_modified_at,
    );
  }

  /**
   * 把发票标记为已删除（soft delete / tombstone），带 last_modified_at 版本守卫。
   * 注意：tombstone 记录只带极少字段（§2.4），issue_date 可能为空，
   * 因此 SK 用调用方已知的 issue_date；若拿不到则无法定位原 item —— 见 service 处理。
   * last_modified_at 写入并参与守卫：晚到的旧活跃 upsert 无法覆盖本 tombstone。
   */
  async tombstoneInvoice(
    supplierId: string,
    issueDate: string,
    invoiceId: string,
    deletedAt: string,
    lastModifiedAt: string,
    rawFileId?: string,
  ): Promise<void> {
    await this.putFinanceItemVersioned(
      {
        PK: FinanceKeys.supplierPk(supplierId),
        SK: FinanceKeys.invoiceSk(issueDate, invoiceId),
        entity_type: EntityType.INVOICE,
        supplier_id: supplierId,
        invoice_id: invoiceId,
        is_deleted: true,
        deleted_at: deletedAt,
        last_modified_at: lastModifiedAt,
        raw_file_id: rawFileId,
      },
      lastModifiedAt,
    );
  }

  /**
   * 带版本守卫的 FinanceTable 写入：仅当不存在旧 item，或传入的 last_modified_at
   * >= 已存的 last_modified_at 时才覆盖。守卫失败（过期写入）当 no-op 吞掉，
   * 让投影与 SQS 投递顺序无关、可安全重放。
   */
  private async putFinanceItemVersioned(
    item: Record<string, unknown>,
    lastModifiedAt: string,
  ): Promise<void> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.financeTableName,
          Item: item,
          ConditionExpression:
            "attribute_not_exists(PK) OR last_modified_at <= :lma",
          ExpressionAttributeValues: { ":lma": lastModifiedAt },
        }),
      );
    } catch (err) {
      // 过期写入：表中已有更新的版本（如更晚的 tombstone）。这是预期结果，不是错误。
      if (
        err instanceof Error &&
        err.name === "ConditionalCheckFailedException"
      ) {
        return;
      }
      throw err;
    }
  }

  private async putSyncRun(item: Record<string, unknown>): Promise<void> {
    await this.putSyncState({
      sync_key: SyncKeys.run(String(item.sync_run_id)),
      projected_pages: 0,
      failed_pages: 0,
      ...item,
    });
  }

  private async getSyncState(syncKey: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.client.send(
      new GetCommand({
        TableName: this.syncStateTableName,
        Key: { sync_key: syncKey },
      }),
    );
    return response.Item;
  }

  /**
   * 写 page 状态（PROJECTED / FAILED），用 UpdateItem + ReturnValues=ALL_OLD 原子拿到旧状态。
   * 返回旧 status（首次写返回 undefined），供调用方判断是否发生「真正的状态跃迁」、
   * 是否需要动 run 计数 —— 这是幂等的关键：同一 page 被 SQS 重投，第二次旧状态已是
   * 目标状态，调用方据此跳过重复计数。
   */
  private async putPageStatus(
    syncKey: string,
    fields: Record<string, unknown>,
  ): Promise<string | undefined> {
    const { sync_key: _ignore, ...rest } = fields as Record<string, unknown> & {
      sync_key?: unknown;
    };
    const names: Record<string, string> = { "#status": "status" };
    const values: Record<string, unknown> = {};
    const sets: string[] = ["#status = :status"];
    values[":status"] = rest.status;
    let i = 0;
    for (const [k, v] of Object.entries(rest)) {
      if (k === "status" || v === undefined) continue;
      const nk = `#f${i}`;
      const vk = `:v${i}`;
      names[nk] = k;
      values[vk] = v;
      sets.push(`${nk} = ${vk}`);
      i += 1;
    }
    const response = await this.client.send(
      new UpdateCommand({
        TableName: this.syncStateTableName,
        Key: { sync_key: syncKey },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_OLD",
      }),
    );
    return response.Attributes?.status as string | undefined;
  }

  /**
   * 缺陷 A 修复核心：用 DynamoDB 原子 ADD 自增 run 的 projected_pages / failed_pages，
   * 取代原先「get → 内存 +1 → put 整条覆盖」的 read-modify-write —— 后者在同一 run 多个
   * page 被并发 ProjectRaw 同时完成时会 lost update，计数永远到不了 pages_queued，
   * 游标永不提升、run 永远卡在 QUEUED。ADD 在存储侧串行执行，并发自增无丢失。
   * 自增后用返回的新值评估是否提升游标。
   */
  private async addRunPageCounts(
    syncRunId: string,
    delta: { projectedDelta: number; failedDelta: number },
  ): Promise<void> {
    const response = await this.client.send(
      new UpdateCommand({
        TableName: this.syncStateTableName,
        Key: { sync_key: SyncKeys.run(syncRunId) },
        // ADD 对不存在的属性按 0 起算；只在 run 记录存在时执行（避免凭空建半条记录）。
        ConditionExpression: "attribute_exists(sync_key)",
        UpdateExpression:
          "ADD projected_pages :pd, failed_pages :fd SET updated_at = :ua",
        ExpressionAttributeValues: {
          ":pd": delta.projectedDelta,
          ":fd": delta.failedDelta,
          ":ua": new Date().toISOString(),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    await this.applyRunCompletion(response.Attributes);
  }

  /**
   * 重新读 run 记录并评估是否该收尾 / 提升游标。completeSyncRun 的 QUEUED 写入之后调用，
   * 闭合「投影确认先到、QUEUED 后到」的对称竞态。
   */
  private async promoteCursorIfComplete(syncRunId: string): Promise<void> {
    const run = await this.getSyncState(SyncKeys.run(syncRunId));
    await this.applyRunCompletion(run);
  }

  /**
   * 根据 run 的最新计数判定状态并（在全部 PROJECTED 时）提升候选游标为 CURSOR#。
   *   - 状态推进（QUEUED → PROJECTED / PARTIAL_FAILED）用条件写，避免覆盖更靠后的状态。
   *   - 游标提升用 cursor_promoted 上的条件写抢锁，保证全局只提升一次（幂等）。
   * 任一 page 进 DLQ → 停在 PARTIAL_FAILED，游标原地不动，下轮从 ERP 安全重拉。
   */
  private async applyRunCompletion(
    run: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (!run) return;
    const pagesQueued = Number(run.pages_queued ?? 0);
    if (pagesQueued <= 0) return; // QUEUED 写入尚未到达，计数先行；等 QUEUED 写入后再评估。

    const projectedPages = Number(run.projected_pages ?? 0);
    const failedPages = Number(run.failed_pages ?? 0);
    const totalFinished = projectedPages + failedPages;
    if (totalFinished < pagesQueued) return; // 还有 page 未完成

    const nextStatus =
      failedPages > 0 ? SyncRunStatus.PARTIAL_FAILED : SyncRunStatus.PROJECTED;

    // 推进 run 状态（仅当当前还停在 QUEUED，避免来回翻覆盖更靠后的状态）。
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.syncStateTableName,
          Key: { sync_key: SyncKeys.run(String(run.sync_run_id)) },
          ConditionExpression: "#status = :queued",
          UpdateExpression: "SET #status = :next, updated_at = :ua",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":queued": SyncRunStatus.QUEUED,
            ":next": nextStatus,
            ":ua": new Date().toISOString(),
          },
        }),
      );
    } catch (err) {
      if (!(err instanceof Error && err.name === "ConditionalCheckFailedException")) {
        throw err;
      }
    }

    // 全部 PROJECTED（零失败）才提升游标，且用 cursor_promoted 条件写保证只成功一次。
    const candidateCursor = run.candidate_cursor as string | undefined;
    if (failedPages > 0 || !candidateCursor) return;
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.syncStateTableName,
          Key: { sync_key: SyncKeys.run(String(run.sync_run_id)) },
          ConditionExpression:
            "attribute_not_exists(cursor_promoted) OR cursor_promoted = :false",
          UpdateExpression: "SET cursor_promoted = :true, updated_at = :ua",
          ExpressionAttributeValues: {
            ":false": false,
            ":true": true,
            ":ua": new Date().toISOString(),
          },
        }),
      );
    } catch (err) {
      if (err instanceof Error && err.name === "ConditionalCheckFailedException") {
        return; // 已被另一并发投影提升过，幂等返回
      }
      throw err;
    }
    // 抢到提升锁，推进真正的游标（setCursor 自身也是前向单调条件写，双保险）。
    await this.setCursor(CursorEntity.INVOICE, candidateCursor);
  }

  private async putSyncState(item: Record<string, unknown>): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.syncStateTableName,
        Item: item,
      }),
    );
  }
}
