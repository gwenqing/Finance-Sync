import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";

import { createLogger } from "../shared/logger.js";
import { emitMetrics } from "../shared/metrics.js";
import { S3FileObjectStore } from "../files/object-store.js";
import { DynamoFileMetadataRepository } from "../files/repository.js";
import { SyncRepository } from "../sync-erp/repository.js";
import { RawProjectionService } from "./service.js";
import type { ProjectionMessage } from "./types.js";

const service = new RawProjectionService(
  new DynamoFileMetadataRepository(),
  new S3FileObjectStore(),
  new SyncRepository(),
);

export async function handler(
  event: SQSEvent,
  context?: Context,
): Promise<SQSBatchResponse> {
  const logger = createLogger({
    service: "project-raw",
    request_id: context?.awsRequestId,
    trace_id: process.env._X_AMZN_TRACE_ID,
  });
  const failures: SQSBatchResponse["batchItemFailures"] = [];

  for (const record of event.Records) {
    const startedAt = Date.now();
    const message = JSON.parse(record.body) as ProjectionMessage;
    try {
      const result = await service.project(message);
      logger.info("raw page projected", {
        ...result,
        duration_ms: Date.now() - startedAt,
      });
      emitMetrics(
        { service: "project-raw", operation: "ProjectRawPage" },
        [
          { name: "ProjectionSuccess", unit: "Count", value: 1 },
          { name: "RecordsProjected", unit: "Count", value: result.record_count },
          { name: "ProjectionDurationMs", unit: "Milliseconds", value: Date.now() - startedAt },
        ],
      );
    } catch (err) {
      failures.push({ itemIdentifier: record.messageId });
      logger.error("raw page projection failed", {
        ...message,
        error_type: err instanceof Error ? err.name : "UnknownError",
        error_message: err instanceof Error ? err.message : String(err),
        duration_ms: Date.now() - startedAt,
      });
      emitMetrics(
        { service: "project-raw", operation: "ProjectRawPage" },
        [
          { name: "ProjectionFailure", unit: "Count", value: 1 },
          { name: "ProjectionDurationMs", unit: "Milliseconds", value: Date.now() - startedAt },
        ],
      );
    }
  }

  return { batchItemFailures: failures };
}
