/**
 * DynamoDB Key schema 与领域常量的单一事实源（single source of truth）。
 *
 * 为什么集中到这里：
 *   - 单表共置设计的正确性命脉，是一套散布在「查询 / 同步写入 / 投影 / seed / 本地调试」
 *     里的 Key 约定（PK=SUPPLIER#<id>、SK=INVOICE#<date>#<id>、sync_key=CURSOR#/RUN#...）。
 *   - 这些字面量一旦散落各文件、各写各的，改格式时极易漏改某一处，而它们都是合法字符串，
 *     编译器不会报错 —— 只会在运行时静默查不到数据（查询的 SK 前缀和写入的 SK 对不上）。
 *   - 收成构造函数后，查询用的 `invoiceSkPrefix()` 与写入用的 `invoiceSk()` 共享同一前缀，
 *     改一处即全链路一致。
 *
 * 这里只放「跨模块共享、且决定数据正确性」的 Key 与 entity_type / entity 常量，
 * 不放纯展示用的魔法数（如分页 limit），后者就近声明即可。
 */

/** CampfireFinance 业务表的主键构造（供应商与发票共置同一分区）。 */
export const FinanceKeys = {
  /** 供应商分区键：SUPPLIER#<supplier_id>。供应商 metadata 与其发票共享此 PK。 */
  supplierPk: (supplierId: string): string => `SUPPLIER#${supplierId}`,
  /** 供应商 metadata 行的排序键。 */
  metadataSk: "METADATA",
  /** 发票排序键：INVOICE#<issue_date>#<invoice_id>，零填充日期让发票按日期天然有序。 */
  invoiceSk: (issueDate: string, invoiceId: string): string =>
    `INVOICE#${issueDate}#${invoiceId}`,
  /** 发票排序键前缀，用于查询的 begins_with(SK, ...) —— 必须与 invoiceSk 同前缀。 */
  invoiceSkPrefix: "INVOICE#",
} as const;

/** SyncState 表的 sync_key 构造（游标 / 运行记录 / 单页投影状态三类记录）。 */
export const SyncKeys = {
  /** 同步游标：CURSOR#<entity>，存 last_successful_sync_at。 */
  cursor: (entity: string): string => `CURSOR#${entity}`,
  /** 同步运行记录 sync_key 的前缀（用于构造与反向剥离 RUN#<id>）。 */
  runPrefix: "RUN#",
  /** 同步运行记录：RUN#<sync_run_id>。 */
  run: (syncRunId: string): string => `RUN#${syncRunId}`,
  /** 单页投影状态：RUN#<sync_run_id>#PAGE#<entity>#<page_no>。 */
  runPage: (syncRunId: string, entity: string, pageNo: number): string =>
    `RUN#${syncRunId}#PAGE#${entity}#${pageNo}`,
} as const;

/**
 * item 的 entity_type 标记（不参与主键，便于人和程序区分 item 类型）。
 * 值用 as const 收窄成字面量联合，避免拼写漂移。
 */
export const EntityType = {
  SUPPLIER: "SUPPLIER",
  INVOICE: "INVOICE",
  FILE: "FILE",
  SYNC_CURSOR: "SYNC_CURSOR",
  SYNC_RUN: "SYNC_RUN",
  SYNC_PAGE: "SYNC_PAGE",
} as const;

/** 同步游标的实体名（当前供应商与发票共用一个游标 CURSOR#INVOICE，见 data-model §6）。 */
export const CursorEntity = {
  INVOICE: "INVOICE",
} as const;

/**
 * ERP page / 投影消息的实体名（区分一页 raw 数据属于哪类记录）。
 * 贯穿 fetcher（产页）→ SQS 消息 → project-raw（投影分派），必须三方一致。
 */
export const ProjectionEntities = {
  SUPPLIERS: "suppliers",
  INVOICES: "invoices",
  DELETED_INVOICES: "deleted_invoices",
} as const;

export type ProjectionEntity =
  (typeof ProjectionEntities)[keyof typeof ProjectionEntities];

/**
 * 同步 run 的状态机取值（写在 SyncState 的 RUN# 记录上）。
 * 状态流转：RUNNING →（入队后）QUEUED →（全部 page PROJECTED）PROJECTED；
 * 无 page 入队的内联路径直接 SUCCESS；任一 page 进 DLQ 停 PARTIAL_FAILED；
 * Ingest 自身异常为 FAILED。ops 运维台读取并展示这些状态。
 */
export const SyncRunStatus = {
  RUNNING: "RUNNING",
  QUEUED: "QUEUED",
  SUCCESS: "SUCCESS",
  PROJECTED: "PROJECTED",
  PARTIAL_FAILED: "PARTIAL_FAILED",
  FAILED: "FAILED",
} as const;

export type SyncRunStatus =
  (typeof SyncRunStatus)[keyof typeof SyncRunStatus];

/** 所有合法 run 状态值的数组，便于运行时校验未知输入（ops 的 runStatus 兜底）。 */
export const SYNC_RUN_STATUSES = Object.values(SyncRunStatus);

/**
 * 单页投影的状态机取值（写在 SyncState 的 RUN#...#PAGE# 记录上）。
 * 投影成功 PROJECTED，失败 FAILED（交 SQS 重试 / DLQ）。
 */
export const SyncPageStatus = {
  PROJECTED: "PROJECTED",
  FAILED: "FAILED",
} as const;

export type SyncPageStatus =
  (typeof SyncPageStatus)[keyof typeof SyncPageStatus];
