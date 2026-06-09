/**
 * 本地调试同步链路，不依赖 AWS / SAM / DynamoDB。
 *
 * 用法：
 *   npm run sync:local
 *   npm run sync:local -- --state .local/sync-state.json
 *   npm run sync:local:watch -- --every 10
 *
 * 设计要点（关键）：本脚本【复用生产 SyncRepository / DynamoFileMetadataRepository /
 * SyncService / RawProjectionService】，只把它们底层的 DynamoDBDocumentClient 换成一个
 * 由本地 JSON 文件支撑的 fake（LocalJsonDocumentClient）。这样游标推进、版本守卫、
 * page 计数、候选游标提升等正确性逻辑全部走真实代码，不再在本地复制一份、避免行为漂移。
 * S3 / SQS 同理换成本地文件 / 内存实现。用来验证增量游标、幂等 upsert、tombstone、
 * 结构化日志与 EMF 指标。
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import type { Context } from "aws-lambda";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { FileService } from "../src/files/service.js";
import { DynamoFileMetadataRepository } from "../src/files/repository.js";
import type { FileObjectStore, PutObjectResult } from "../src/files/types.js";
import { MockErpFetcher } from "../src/sync-erp/fetcher.js";
import { SyncRepository } from "../src/sync-erp/repository.js";
import { RawProjectionService } from "../src/project-raw/service.js";
import type { ProjectionMessage, ProjectionQueue } from "../src/project-raw/types.js";
import { SyncService } from "../src/sync-erp/service.js";
import { createLogger } from "../src/shared/logger.js";
import { emitMetrics } from "../src/shared/metrics.js";

const DEFAULT_STATE_FILE = ".local/sync-state.json";
const DEFAULT_RAW_DIR = ".local/raw";

// 注入生产 repository 的合成表名。LocalJsonDocumentClient 按这三个名字把读写路由到
// 本地 state 的三个 dict，与生产「三张表分离职责」一一对应。
const FINANCE_TABLE = "local-finance";
const SYNC_STATE_TABLE = "local-sync-state";
const FILE_METADATA_TABLE = "local-file-metadata";

/** 与既有 .local/sync-state.json 落盘格式保持兼容，三个 dict 对应三张表。 */
interface LocalState {
  finance_items: Record<string, Record<string, unknown>>;
  file_metadata_items: Record<string, Record<string, unknown>>;
  sync_state_items: Record<string, Record<string, unknown>>;
}

function normalizeState(state: Partial<LocalState>): LocalState {
  return {
    finance_items: state.finance_items ?? {},
    file_metadata_items: state.file_metadata_items ?? {},
    sync_state_items: state.sync_state_items ?? {},
  };
}

/** 把一张表的存储 dict 名与「从 item/Key 取存储主键」的方式绑定。 */
interface TableRouting {
  dict: keyof LocalState;
  keyOf: (o: Record<string, unknown>) => string;
}

/**
 * 按顶层逗号切分 SET 子句，不切 if_not_exists(a, :b) 括号内的逗号。
 * UpdateExpression 的 SET 段形如 `k1 = :v, k2 = if_not_exists(k2, :d), k3 = :w`，
 * 朴素 split(",") 会把 if_not_exists 的内部逗号切错。
 */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/**
 * 本地 JSON 文件支撑的 fake DynamoDBDocumentClient。
 *
 * 生产 SyncRepository / DynamoFileMetadataRepository 发 GetCommand / PutCommand /
 * UpdateCommand（UpdateCommand 在缺陷 A 原子化修复后引入）。这里忠实复刻这几类命令
 * 用到的固定表达式形态，让真实 repository 的版本守卫 / 游标前向单调 / 原子计数逻辑原样生效。
 */
