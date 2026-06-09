import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from "aws-lambda";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
  type QueryStatus,
  type ResultField,
} from "@aws-sdk/client-cloudwatch-logs";

import { getDocClient } from "../shared/dynamo.js";
import { jsonResponse } from "../shared/http.js";
import {
  EntityType,
  SYNC_RUN_STATUSES,
  SyncKeys,
  SyncRunStatus,
} from "../shared/keys.js";
import { createLogger } from "../shared/logger.js";

interface SyncRunDto {
  sync_run_id: string;
  status: SyncRunStatus;
  started_at: string;
  updated_at: string;
  cursor_from?: string;
  cursor_to?: string;
  suppliers_upserted: number;
  invoices_upserted: number;
  invoices_deleted: number;
  raw_files_archived: number;
  pages_queued: number;
  projected_pages: number;
  failed_pages: number;
  error?: string;
}

type LogLevel = "info" | "warn" | "error";

interface AppLogDto {
  id: string;
  timestamp: string;
  level: LogLevel;
  service: string;
  message: string;
  request_id?: string;
  sync_run_id?: string;
  duration_ms?: number;
  context: Record<string, string | number>;
}

interface RawFileDto {
  file_id: string;
  key: string;
  entity: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  sync_run_id: string;
  created_at: string;
}

const client = getDocClient();
const logsClient = new CloudWatchLogsClient({});
const DEFAULT_LIMIT = 100;
const APP_LOG_DEFAULT_MINUTES = 60;
const APP_LOG_MAX_LIMIT = 200;
// Logs Insights 是异步查询：StartQuery 拿 queryId，再轮询 GetQueryResults。
// 在 Lambda 10s 超时内留足余量，最多轮询 ~8s。
const QUERY_POLL_INTERVAL_MS = 300;
const QUERY_POLL_MAX_ATTEMPTS = 26;

export async function handler(
  event: APIGatewayProxyEventV2,
  context?: Context,
): Promise<APIGatewayProxyStructuredResultV2> {
  const logger = createLogger({
    service: "ops",
    request_id: event.requestContext?.requestId ?? context?.awsRequestId,
    trace_id: process.env._X_AMZN_TRACE_ID,
  });

  try {
    if (event.rawPath === "/sync-runs" || event.routeKey === "GET /sync-runs") {
      const items = await querySyncRuns(requiredEnv("SYNC_STATE_TABLE"));
      return jsonResponse(200, { runs: buildRuns(items) });
    }
    if (event.rawPath === "/app-logs" || event.routeKey === "GET /app-logs") {
      const logs = await queryAppLogs(event);
      return jsonResponse(200, { logs });
    }
    const rawFileMatch = event.rawPath?.match(/^\/sync-runs\/([^/]+)\/raw-files$/);
    if (rawFileMatch || event.routeKey === "GET /sync-runs/{sync_run_id}/raw-files") {
      const syncRunId =
        event.pathParameters?.sync_run_id ?? decodeURIComponent(rawFileMatch?.[1] ?? "");
      const items = await queryRawFilesByRun(
        requiredEnv("FILE_METADATA_TABLE"),
        syncRunId,
      );
      return jsonResponse(200, {
        sync_run_id: syncRunId,
        files: buildRawFiles(items, syncRunId),
      });
    }
    return jsonResponse(404, { error: "not found" });
  } catch (err) {
    logger.error("ops request failed", {
      route: event.routeKey,
      path: event.rawPath,
      error_type: err instanceof Error ? err.name : "UnknownError",
      error_message: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: "internal server error" });
  }
}

