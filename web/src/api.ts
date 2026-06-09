const API_BASE_URL =
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "http://127.0.0.1:5174";

export const hasApiBaseUrl = true;

/**
 * 默认 API access key：写死与后端 SAM ApiAccessKey 一致的值，
 * 这样前端开箱即用、无需在「设置」页手动填写。
 * 若设置了构建期 VITE_API_KEY 则以它为准；否则回退到这个写死值。
 * 设置页里手动填写的 key 仍会覆盖二者。
 *
 * 注意：这是烤进静态产物的明文共享 key，仅适合演示；
 * 生产应改用 Cognito/JWT 等用户级鉴权，不要把共享 key 编进前端包。
 */
const HARDCODED_API_KEY = "1234";

export const defaultApiKey =
  (import.meta.env.VITE_API_KEY as string | undefined)?.trim() || HARDCODED_API_KEY;

export interface Invoice {
  invoice_id: string;
  supplier_id: string;
  amount: string;
  currency: string;
  issue_date: string;
  status: string;
  last_modified_at?: string;
  raw_file_id?: string;
}

export interface InvoicesResponse {
  supplier_id: string;
  count: number;
  invoices: Invoice[];
  /** 还有下一页时的不透明游标；末页为 null。 */
  next_cursor: string | null;
}

export interface SyncRun {
  sync_run_id: string;
  status: "RUNNING" | "SUCCESS" | "QUEUED" | "PROJECTED" | "PARTIAL_FAILED" | "FAILED";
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

export interface AppLog {
  id: string;
  timestamp: string;
  level: "info" | "warn" | "error";
  // service 来自 CloudWatch 日志的 service 字段（或 log group 末段兜底），不限定枚举。
  service: string;
  message: string;
  request_id?: string;
  sync_run_id?: string;
  duration_ms?: number;
  context: Record<string, string | number>;
}

export interface RawFile {
  file_id: string;
  key: string;
  entity: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  sync_run_id: string;
  created_at: string;
}

export async function fetchInvoices(
  supplierId: string,
  options?: { limit?: number; cursor?: string; apiKey?: string },
): Promise<InvoicesResponse> {
  const params = new URLSearchParams({ supplier_id: supplierId });
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.cursor) params.set("cursor", options.cursor);
  return fetchJson<InvoicesResponse>(
    `${API_BASE_URL}/invoices?${params.toString()}`,
    "请求失败：无法连接到 API，请检查网络与 API 地址。",
    authHeaders(options?.apiKey),
  );
}

export async function fetchFileDownloadUrl(
  fileId: string,
  apiKey?: string,
): Promise<string> {
  const body = await fetchJson<{ url?: string }>(
    `${API_BASE_URL}/files/${encodeURIComponent(fileId)}/download-url`,
    "获取原文链接失败：无法连接到 API。",
    authHeaders(apiKey),
  );
  if (!body.url) throw new Error("获取原文链接失败：响应缺少 url。");
  return body.url;
}

export async function fetchSyncRuns(apiKey?: string): Promise<SyncRun[]> {
  const body = await fetchJson<{ runs?: SyncRun[] }>(
    `${API_BASE_URL}/sync-runs`,
    "获取定时任务运行记录失败：无法连接本地 API。",
    authHeaders(apiKey),
  );
  return body.runs ?? [];
}

export async function fetchLogs(apiKey?: string): Promise<AppLog[]> {
  const body = await fetchJson<{ logs?: AppLog[] }>(
    `${API_BASE_URL}/app-logs`,
    "获取日志失败：无法连接本地 API。",
    authHeaders(apiKey),
  );
  return body.logs ?? [];
}

export async function fetchRawFiles(
  syncRunId: string,
  apiKey?: string,
): Promise<RawFile[]> {
  const body = await fetchJson<{ files?: RawFile[] }>(
    `${API_BASE_URL}/sync-runs/${encodeURIComponent(syncRunId)}/raw-files`,
    "获取同步原文文件失败：无法连接 API。",
    authHeaders(apiKey),
  );
  return body.files ?? [];
}

function authHeaders(apiKey: string | undefined): Record<string, string> | undefined {
  const cleaned = apiKey?.trim();
  return cleaned ? { "x-api-key": cleaned } : undefined;
}

async function fetchJson<T>(
  url: string,
  networkMessage: string,
  headers?: Record<string, string>,
): Promise<T> {
  let resp: Response;
  try {
    resp = await fetch(url, { headers });
  } catch {
    throw new Error(networkMessage);
  }

  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      const body = await resp.json();
      if (body?.error) detail = body.error;
    } catch {
      /* non-JSON response */
    }
    throw new Error(`请求出错：${detail}`);
  }

  return (await resp.json()) as T;
}
