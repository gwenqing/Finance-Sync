import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const PORT = Number(process.env.PORT ?? 5174);
const ROOT = resolve(import.meta.dirname, "..");
const STATE_CANDIDATES = [
  ".local/split-final-state.json",
  ".local/final-file-sync-state.json",
  ".local/file-sync-state.json",
  ".local/sync-state.json",
];

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

  if (req.method === "OPTIONS") {
    sendJson(res, 204, null);
    return;
  }

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/invoices") {
      const supplierId = url.searchParams.get("supplier_id")?.trim();
      if (!supplierId) {
        sendJson(res, 400, { error: "supplier_id is required" });
        return;
      }

      // 与生产 API 一致的服务端分页契约：limit + 不透明 cursor + next_cursor。
      // 真实后端 cursor 是 DynamoDB 主键的 base64url；本地无 DynamoDB，
      // 退化为 base64url 编码的 offset，对前端而言同样不透明。
      const limit = parseLimit(url.searchParams.get("limit"));
      if (limit === null) {
        sendJson(res, 400, { error: "limit must be an integer between 1 and 100" });
        return;
      }
      const offset = decodeCursor(url.searchParams.get("cursor"));
      if (offset === null) {
        sendJson(res, 400, { error: "invalid cursor" });
        return;
      }

      const state = await loadState();
      const all = Object.values(state.finance_items)
        .filter((item) => {
          return (
            item.entity_type === "INVOICE" &&
            item.supplier_id === supplierId &&
            item.is_deleted !== true
          );
        })
        .sort((a, b) => String(a.issue_date).localeCompare(String(b.issue_date)))
        .map((item) => ({
          invoice_id: String(item.invoice_id ?? ""),
          supplier_id: String(item.supplier_id ?? ""),
          amount: String(item.amount ?? ""),
          currency: String(item.currency ?? ""),
          issue_date: String(item.issue_date ?? ""),
          status: String(item.status ?? ""),
          last_modified_at: asOptionalString(item.last_modified_at),
          raw_file_id: asOptionalString(item.raw_file_id),
        }));

      const invoices = all.slice(offset, offset + limit);
      const nextOffset = offset + limit;
      const nextCursor = nextOffset < all.length ? encodeCursor(nextOffset) : null;

      sendJson(res, 200, {
        supplier_id: supplierId,
        count: invoices.length,
        invoices,
        next_cursor: nextCursor,
      });
      return;
    }

    const fileMatch = url.pathname.match(/^\/files\/([^/]+)\/download-url$/);
    if (req.method === "GET" && fileMatch) {
      const fileId = decodeURIComponent(fileMatch[1]);
      const state = await loadState();
      const metadata = state.file_metadata_items[fileId];
      if (!metadata) {
        sendJson(res, 404, { error: "file not found" });
        return;
      }

      sendJson(res, 200, {
        file_id: fileId,
        expires_in_seconds: 300,
        url: `http://127.0.0.1:${PORT}/raw-files/${encodeURIComponent(fileId)}`,
      });
      return;
    }

    const rawFileMatch = url.pathname.match(/^\/raw-files\/([^/]+)$/);
    if (req.method === "GET" && rawFileMatch) {
      const fileId = decodeURIComponent(rawFileMatch[1]);
      const state = await loadState();
      const metadata = state.file_metadata_items[fileId];
      if (!metadata) {
        sendJson(res, 404, { error: "file not found" });
        return;
      }

      sendJson(res, 200, metadata);
      return;
    }

    if (req.method === "GET" && url.pathname === "/sync-runs") {
      const state = await loadState();
      const runs = Object.values(state.sync_state_items)
        .filter((item) => item.entity_type === "SYNC_RUN")
        .sort((a, b) => String(b.started_at ?? "").localeCompare(String(a.started_at ?? "")))
        .map((item) => ({
          sync_run_id: String(item.sync_run_id ?? String(item.sync_key).replace(/^RUN#/, "")),
          status: String(item.status ?? "UNKNOWN"),
          started_at: String(item.started_at ?? item.updated_at ?? new Date(0).toISOString()),
          updated_at: String(item.updated_at ?? item.finished_at ?? item.started_at ?? ""),
          cursor_from: asOptionalString(item.cursor_from),
          cursor_to: asOptionalString(item.cursor_to),
          suppliers_upserted: Number(item.suppliers_upserted ?? 0),
          invoices_upserted: Number(item.invoices_upserted ?? 0),
          invoices_deleted: Number(item.invoices_deleted ?? 0),
          raw_files_archived: Number(item.raw_files_archived ?? 0),
          pages_queued: Number(item.pages_queued ?? 0),
          projected_pages: Number(item.projected_pages ?? 0),
          failed_pages: Number(item.failed_pages ?? 0),
          error: asOptionalString(item.error),
        }));

      sendJson(res, 200, { runs });
      return;
    }

    const rawFilesForRunMatch = url.pathname.match(/^\/sync-runs\/([^/]+)\/raw-files$/);
    if (req.method === "GET" && rawFilesForRunMatch) {
      const syncRunId = decodeURIComponent(rawFilesForRunMatch[1]);
      const state = await loadState();
      const files = Object.values(state.file_metadata_items)
        .filter((item) => String(item.sync_run_id ?? "") === syncRunId)
        .sort((a, b) => String(a.key ?? "").localeCompare(String(b.key ?? "")))
        .map(rawFileDto);

      sendJson(res, 200, { sync_run_id: syncRunId, files });
      return;
    }

    // 本地 mock 没有 CloudWatch，/app-logs 退化为「从同步状态合成日志行」供离线演示；
    // 云端该路由由 ops Lambda 实时穿透 Logs Insights，不做二次存储。
    if (req.method === "GET" && url.pathname === "/app-logs") {
      const state = await loadState();
      const logs = buildLogs(state);
      sendJson(res, 200, { logs });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err instanceof Error ? err.message : "internal server error" });
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`local API listening on http://127.0.0.1:${PORT}`);
});

