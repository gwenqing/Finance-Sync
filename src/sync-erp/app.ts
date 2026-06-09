/**
 * 接口层（Handler）：同步 Lambda 的入口，由 EventBridge 定时触发。
 *
 * 职责边界：
 *   - 装配各层（composition root）：选择 ERP 数据来源、注入持久层。
 *   - 触发同步用例，把结果记进日志（CloudWatch），异常向上抛让 Lambda 标记失败、
 *     触发重试 —— 同步是幂等的（PutItem 覆盖 + 游标只在成功后推进），重试安全。
 *   - 不含业务规则、不直接碰 SDK。
 *
 * 数据来源选择（由环境变量 ERP_SOURCE 在 selectFetcher 里切换）：
 *   - 默认 MockErpFetcher（读本地 seed，守住「不真接入」前提）。
 *   - ERP_SOURCE=random → RandomErpFetcher，每轮现造随机数据（验证增量/投影/游标）。
 * 未来接真实 Campfire：实现 HttpErpFetcher（fetcher.ts 尾部骨架），API key 从
 * SSM Parameter Store 取（不进 env 明文），在此处注入即可，其余各层不动。
 */

import type { Context } from "aws-lambda";

import { createLogger } from "../shared/logger.js";
import { emitMetrics } from "../shared/metrics.js";
import { S3FileObjectStore } from "../files/object-store.js";
import { DynamoFileMetadataRepository } from "../files/repository.js";
import { FileService } from "../files/service.js";
import { SqsProjectionQueue } from "../project-raw/queue.js";
import type { ErpFetcher } from "./fetcher.js";
import { MockErpFetcher } from "./fetcher.js";
import { RandomErpFetcher } from "./random-fetcher.js";
import { SyncRepository } from "./repository.js";
import { SyncService } from "./service.js";

// 数据来源选择（composition root 唯一切换点，上层 service/repository 不感知）：
//   - ERP_SOURCE=random → RandomErpFetcher，每轮现造随机数据（无真实 Campfire 时灌变化数据）。
//   - 其余/未设置      → MockErpFetcher，读本地 seed（默认，守住「不真接入」前提）。
//   - 未来 ERP_SOURCE=http → HttpErpFetcher（fetcher.ts 尾部骨架），API key 从 SSM 取。
function selectFetcher(): ErpFetcher {
  switch (process.env.ERP_SOURCE) {
    case "random":
      return new RandomErpFetcher();
    default:
      return new MockErpFetcher();
  }
}

// 模块级装配：跨调用复用，降低容器复用期间的每次开销。
const fileService = new FileService(
  new S3FileObjectStore(),
  new DynamoFileMetadataRepository(),
);
const service = new SyncService(
  selectFetcher(),
  new SyncRepository(),
  fileService,
  new SqsProjectionQueue(),
);

export async function handler(_event: unknown, context?: Context): Promise<void> {
  const startedAt = Date.now();
  const logger = createLogger({
    service: "sync-erp",
    request_id: context?.awsRequestId,
    trace_id: process.env._X_AMZN_TRACE_ID,
  });

  try {
    const report = await service.run();
    const durationMs = Date.now() - startedAt;

    logger.info("sync completed", {
      ...report,
      status: "success",
      duration_ms: durationMs,
    });
    emitMetrics(
      { service: "sync-erp", operation: "RunIncrementalSync" },
      [
        { name: "SyncSuccess", unit: "Count", value: 1 },
        { name: "SuppliersUpserted", unit: "Count", value: report.suppliers_upserted },
        { name: "InvoicesUpserted", unit: "Count", value: report.invoices_upserted },
        { name: "InvoicesDeleted", unit: "Count", value: report.invoices_deleted },
        { name: "RawFilesArchived", unit: "Count", value: report.raw_files_archived },
        { name: "PagesQueued", unit: "Count", value: report.pages_queued },
        { name: "SyncDurationMs", unit: "Milliseconds", value: durationMs },
      ],
    );
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    logger.error("sync failed", {
      status: "failure",
      error_type: err instanceof Error ? err.name : "UnknownError",
      error_message: err instanceof Error ? err.message : String(err),
      duration_ms: durationMs,
    });
    emitMetrics(
      { service: "sync-erp", operation: "RunIncrementalSync" },
      [
        { name: "SyncFailure", unit: "Count", value: 1 },
        { name: "SyncDurationMs", unit: "Milliseconds", value: durationMs },
      ],
    );
    throw err;
  }
}