class LocalJsonDocumentClient {
  private readonly routing: Record<string, TableRouting> = {
    [FINANCE_TABLE]: {
      dict: "finance_items",
      keyOf: (o) => `${String(o.PK)}|${String(o.SK)}`,
    },
    [SYNC_STATE_TABLE]: {
      dict: "sync_state_items",
      keyOf: (o) => String(o.sync_key),
    },
    [FILE_METADATA_TABLE]: {
      dict: "file_metadata_items",
      keyOf: (o) => String(o.file_id),
    },
  };

  constructor(
    private readonly stateFile: string,
    private readonly state: LocalState,
  ) {}

  async send(command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }): Promise<unknown> {
    const input = command.input;
    const table = this.routing[String(input.TableName)];
    if (!table) {
      throw new Error(`unknown table: ${String(input.TableName)}`);
    }
    const store = this.state[table.dict];

    // GetCommand 带 Key；PutCommand 带 Item；UpdateCommand 带 Key + UpdateExpression。
    if (input.UpdateExpression) {
      return this.applyUpdate(input, store, table);
    }
    if (input.Item) {
      const item = input.Item as Record<string, unknown>;
      const key = table.keyOf(item);
      this.assertCondition(input, store[key]);
      store[key] = item;
      await this.persist();
      return {};
    }
    if (input.Key) {
      const key = table.keyOf(input.Key as Record<string, unknown>);
      return { Item: store[key] };
    }
    throw new Error(`unsupported command: ${command.constructor.name}`);
  }

  /**
   * 复刻生产 SyncRepository 用到的 UpdateItem 语义（缺陷 A 原子化修复后引入）：
   *   - `ADD a :x, b :y`：对数字属性原子自增（不存在按 0 起算）。
   *   - `SET k = :v, k2 = if_not_exists(k2, :d), ...`：赋值，支持 if_not_exists 兜底。
   *   - ExpressionAttributeNames（`#status` 等）占位符还原。
   *   - ConditionExpression：`attribute_exists(sync_key)`、`#status = :queued`、
   *     `attribute_not_exists(cursor_promoted) OR cursor_promoted = :false`。
   *   - ReturnValues：ALL_OLD 返回更新前快照，ALL_NEW 返回更新后快照。
   * 本地单线程顺序执行，原子性天然满足；这里只需让真实 repository 的表达式跑通。
   */
  private applyUpdate(
    input: Record<string, unknown>,
    store: Record<string, Record<string, unknown>>,
    table: TableRouting,
  ): { Attributes?: Record<string, unknown> } {
    const key = table.keyOf(input.Key as Record<string, unknown>);
    const before = store[key];
    const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
    const resolveName = (n: string): string => names[n] ?? n;

    this.assertUpdateCondition(
      input.ConditionExpression as string | undefined,
      before,
      names,
      values,
    );

    const next: Record<string, unknown> = { ...(before ?? {}) };
    // 新建时补主键（Key 里的属性）。
    for (const [k, v] of Object.entries(input.Key as Record<string, unknown>)) {
      next[k] = v;
    }

    const expr = input.UpdateExpression as string;
    const addMatch = expr.match(/ADD\s+(.+?)(?:\s+SET\s+|$)/s);
    if (addMatch) {
      for (const part of addMatch[1].split(",")) {
        const [rawName, ph] = part.trim().split(/\s+/);
        const name = resolveName(rawName);
        next[name] = Number(next[name] ?? 0) + Number(values[ph] ?? 0);
      }
    }
    const setMatch = expr.match(/SET\s+(.+?)$/s);
    if (setMatch) {
      for (const part of splitTopLevel(setMatch[1])) {
        const eq = part.indexOf("=");
        const name = resolveName(part.slice(0, eq).trim());
        const rhs = part.slice(eq + 1).trim();
        const ifne = rhs.match(/^if_not_exists\(\s*([\w#]+)\s*,\s*(:\w+)\s*\)$/);
        if (ifne) {
          const existingName = resolveName(ifne[1]);
          next[name] = next[existingName] ?? values[ifne[2]];
        } else {
          next[name] = values[rhs];
        }
      }
    }

    store[key] = next;
    void this.persist();
    return {
      Attributes: input.ReturnValues === "ALL_OLD" ? before : next,
    };
  }

  /** UpdateItem 的 ConditionExpression 判定（仅覆盖生产用到的几种形态）。 */
  private assertUpdateCondition(
    expr: string | undefined,
    existing: Record<string, unknown> | undefined,
    names: Record<string, string>,
    values: Record<string, unknown>,
  ): void {
    if (!expr) return;
    const fail = (): never => {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    };
    // attribute_exists(<key>)
    const existsMatch = expr.match(/^attribute_exists\(\s*(\w+)\s*\)$/);
    if (existsMatch) {
      if (!existing) fail();
      return;
    }
    // #x = :y（如 #status = :queued）
    const eqMatch = expr.match(/^([\w#]+)\s*=\s*(:\w+)$/);
    if (eqMatch) {
      const attr = names[eqMatch[1]] ?? eqMatch[1];
      if (!existing || String(existing[attr]) !== String(values[eqMatch[2]])) fail();
      return;
    }
    // attribute_not_exists(x) OR x = :false（提升锁）
    const lockMatch = expr.match(
      /^attribute_not_exists\(\s*(\w+)\s*\)\s+OR\s+(\w+)\s*=\s*(:\w+)$/,
    );
    if (lockMatch) {
      const attr = lockMatch[1];
      if (existing && existing[attr] !== undefined &&
          String(existing[attr]) !== String(values[lockMatch[3]])) fail();
      return;
    }
    // 其余形态交给 Put 的 assertCondition（attribute_not_exists OR attr <= :v）。
    this.assertCondition({ ConditionExpression: expr, ExpressionAttributeValues: values }, existing);
  }

  /**
   * 复刻生产用到的两种 ConditionExpression：
   *   attribute_not_exists(<key>) OR <attr> <= :placeholder
   * 不存在旧 item → attribute_not_exists 成立，放行；存在 → 看 <attr> <= 阈值。
   * 不满足时抛 ConditionalCheckFailedException，与 DynamoDB 一致（repo 会吞为 no-op）。
   */
  private assertCondition(
    input: Record<string, unknown>,
    existing: Record<string, unknown> | undefined,
  ): void {
    const expr = input.ConditionExpression as string | undefined;
    if (!expr) return;
    if (!existing) return; // attribute_not_exists(...) 成立

    const match = expr.match(/(\w+)\s*<=\s*(:\w+)/);
    if (!match) return;
    const [, attr, placeholder] = match;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<
      string,
      unknown
    >;
    const threshold = values[placeholder];
    const current = existing[attr];
    // 守卫属性缺失视为更旧（放行覆盖）；否则按字符串比较（last_modified_at 是 ISO，可比）。
    const passes =
      current === undefined ||
      current === null ||
      String(current) <= String(threshold);
    if (!passes) {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.stateFile), { recursive: true });
    await writeFile(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`);
  }
}

async function loadState(stateFile: string): Promise<LocalState> {
  try {
    return normalizeState(
      JSON.parse(await readFile(stateFile, "utf-8")) as Partial<LocalState>,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return normalizeState({});
  }
}

/** 本地 S3 替身：把 raw page 写到 rawDir 下的文件，presigned URL 退化为本地路径。 */
class LocalFileObjectStore implements FileObjectStore {
  constructor(private readonly rawDir: string) {}

  async putJsonObject(input: {
    key: string;
    body: unknown;
  }): Promise<PutObjectResult> {
    const body = `${JSON.stringify(input.body, null, 2)}\n`;
    const path = join(this.rawDir, input.key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    return {
      bucket: "local",
      key: input.key,
      size_bytes: Buffer.byteLength(body),
      sha256: createHash("sha256").update(body).digest("hex"),
    };
  }

  async createPresignedGetUrl(input: {
    bucket: string;
    key: string;
    expiresInSeconds: number;
  }): Promise<string> {
    void input.bucket;
    void input.expiresInSeconds;
    return join(this.rawDir, input.key);
  }

  async getJsonObject(input: { bucket: string; key: string }): Promise<unknown> {
    void input.bucket;
    return JSON.parse(
      await readFile(join(this.rawDir, input.key), "utf-8"),
    ) as unknown;
  }
}

/** 本地 SQS 替身：把投影消息收进内存，runOnce 里同步消费。 */
class LocalProjectionQueue implements ProjectionQueue {
  readonly messages: ProjectionMessage[] = [];

  async send(message: ProjectionMessage): Promise<void> {
    this.messages.push(message);
  }
}

async function runOnce(stateFile: string, rawDir: string): Promise<void> {
  const startedAt = Date.now();
  const requestId = `local-${startedAt}`;
  const logger = createLogger({ service: "sync-erp-local", request_id: requestId });

  // 加载本地 state，注入 fake client，装配【真实】生产组件。
  const state = await loadState(stateFile);
  const docClient = new LocalJsonDocumentClient(
    stateFile,
    state,
  ) as unknown as DynamoDBDocumentClient;
  const syncRepository = new SyncRepository(
    docClient,
    FINANCE_TABLE,
    SYNC_STATE_TABLE,
  );
  const fileRepository = new DynamoFileMetadataRepository(
    docClient,
    FILE_METADATA_TABLE,
  );
  const objectStore = new LocalFileObjectStore(rawDir);
  const fileService = new FileService(objectStore, fileRepository);
  const queue = new LocalProjectionQueue();
  const service = new SyncService(
    new MockErpFetcher(),
    syncRepository,
    fileService,
    queue,
  );
  const projector = new RawProjectionService(
    fileRepository,
    objectStore,
    syncRepository,
  );

  try {
    const report = await service.run();
    // 与生产「投影确认后才推进游标」一致：在 service.run() 之后同步消费队列做投影。
    for (const message of queue.messages) {
      await projector.project(message);
    }
    const durationMs = Date.now() - startedAt;

    logger.info("local sync completed", {
      ...report,
      state_file: stateFile,
      finance_item_count: Object.keys(state.finance_items).length,
      file_metadata_count: Object.keys(state.file_metadata_items).length,
      sync_state_count: Object.keys(state.sync_state_items).length,
      status: "success",
      duration_ms: durationMs,
    });
    emitMetrics(
      { service: "sync-erp-local", operation: "RunIncrementalSyncLocal" },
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
    logger.error("local sync failed", {
      status: "failure",
      error_type: err instanceof Error ? err.name : "UnknownError",
      error_message: err instanceof Error ? err.message : String(err),
      duration_ms: durationMs,
    });
    emitMetrics(
      { service: "sync-erp-local", operation: "RunIncrementalSyncLocal" },
      [
        { name: "SyncFailure", unit: "Count", value: 1 },
        { name: "SyncDurationMs", unit: "Milliseconds", value: durationMs },
      ],
    );
    throw err;
  }
}

function fakeContext(): Context {
  return { awsRequestId: `local-${Date.now()}` } as Context;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      state: { type: "string", default: DEFAULT_STATE_FILE },
      rawDir: { type: "string", default: DEFAULT_RAW_DIR },
      watch: { type: "boolean", default: false },
      every: { type: "string", default: "10" },
    },
  });

  // Keep imported aws-lambda Context type exercised for parity with Lambda debugging.
  void fakeContext();

  if (!values.watch) {
    await runOnce(values.state, values.rawDir);
    return;
  }

  const everySeconds = Number.parseInt(values.every, 10);
  if (!Number.isFinite(everySeconds) || everySeconds <= 0) {
    throw new Error("--every must be a positive integer number of seconds");
  }

  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      service: "sync-erp-local",
      message: "local schedule started",
      every_seconds: everySeconds,
      state_file: values.state,
      raw_dir: values.rawDir,
    }),
  );

  await runOnce(values.state, values.rawDir);
  setInterval(() => {
    runOnce(values.state, values.rawDir).catch((err) => {
      console.error(err);
    });
  }, everySeconds * 1000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