// --------------------------------------------------------------------------- #
// /app-logs：实时穿透 CloudWatch Logs Insights，跨各函数 log group 查结构化日志。
// 不做任何二次存储——日志唯一的家是 CloudWatch，这里只读穿透、现查现返。
// --------------------------------------------------------------------------- #
async function queryAppLogs(event: APIGatewayProxyEventV2): Promise<AppLogDto[]> {
  const logGroupNames = parseLogGroupNames(requiredEnv("LOG_GROUP_NAMES"));
  if (logGroupNames.length === 0) return [];

  const params = event.queryStringParameters ?? {};
  const limit = clampLimit(params.limit);
  const minutes = clampMinutes(params.minutes);
  const level = parseLevel(params.level);

  const endTime = Math.floor(Date.now() / 1000);
  const startTime = endTime - minutes * 60;

  const started = await logsClient.send(
    new StartQueryCommand({
      logGroupNames,
      startTime,
      endTime,
      limit,
      queryString: buildInsightsQuery(level, limit),
    }),
  );
  const queryId = started.queryId;
  if (!queryId) return [];

  const rows = await pollQueryResults(queryId);
  return rows.map(rowToLog).filter((log): log is AppLogDto => log !== null);
}

function buildInsightsQuery(level: LogLevel | undefined, limit: number): string {
  const filter = level ? `\n| filter level = "${level}"` : "";
  // 结构化 JSON 日志被 Insights 自动解析成字段；@log 用于回推来源 log group。
  return [
    "fields @timestamp, @log, level, message, service, request_id, sync_run_id, duration_ms",
    filter,
    "| sort @timestamp desc",
    `| limit ${limit}`,
  ].join("");
}

async function pollQueryResults(queryId: string): Promise<ResultField[][]> {
  for (let attempt = 0; attempt < QUERY_POLL_MAX_ATTEMPTS; attempt += 1) {
    const result = await logsClient.send(new GetQueryResultsCommand({ queryId }));
    const status = result.status as QueryStatus | undefined;
    if (status === "Complete") {
      return (result.results as ResultField[][] | undefined) ?? [];
    }
    if (
      status === "Failed" ||
      status === "Cancelled" ||
      status === "Timeout" ||
      status === "Unknown"
    ) {
      throw new Error(`Logs Insights query ${status?.toLowerCase() ?? "failed"}`);
    }
    await sleep(QUERY_POLL_INTERVAL_MS);
  }
  throw new Error("Logs Insights query timed out");
}

function rowToLog(row: ResultField[], index: number): AppLogDto | null {
  const fields = new Map<string, string>();
  for (const field of row) {
    if (field.field && field.value !== undefined) fields.set(field.field, field.value);
  }

  const timestamp = fields.get("@timestamp");
  if (!timestamp) return null;

  const ptr = fields.get("@ptr");
  const context: Record<string, string | number> = {};
  const logGroup = fields.get("@log");
  if (logGroup) context.log_group = logGroup;

  return {
    id: ptr ?? `log-${index}`,
    timestamp: normalizeTimestamp(timestamp),
    level: parseLevel(fields.get("level")) ?? "info",
    service: fields.get("service") || serviceFromLogGroup(logGroup),
    message: fields.get("message") || "",
    request_id: optional(fields.get("request_id")),
    sync_run_id: optional(fields.get("sync_run_id")),
    duration_ms: parseNumber(fields.get("duration_ms")),
    context,
  };
}