async function loadState() {
  for (const candidate of STATE_CANDIDATES) {
    try {
      const parsed = JSON.parse(await readFile(resolve(ROOT, candidate), "utf8"));
      return normalizeState(parsed);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
  return loadSeedState();
}

async function loadSeedState() {
  // 单一事实源：复用 Lambda 运行时（MockErpFetcher）import 的同一份快照，
  // 避免本地 mock 与运行时数据各存一份、手动同步导致漂移。
  const snapshot = JSON.parse(
    await readFile(resolve(ROOT, "src/sync-erp/erp_snapshot.json"), "utf8"),
  );
  const syncRunId = "LOCAL_SEED_SYNC";
  const createdAt = "2026-06-09T00:00:00.000Z";
  const finance_items = {};
  const file_metadata_items = {};

  for (const supplier of snapshot.suppliers ?? []) {
    finance_items[`SUPPLIER#${supplier.id}|METADATA`] = {
      PK: `SUPPLIER#${supplier.id}`,
      SK: "METADATA",
      entity_type: "SUPPLIER",
      supplier_id: supplier.id,
      name: supplier.name,
      email: supplier.email,
      phone: supplier.phone,
      tax_id: supplier.tax_id,
      last_modified_at: supplier.last_modified_at,
      raw_file_id: "raw_LOCAL_SEED_SYNC_suppliers_0001",
    };
  }

  for (const [index, invoice] of (snapshot.invoices ?? []).entries()) {
    const fileId = `raw_LOCAL_SEED_SYNC_invoices_${String(index + 1).padStart(4, "0")}`;
    finance_items[`SUPPLIER#${invoice.supplier_id}|INVOICE#${invoice.issue_date}#${invoice.id}`] = {
      PK: `SUPPLIER#${invoice.supplier_id}`,
      SK: `INVOICE#${invoice.issue_date}#${invoice.id}`,
      entity_type: "INVOICE",
      supplier_id: invoice.supplier_id,
      invoice_id: invoice.id,
      amount: invoice.amount,
      currency: invoice.currency,
      issue_date: invoice.issue_date,
      status: invoice.status,
      last_modified_at: invoice.last_modified_at,
      raw_file_id: fileId,
    };
    file_metadata_items[fileId] = rawMetadata(fileId, "invoices", index + 1, syncRunId, createdAt);
  }

  for (const [index, invoice] of (snapshot.deleted_invoices ?? []).entries()) {
    const fileId = `raw_LOCAL_SEED_SYNC_deleted_invoices_${String(index + 1).padStart(4, "0")}`;
    finance_items[`SUPPLIER#${invoice.supplier_id}|INVOICE#${invoice.issue_date}#${invoice.id}`] = {
      PK: `SUPPLIER#${invoice.supplier_id}`,
      SK: `INVOICE#${invoice.issue_date}#${invoice.id}`,
      entity_type: "INVOICE",
      supplier_id: invoice.supplier_id,
      invoice_id: invoice.id,
      is_deleted: true,
      deleted_at: invoice.deleted_at,
      raw_file_id: fileId,
    };
    file_metadata_items[fileId] = rawMetadata(fileId, "deleted_invoices", index + 1, syncRunId, createdAt);
  }

  file_metadata_items.raw_LOCAL_SEED_SYNC_suppliers_0001 = rawMetadata(
    "raw_LOCAL_SEED_SYNC_suppliers_0001",
    "suppliers",
    1,
    syncRunId,
    createdAt,
  );

  return {
    finance_items,
    file_metadata_items,
    sync_state_items: {
      [`RUN#${syncRunId}`]: {
        sync_key: `RUN#${syncRunId}`,
        sync_run_id: syncRunId,
        status: "SUCCESS",
        entity_type: "SYNC_RUN",
        started_at: createdAt,
        updated_at: createdAt,
        cursor_to: createdAt,
        suppliers_upserted: snapshot.suppliers?.length ?? 0,
        invoices_upserted: snapshot.invoices?.length ?? 0,
        invoices_deleted: snapshot.deleted_invoices?.length ?? 0,
        raw_files_archived: Object.keys(file_metadata_items).length,
        pages_queued: 0,
        projected_pages: 0,
        failed_pages: 0,
      },
    },
  };
}

function rawMetadata(fileId, entity, pageNo, syncRunId, createdAt) {
  return {
    entity_type: "FILE",
    file_id: fileId,
    bucket: "local",
    key: `raw/erp/${entity}/dt=2026-06-09/run=${syncRunId}/page=${String(pageNo).padStart(4, "0")}.json`,
    content_type: "application/json",
    size_bytes: 512,
    sha256: `local-${fileId}`,
    source: "campfire_erp",
    purpose: "erp_raw_archive",
    entity,
    sync_run_id: syncRunId,
    created_at: createdAt,
  };
}

function normalizeState(raw) {
  const financeItems = raw.finance_items ?? raw.items ?? {};
  const fileMetadataItems = raw.file_metadata_items ?? {};
  const syncStateItems = raw.sync_state_items ?? {};

  if (raw.cursors && !syncStateItems["CURSOR#INVOICE"]) {
    for (const [entity, cursor] of Object.entries(raw.cursors)) {
      syncStateItems[`CURSOR#${entity}`] = {
        sync_key: `CURSOR#${entity}`,
        entity_type: "SYNC_CURSOR",
        entity,
        last_successful_sync_at: cursor,
        updated_at: cursor,
      };
    }
  }

  if (!Object.values(syncStateItems).some((item) => item.entity_type === "SYNC_RUN")) {
    const invoices = Object.values(financeItems).filter((item) => item.entity_type === "INVOICE");
    const upserted = invoices.filter((item) => item.is_deleted !== true).length;
    const deleted = invoices.length - upserted;
    const updatedAt =
      Object.values(syncStateItems).find((item) => item.entity_type === "SYNC_CURSOR")
        ?.updated_at ?? new Date().toISOString();

    syncStateItems[`RUN#LOCAL#${updatedAt}`] = {
      sync_key: `RUN#LOCAL#${updatedAt}`,
      sync_run_id: `LOCAL#${updatedAt}`,
      status: "SUCCESS",
      entity_type: "SYNC_RUN",
      started_at: updatedAt,
      updated_at: updatedAt,
      cursor_to: updatedAt,
      suppliers_upserted: Object.values(financeItems).filter((item) => item.entity_type === "SUPPLIER").length,
      invoices_upserted: upserted,
      invoices_deleted: deleted,
      raw_files_archived: Object.keys(fileMetadataItems).length,
      pages_queued: 0,
      projected_pages: 0,
      failed_pages: 0,
    };
  }

  return {
    finance_items: financeItems,
    file_metadata_items: fileMetadataItems,
    sync_state_items: syncStateItems,
  };
}

function buildLogs(state) {
  const runLogs = Object.values(state.sync_state_items)
    .filter((item) => item.entity_type === "SYNC_RUN")
    .map((run, index) => ({
      id: `run-${index}`,
      timestamp: String(run.updated_at ?? run.finished_at ?? run.started_at ?? new Date().toISOString()),
      level: run.status === "FAILED" || run.status === "PARTIAL_FAILED" ? "error" : "info",
      service: "sync-erp",
      message: run.status === "FAILED" ? "sync failed" : "sync completed",
      sync_run_id: String(run.sync_run_id ?? ""),
      duration_ms: durationMs(run.started_at, run.updated_at ?? run.finished_at),
      context: {
        invoices_upserted: Number(run.invoices_upserted ?? 0),
        invoices_deleted: Number(run.invoices_deleted ?? 0),
        raw_files_archived: Number(run.raw_files_archived ?? 0),
        pages_queued: Number(run.pages_queued ?? 0),
      },
    }));

  const projectionLogs = Object.values(state.sync_state_items)
    .filter((item) => item.entity_type === "SYNC_PAGE")
    .map((page, index) => ({
      id: `page-${index}`,
      timestamp: String(page.updated_at ?? page.projected_at ?? page.failed_at ?? new Date().toISOString()),
      level: page.status === "FAILED" ? "error" : "info",
      service: "project-raw",
      message: page.status === "FAILED" ? "raw page projection failed" : "raw page projected",
      sync_run_id: String(page.sync_run_id ?? ""),
      duration_ms: undefined,
      context: {
        entity: String(page.entity ?? ""),
        page_no: Number(page.page_no ?? 0),
        record_count: Number(page.record_count ?? 0),
      },
    }));

  return [...runLogs, ...projectionLogs].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function rawFileDto(item) {
  return {
    file_id: String(item.file_id ?? ""),
    key: String(item.key ?? ""),
    entity: String(item.entity ?? ""),
    content_type: String(item.content_type ?? "application/json"),
    size_bytes: Number(item.size_bytes ?? 0),
    sha256: String(item.sha256 ?? ""),
    sync_run_id: String(item.sync_run_id ?? ""),
    created_at: String(item.created_at ?? ""),
  };
}

function durationMs(start, end) {
  if (!start || !end) return undefined;
  const value = new Date(end).getTime() - new Date(start).getTime();
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asOptionalString(value) {
  return value === undefined || value === null ? undefined : String(value);
}

// 解析 limit：缺省 25，越界/非整数返回 null（调用方转 400）。与服务层边界对齐。
function parseLimit(raw) {
  if (raw === null || raw === "") return 25;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) return null;
  return value;
}

// 本地游标退化为 base64url(offset)；非法返回 null（调用方转 400）。
function encodeCursor(offset) {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

function decodeCursor(cursor) {
  const cleaned = cursor?.trim();
  if (!cleaned) return 0;
  const value = Number(Buffer.from(cleaned, "base64url").toString("utf8"));
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,OPTIONS",
    "access-control-allow-headers": "content-type",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(body === null ? "" : JSON.stringify(body));
}
