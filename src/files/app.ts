import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from "aws-lambda";

import { jsonResponse } from "../shared/http.js";
import { createLogger } from "../shared/logger.js";
import { S3FileObjectStore } from "./object-store.js";
import { DynamoFileMetadataRepository } from "./repository.js";
import { FileService } from "./service.js";

const service = new FileService(
  new S3FileObjectStore(),
  new DynamoFileMetadataRepository(),
);

export async function handler(
  event: APIGatewayProxyEventV2,
  context?: Context,
): Promise<APIGatewayProxyStructuredResultV2> {
  const startedAt = Date.now();
  const fileId = event.pathParameters?.file_id;
  const logger = createLogger({
    service: "files",
    request_id: event.requestContext?.requestId ?? context?.awsRequestId,
    trace_id: process.env._X_AMZN_TRACE_ID,
  });

  if (!fileId) {
    return jsonResponse(400, { error: "missing required path parameter: file_id" });
  }

  try {
    const expiresInSeconds = 300;
    const url = await service.createDownloadUrl(fileId, expiresInSeconds);
    logger.info("download url created", {
      file_id: fileId,
      status_code: 200,
      duration_ms: Date.now() - startedAt,
    });
    return jsonResponse(200, {
      file_id: fileId,
      expires_in_seconds: expiresInSeconds,
      url,
    });
  } catch (err) {
    logger.error("download url failed", {
      file_id: fileId,
      status_code: 404,
      error_type: err instanceof Error ? err.name : "UnknownError",
      error_message: err instanceof Error ? err.message : String(err),
      duration_ms: Date.now() - startedAt,
    });
    return jsonResponse(404, { error: "file not found" });
  }
}