function parseLogGroupNames(value: string): string[] {
  return value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

function serviceFromLogGroup(logGroup: string | undefined): string {
  if (!logGroup) return "unknown";
  // /aws/lambda/<stack>-<service> → 取末段去掉 stack 前缀拿不到，退一步取函数名末段。
  const fnName = logGroup.split("/").pop() ?? logGroup;
  return fnName;
}

function normalizeTimestamp(value: string): string {
  // Insights @timestamp 形如 "2026-06-09 05:57:23.495"（UTC，无 Z）。
  const isoLike = value.includes("T") ? value : value.replace(" ", "T");
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(isoLike) ? isoLike : `${isoLike}Z`;
  const parsed = new Date(withZone);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

function clampLimit(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(parsed), APP_LOG_MAX_LIMIT);
}

function clampMinutes(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return APP_LOG_DEFAULT_MINUTES;
  // 上限 7 天，避免 Insights 扫描量与费用失控。
  return Math.min(Math.floor(parsed), 7 * 24 * 60);
}

function parseLevel(value: string | undefined): LogLevel | undefined {
  if (value === "info" || value === "warn" || value === "error") return value;
  return undefined;
}

function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optional(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

/** 从 sync_key 反向剥离 RUN# 前缀，得到 sync_run_id（与 SyncKeys.run 构造对称）。 */
function stripRunPrefix(syncKey: string): string {
  return syncKey.startsWith(SyncKeys.runPrefix)
    ? syncKey.slice(SyncKeys.runPrefix.length)
    : syncKey;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function querySyncRuns(tableName: string): Promise<Record<string, unknown>[]> {
  return queryByEntity(tableName, "EntityStartedAtIndex", EntityType.SYNC_RUN);
}

async function queryByEntity(
  tableName: string,
  indexName: "EntityStartedAtIndex" | "EntityUpdatedAtIndex",
  entityType: "SYNC_RUN" | "SYNC_PAGE",
): Promise<Record<string, unknown>[]> {
  const response = await client.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: indexName,
      KeyConditionExpression: "entity_type = :entityType",
      ExpressionAttributeValues: {
        ":entityType": entityType,
      },
      ScanIndexForward: false,
      Limit: DEFAULT_LIMIT,
    }),
  );
  return (response.Items as Record<string, unknown>[] | undefined) ?? [];
}

async function queryRawFilesByRun(
  tableName: string,
  syncRunId: string,
): Promise<Record<string, unknown>[]> {
  const response = await client.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: "SyncRunCreatedAtIndex",
      KeyConditionExpression: "sync_run_id = :syncRunId",
      ExpressionAttributeValues: {
        ":syncRunId": syncRunId,
      },
      ScanIndexForward: true,
      Limit: DEFAULT_LIMIT,
    }),
  );
  return (response.Items as Record<string, unknown>[] | undefined) ?? [];
}

function buildRawFiles(
  items: Record<string, unknown>[],
  syncRunId: string,
): RawFileDto[] {
  return items
    .filter((item) => str(item.sync_run_id) === syncRunId)
    .map((item) => ({
      file_id: str(item.file_id),
      key: str(item.key),
      entity: str(item.entity),
      content_type: str(item.content_type) || "application/json",
      size_bytes: num(item.size_bytes),
      sha256: str(item.sha256),
      sync_run_id: str(item.sync_run_id),
      created_at: str(item.created_at),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function buildRuns(items: Record<string, unknown>[]): SyncRunDto[] {
  return items
    .filter((item) => item.entity_type === EntityType.SYNC_RUN)
    .map((item) => ({
      sync_run_id: str(item.sync_run_id) || stripRunPrefix(str(item.sync_key)),
      status: runStatus(item.status),
      started_at: str(item.started_at) || str(item.updated_at),
      updated_at: str(item.updated_at) || str(item.finished_at) || str(item.started_at),
      cursor_from: optionalStr(item.cursor_from),
      cursor_to: optionalStr(item.cursor_to),
      suppliers_upserted: num(item.suppliers_upserted),
      invoices_upserted: num(item.invoices_upserted),
      invoices_deleted: num(item.invoices_deleted),
      raw_files_archived: num(item.raw_files_archived),
      pages_queued: num(item.pages_queued),
      projected_pages: num(item.projected_pages),
      failed_pages: num(item.failed_pages),
      error: optionalStr(item.error),
    }))
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
}

function runStatus(value: unknown): SyncRunStatus {
  const status = str(value);
  if ((SYNC_RUN_STATUSES as string[]).includes(status)) {
    return status as SyncRunStatus;
  }
  return SyncRunStatus.FAILED;
}

function str(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function optionalStr(value: unknown): string | undefined {
  const output = str(value);
  return output ? output : undefined;
}

function num(value: unknown): number {
  const output = Number(value ?? 0);
  return Number.isFinite(output) ? output : 0;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}
