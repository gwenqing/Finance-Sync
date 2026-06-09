# Campfire Finance Invoice API

对接 Campfire ERP 财务数据的一个最小切片：用 DynamoDB 建模供应商与发票，通过一个
Lambda + API Gateway HTTP API 暴露「按 `supplier_id` 查询该供应商所有发票」的接口；
另有一个 EventBridge 定时触发的同步 Lambda，把 ERP 数据增量灌进表里，并把 ERP 原文归档到 S3。
全部资源由 AWS SAM 定义、一键部署。

> 入职前练习，重点是工程思路与代码习惯，而非功能堆砌。

---

## What it does

一个只读查询接口：

```
GET /invoices?supplier_id=SUP001
```

返回该供应商的所有发票（JSON）。查不到供应商或供应商无发票时返回 `200 + 空列表`，
而非 404 —— 空结果是正常业务态。

外加一条**数据进表的链路**：定时触发的同步 Lambda 从 ERP（当前为 mock）增量拉取
供应商与发票，先把 ERP 原文归档到 S3，再通过 SQS 异步投影到业务查询表，供查询接口读取。

## Architecture

```
浏览器 / curl
     │  GET /invoices?supplier_id=xxx
     ▼
API Gateway HTTP API ──► Lambda 查询 ───────────────► CampfireFinance (查询投影)
        │                                                   ▲
        │ GET /files/{file_id}/download-url                 │ raw_file_id
        ▼                                                   │
    File Lambda ───────► FileMetadata ───────► S3 原文归档 ◄─┘
                                                              ▲
EventBridge ──► Sync/Ingest Lambda ──► ErpFetcher ──► S3 + FileMetadata + SyncState
                                      │
                                      ▼
                               SQS Projection Queue ──► ProjectRaw Lambda ──► CampfireFinance
                                                        │
                                                        └──► SyncState page status
```

- **HTTP API**（非 REST API）：更便宜、更快、配置更简单，本场景不需要 REST 的高级特性。
- **查询 Lambda**：单函数，handler 保持瘦（解析入参 / 调查询 / 组装响应分层），最小 IAM 权限（只读）。
- **同步 Lambda（Ingest）**：EventBridge 定时触发，只负责增量拉取、原文归档、写 FileMetadata/SyncState、投递 SQS。
- **投影 Lambda（ProjectRaw）**：SQS 触发，从 S3 原文 page 映射出供应商/发票摘要，幂等写入业务表。
- **文件模块**：`src/files/` 是共享模块，统一管理 `file_id -> S3 bucket/key` 元数据和加签 URL。
- **DynamoDB**：三张表分离职责：业务查询表、文件元数据表、同步状态表；均为 `PAY_PER_REQUEST`。
- **运行时**：Lambda `nodejs20.x` + arm64，SAM `BuildMethod: esbuild` 直接编译打包 TypeScript。
- **SDK**：AWS SDK v3，`@aws-sdk/lib-dynamodb` 的 `DynamoDBDocumentClient`（共享单例，见 `src/shared/dynamo.ts`）。
- **可观测性**：结构化 JSON 日志、CloudWatch EMF 业务指标、Lambda X-Ray tracing、
  CloudWatch Logs 保留期与基础告警都由代码和 SAM 模板显式定义。

## ERP 数据同步（Sync）

原始查询切片缺了关键一环：**数据怎么进表**。手动 seed 只能演示，不能反映真实场景下
「ERP 持续产生数据、查询服务需要保持同步」的工程现实。这条链路把这一环补齐，也是
体现系统设计取舍的地方。

**设计要点：**

- **抽象数据来源**：同步 Lambda 把 ERP 访问抽象成 `ErpFetcher` 接口。默认注入
  `MockErpFetcher`（读 `src/sync-erp/erp_snapshot.json`）；另有 `RandomErpFetcher` 每轮现造随机供应商/
  发票/tombstone（部署时 `--erp-source random` 切换，验证增量与投影在变化数据下的行为）；
  真实实现 `HttpErpFetcher` 留了骨架注释。三者满足同一接口，由 composition root 按需选择。
  题目明确「不需要真接入 Campfire」，这样既满足要求，又让未来接真实 API 时无侵入替换。
- **增量游标**：`SyncState` 表里存一条同步游标（`sync_key=CURSOR#<entity>`，含 `last_successful_sync_at`）。
  每次同步读出游标，用 `last_modified_at__gte` 增量翻页拉取，只取上次之后变更的记录，避免全量重扫。
- **原文归档**：Ingest 按 ERP page 归档原始响应到 S3，文件元数据写入独立 `FileMetadata` 表；
  供应商/发票摘要只保存 `raw_file_id`，不暴露 bucket/key。
- **同步运行状态**：每次定时任务写一条独立 `SyncState` 表记录，先 `RUNNING`，
  Ingest 入队完成后 `QUEUED`；待该 run 全部 page 投影成功转 `PROJECTED`，
  有 page 进 DLQ 则停在 `PARTIAL_FAILED`；Ingest 自身失败为 `FAILED`。
  ProjectRaw 还会为每个 page 写 `PROJECTED` / `FAILED` 状态。
- **异步投影**：raw page 进入 SQS，ProjectRaw 从 S3 读取原文再写 `CampfireFinance`。
  单页失败只影响该 page，可由 SQS 重试 / DLQ 接管。
- **顺序无关、可重放的幂等写**：active 投影与 deleted 投影走同一条 standard SQS 队列，
  standard SQS **不保证投递顺序**——一条晚到的「活跃 upsert」若直接覆盖，会把已删除发票复活。
  因此 ProjectRaw 写 `CampfireFinance` 用 **`last_modified_at` 版本守卫的条件写**
  （`ConditionExpression`）：只有传入记录的 `last_modified_at >= 表中已存的` 才覆盖，
  过期写入被拒当 no-op。这样投影与 SQS 顺序无关、重复投递结果一致，删票不会复活。
- **软删除（tombstone）**：ERP 侧删除的记录通过 `include_deleted` 拉回，写入 tombstone 标记
  （含 `last_modified_at`，参与上面的版本守卫），而非物理删除，保留审计痕迹；
  查询接口会过滤 `is_deleted=true` 的记录，不把软删除发票返回给调用方。
- **游标推进边界（避免丢数据）**：游标**不在入队那一刻推进**。若入队即推进，而某个 page
  耗尽 SQS 重试进了 DLQ，游标已越过这些记录、下轮又不回源 ERP，数据就永久漏了。
  正确做法：Ingest 入队后只把候选游标记在 `RUN#` 上、状态置 `QUEUED`；
  待该 run 全部 page `PROJECTED` 后，才把候选游标提升为真正的 `CURSOR#`。
  任一 page 进 DLQ → 游标原地不动，下轮从 ERP 安全重拉（重放安全，靠上面的版本守卫）。
  游标写入本身前向单调（条件写），并发/乱序的旧候选游标无法让它回退。
- **同步频率**：由 SAM 参数 `SyncSchedule` 控制，默认 `rate(1 hour)`。

部署后可手动 invoke 同步函数触发一次同步做演示（函数名见 Outputs 的 `SyncFunctionName`）：

```bash
aws lambda invoke --function-name <SyncFunctionName> /dev/stdout
```

本地不依赖 AWS 也能先调试同步链路。脚本复用生产 Ingest + Projector 逻辑，
只把 DynamoDB/S3/SQS 换成本地 JSON/文件/内存队列，便于验证游标、入队、投影、tombstone、日志与指标：

```bash
# 跑一次同步，三组本地表写到 .local/sync-state.json
# ERP 原文 page 写到 .local/raw/raw/erp/...
npm run sync:local

# 模拟 EventBridge 定时触发，每 10 秒跑一次
npm run sync:local:watch -- --every 10
```

第一次运行会归档 6 个 raw page，投递 6 条本地队列消息，投影出 3 个供应商、5 张发票、
1 条 tombstone，并写入 sync run + page 状态。本地脚本在 `service.run()` 后同步消费队列做投影，
所有 page 投影成功后游标才被提升（与生产「投影确认后才推进」一致）；
第二次运行因游标已推进，增量数量应为 0。`.local/` 是本地调试状态目录，已加入 `.gitignore`。

## DynamoDB data model

三张 DynamoDB 表分离职责。

### CampfireFinance 业务查询表

`CampfireFinance` 使用复合主键 `PK` + `SK`（均为 String）。供应商元数据与它的发票
**共置在同一分区**，核心查询退化为一次主键 `Query`。

| 实体 | PK | SK | 关键属性 |
|------|----|----|---------|
| 供应商 | `SUPPLIER#<supplier_id>` | `METADATA` | name, email, phone, tax_id |
| 发票 | `SUPPLIER#<supplier_id>` | `INVOICE#<issue_date>#<invoice_id>` | amount, currency, issue_date, status |

### FileMetadata 文件元数据表

| 主键 | 关键属性 |
|------|---------|
| `file_id` | bucket, key, sha256, content_type, size_bytes, sync_run_id |

### SyncState 同步状态表

| 主键 `sync_key` | 用途 | 关键属性 |
|-----------------|------|---------|
| `CURSOR#<entity>` | 同步游标 | last_successful_sync_at |
| `RUN#<sync_run_id>` | 定时任务运行记录 | status, cursor_from, cursor_to, counts, error |

核心查询：

```
KeyConditionExpression:
    PK = "SUPPLIER#<supplier_id>" AND begins_with(SK, "INVOICE#")
```

SK 里嵌入零填充的 `issue_date`，发票天然按日期有序，也为未来「按日期范围查询」
预留零改造空间。完整设计与 GSI 取舍见 [`doc/data-model.md`](doc/data-model.md)。

## API

**请求**

| 参数 | 位置 | 必填 | 说明 |
|------|------|------|------|
| `supplier_id` | query string | 是 | 供应商 ID，如 `SUP001`；允许字母、数字、下划线、连字符，最长 64 位 |
| `limit` | query string | 否 | 每页发票数，整数 `[1, 100]`，缺省 `25`；越界或非整数返回 `400` |
| `cursor` | query string | 否 | 上一页响应的 `next_cursor`，用于取下一页；首页不传。不透明 token（内部是 DynamoDB `LastEvaluatedKey` 的 base64url 编码），非法 cursor 返回 `400` |

> **服务端分页（真分页，非内存切片）**：单次请求用 DynamoDB 原生 `Limit` 只取一页，
> 用 `ExclusiveStartKey` / `LastEvaluatedKey` 续页，不会把整个供应商分区读进 Lambda 内存。
> 游标对调用方不透明——内部主键结构被 base64url 包起来，调用方不该解析或构造它，只需把
> `next_cursor` 原样回传。`begins_with(SK, "INVOICE#")` 是 key condition 而非 filter，
> 所以 `Limit` 精确计发票行、不会被 `METADATA` 行稀释。

**响应**

| 状态码 | 场景 | body |
|--------|------|------|
| `200` | 查询成功（含空结果） | `{ supplier_id, count, invoices: [...], next_cursor }` |
| `400` | 缺少/非法 `supplier_id`、非法 `limit`、非法 `cursor` | `{ error }` |
| `500` | 未预期的服务端异常 | `{ error }`（不泄露内部细节） |

> `count` 是**本页**发票数，不是全量总数——服务端分页下不预先统计总数（避免额外全表扫描）。
> `next_cursor` 为不透明字符串表示「还有下一页」，为 `null` 表示「已到末页」。

所有 HTTP API 路由都需要统一访问 key：

```
x-api-key: <ApiAccessKey>
```

内部追溯接口：

```
GET /files/{file_id}/download-url
```

HTTP API 挂了默认 Lambda authorizer：请求必须带 `x-api-key` 头，值与部署时写入 SSM 的
`ApiAccessKey` 一致才放行；缺失或不匹配返回 `401`。生产环境应替换为 Cognito/JWT/IAM
等用户级鉴权，这里用统一高熵 key 先把发票查询、运维接口和原文下载全部收口。

返回短期有效的 S3 presigned URL：

```json
{
  "file_id": "raw_20260609T055723495Z_invoices_0001",
  "expires_in_seconds": 300,
  "url": "https://..."
}
```

运维台同步记录接口：

```
GET /sync-runs
GET /sync-runs/{sync_run_id}/raw-files
GET /app-logs        # 实时穿透 CloudWatch Logs Insights，不做二次存储
```

前端在“定时任务执行记录”里点击某次 run 的“原文数据”，会先调用
`/sync-runs/{sync_run_id}/raw-files` 列出该次同步归档的 raw page；点击“下载”后再调用
`/files/{file_id}/download-url` 获取 S3 presigned URL。远程环境下前端需要在“设置”页输入
部署脚本生成/传入的 API access key；key 不再编译进 Vite 静态产物。

成功响应示例：

```json
{
  "supplier_id": "SUP001",
  "count": 2,
  "invoices": [
    {
      "invoice_id": "INV001",
      "supplier_id": "SUP001",
      "amount": "10.00",
      "currency": "USD",
      "issue_date": "2026-01-15",
      "status": "PAID",
      "last_modified_at": "2026-01-15T12:00:00Z",
      "raw_file_id": "raw_20260609T055723495Z_invoices_0001"
    }
  ],
  "next_cursor": null
}
```

取下一页：把上一页响应里的 `next_cursor` 作为 `cursor` 回传（`next_cursor=null` 时即末页，无需再请求）：

```
GET /invoices?supplier_id=SUP001&limit=25&cursor=<上一页的 next_cursor>
```

> `amount` 是**字符串**：JS 没有 `Decimal` 类型，`DynamoDBDocumentClient` 默认把 Number
> 解码为 JS `number`（IEEE-754 双精度浮点）会损失精度。所以金额改为**以 String 属性存储、
> String 输出**，端到端不经过浮点。消费方若要做数值运算需自行解析（`parseFloat` /
> decimal 库）。前端契约不变（`amount` 仍是 string）。这是精度优先的有意取舍。

**Live endpoint**（已部署，us-east-1）

```bash
# API（所有路由需带 x-api-key 头）
curl -H "x-api-key: <ApiAccessKey>" \
  "https://s1jexjtswb.execute-api.us-east-1.amazonaws.com/invoices?supplier_id=SUP001"

# 前端（私有 S3 + CloudFront）
https://d12yyb8xlbbkz6.cloudfront.net
```

> `<ApiAccessKey>` 是部署时传入的高熵 key，存于 SSM，不入库；前端在「设置」页填入同一个 key。
> 重新部署后地址若变化，从 `Outputs` 的 `ApiBaseUrl` / `WebUrl` 取最新值
> （或 `sam list stack-outputs --stack-name campfire-finance`）。

## Deploy

前提：已安装 [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html)
和 Node.js 20，并配置好 AWS 凭证（`aws configure`）。`samconfig.toml` 已预置 stack 名、
region 等参数，首次部署无需 `--guided`。

```bash
# 1. 安装依赖（esbuild 等构建期依赖）
npm install

# 2. 一键初始化 AWS 资源并把远程 API 写入前端配置
npm run aws:init -- --seed --sync-once
```

CORS 默认允许 `http://localhost:5173`（本地 Vite dev）。部署到生产时通过参数覆盖：

```bash
npm run aws:init -- --cors-origin https://your-frontend.example
```

同步频率也可通过参数覆盖：

```bash
npm run aws:init -- --sync-schedule "rate(15 minutes)"
```

日志保留天数也可覆盖，避免 CloudWatch Logs 无限增长：

```bash
npm run aws:init -- --log-retention-days 7
```

同步数据来源可在 `mock`（读本地 seed 快照，默认）与 `random`（每轮现造随机供应商/发票/tombstone）之间切换：

```bash
npm run aws:init -- --erp-source random --sync-once
```

初始化脚本会完成这些事：

- 检查 `node` / `npm` / `aws` / `sam` 是否可用。
- 安装根目录和 `web/` 依赖。
- 生成或使用 `--api-key`，传给 SAM 的 `ApiAccessKey` 参数。
- 可选使用 `--alarm-email` 给 CloudWatch alarm 创建邮件订阅。
- 可选使用 `--erp-source random` 把同步 Lambda 的数据来源切到随机生成器（默认 `mock` 读 seed）。
- `sam build` + `sam deploy`。
- 读取 `ApiBaseUrl` / `TableName` / `SyncFunctionName` 等 stack outputs。
- 写入 `web/.env.local`：

```bash
VITE_API_BASE_URL=https://<api-id>.execute-api.<region>.amazonaws.com
```

- `--seed` 会把 `seed/seed_data.json` 灌进远程 DynamoDB 业务表。
- `--sync-once` 会手动 invoke 一次同步 Lambda。

如果 AWS 资源已存在，只想刷新前端远程 API 配置：

```bash
npm run aws:init -- --skip-deploy
```

所有 HTTP API 路由走 Lambda authorizer 鉴权，部署时必须传入一个高熵随机 key；模板会把它写进
SSM，运行时由 authorizer 读取并与请求头 `x-api-key` 比对（详见下方 Security）：

```bash
sam deploy --parameter-overrides ApiAccessKey="$(openssl rand -hex 32)"
```

### 前端部署到 S3 + CloudFront（可选）

`web/` 是纯静态 Vite 站点，构建产物可托管在 S3 + CloudFront 上。模板已声明
**私有 `WebBucket` + CloudFront(OAC) `WebDistribution`**：bucket 完全私有（不开公读、
不开静态网站托管），只有该 distribution 能通过 OAC 读取；HTTPS、CDN 缓存、SPA 路由兜底
（403/404 → `index.html`）都由 CloudFront 承担。CloudFront 域名已自动加入 HTTP API 的
CORS 允许源，浏览器请求不会被拦。

注意 `VITE_API_BASE_URL` 是**构建期**注入的，必须先拿到 stack outputs 再构建：

```bash
# 1. 部署后取 outputs（含 ApiBaseUrl / WebBucketName / WebDistributionId / WebUrl）
sam list stack-outputs --stack-name <stack-name>

# 2. 用真实 API URL 构建前端（写进 web/.env.production 或直接传环境变量）
cd web
echo "VITE_API_BASE_URL=https://<api-id>.execute-api.<region>.amazonaws.com" > .env.production
npm run build               # 产出 web/dist

# 3. 同步到 S3，并让 CloudFront 失效旧缓存
aws s3 sync dist "s3://<WebBucketName>" --delete
aws cloudfront create-invalidation --distribution-id <WebDistributionId> --paths "/*"

# 4. 浏览器打开 outputs 里的 WebUrl（https://xxx.cloudfront.net）
```

> 首次创建 CloudFront distribution 需要十几分钟才完全就绪。改了 API URL 必须重新
> `npm run build` 再 sync —— 旧包里的地址是构建时写死的。

## Seed data

题目说手动插入即可。这里额外提供一个幂等脚本，让 seed 可复现、可一键重灌：

```bash
# 表名从 --table 或 TABLE_NAME 环境变量取
npm run seed -- --table <stack-name>-CampfireFinance
```

数据见 [`seed/seed_data.json`](seed/seed_data.json)：3 个供应商（含一个无发票的，
用于演示空结果态）、跨多种币种 / 状态 / 日期的发票。
[`src/sync-erp/erp_snapshot.json`](src/sync-erp/erp_snapshot.json) 则是 mock ERP 快照（含 active 与 deleted
记录），供同步 Lambda 的 `MockErpFetcher` 读取。

验证：

```bash
curl "<API_URL>/invoices?supplier_id=SUP001"
```

## Test

```bash
npm install
# 类型检查（tsc --noEmit）
npm run build
# 单元测试（vitest run）
npm test
# 本地同步链路调试（不依赖 AWS）
npm run sync:local
```

测试用 **vitest + aws-sdk-client-mock**（mock AWS SDK v3 的调用，不连真实云、CI 友好），
共 47 个测试，覆盖查询四层 + 同步骨架 + 文件下载鉴权：

- **转换层**（serializers）：String 金额保精度、缺字段容错。
- **服务层**（service）：缺参 / 空白 / 非法 `supplier_id` 抛 `ValidationError`、空结果是正常态、
  tombstone 过滤、编排持久层 + 转换层（用注入的 fake repository，不依赖 AWS）。
- **持久层**（repository）：mock `QueryCommand`，验证主键 Query、`begins_with` 过滤
  `METADATA`、供应商隔离、分页。
- **接口层**（handler）：端到端覆盖 200 正常、缺参 400、空结果 200、异常 500 不泄露细节。
- **同步链路**（sync-erp / project-raw）：`MockErpFetcher` 增量拉取、raw page 归档、
  SQS 投递、本地投影、幂等 upsert、tombstone、page 状态记录。
- **HTTP API 鉴权**（authorizer）：x-api-key 匹配放行、不匹配拒绝、header 名大小写不敏感、
  SSM 读取失败 fail-closed 拒绝（不抛错）。

## Observability

这个练习不只让链路“能跑”，也补了最小可排障能力：

- **结构化日志**：`src/shared/logger.ts` 统一输出 JSON。查询日志包含 `service`、`request_id`、
  `supplier_id`、`status_code`、`invoice_count`、`duration_ms`、`error_type` 等字段；
  同步日志包含 `cursor_from`、`cursor_to`、`suppliers_upserted`、`invoices_upserted`、
  `invoices_deleted`、`raw_files_archived`、`pages_queued`、`sync_run_id`、`duration_ms`；
  投影日志包含 `raw_file_id`、`entity`、`record_count`、失败 page 信息。
- **业务指标**：`src/shared/metrics.ts` 输出 CloudWatch EMF。查询指标包括
  `GetInvoicesSuccess`、`GetInvoicesValidationError`、`GetInvoicesServerError`、
  `GetInvoicesEmptyResult`、`InvoicesReturned`、`GetInvoicesDurationMs`；同步指标包括
  `SyncSuccess`、`SyncFailure`、`RawFilesArchived`、`PagesQueued`、`ProjectionSuccess`、
  `ProjectionFailure`、`RecordsProjected`、`SyncDurationMs`。namespace 由 `METRICS_NAMESPACE` 控制，默认 `CampfireFinance`。
- **运行状态**：定时任务 run/page 状态进入 `SyncState` 表，适合给管理台做可追溯视图。
  普通应用日志只进 CloudWatch，不再复制到 DynamoDB，避免把日志系统做成业务库负担。
- **Tracing**：SAM 对 Lambda 开启 `Tracing: Active`，可在 X-Ray 里看 Lambda 与 AWS SDK 调用耗时。
- **日志保留**：SAM 显式创建 Lambda LogGroup，默认保留 14 天，可通过 `LogRetentionDays` 覆盖。
- **基础告警**：SAM 定义查询 Lambda `Errors` / `Duration`、同步 Lambda `Errors` /
  `Throttles`、投影 Lambda `Errors`、投影 DLQ 可见消息告警，并统一接入 SNS topic。
  可通过 `AlarmNotificationEmail` / `--alarm-email` 创建邮件订阅；生产可继续接 Slack 或 PagerDuty。

排查一个 `500` 的基本路径：

```text
1. 用 request_id 或 supplier_id 在 CloudWatch Logs 搜索结构化日志
2. 看 CampfireFinance / GetInvoicesServerError 是否上升
3. 看 Lambda Errors / Duration 告警是否触发
4. 进 X-Ray trace 查看耗时集中在 Lambda 逻辑还是 DynamoDB 调用
```

## Key design decisions

**1. 业务查询表内部采用共置分区设计。**

唯一的查询访问模式是「按 `supplier_id` 查所有发票」。把供应商和它的发票放进业务表的同一个分区、
同一个分区（共享 `PK`），这个查询就退化成一次主键 `Query` —— 无 join、无 GSI、
最高效的读取方式。这是 DynamoDB「访问模式驱动建模」的标准做法：先确定要支持的查询，
再让表结构去贴合，而不是照搬关系型的「一实体一表」。

「不加 GSI」也是有意的决策：在出现第二种访问模式之前，加 GSI 只会带来额外的写放大
与成本。未来若要「按发票号反查」或「跨供应商按日期查询」，再加对应 GSI —— 方案与
热分区取舍已在 `doc/data-model.md` 写清。

**2. 同步链路把数据来源抽象成接口。**

原始切片只做「查」，没回答「数据怎么进来」。现在链路拆成 Ingest 与 Projection：
Ingest 只保证 ERP raw page 落 S3 并入队；ProjectRaw 负责把 raw page 投影成查询模型。
这样映射失败可以按 page 重试，也可以从 S3 raw 重放。

**3. 金额以 String 存储而非 Number。**

JS 无 `Decimal`，浮点会引入 IEEE-754 误差。财务金额端到端走 String，精度优先。

**4. 可观测性进入代码与 IaC，而不是只写在文档里。**

日志、指标、tracing、日志保留和基础告警都在 `src/shared/*` 与 `template.yaml` 里落地。
这样故障排查不是靠临时加 `console.log`，而是每次请求和每次同步都有可检索上下文、业务计数和平台告警。

**5. 原文归档与在线查询解耦。**

DynamoDB 里的供应商/发票是面向查询的摘要模型，S3 里的 raw page 才是 ERP 原文。业务 item
只保存 `raw_file_id`，真实 bucket/key、hash、content-type、大小、所属 sync run 存在 `FileMetadata`
元数据里。前端需要追溯时通过 `/files/{file_id}/download-url` 获取短期加签 URL，而不是直接接触 S3 path。

## Reliability engineering（异常 / 限速 / 重试 / 幂等）

「从 ERP 拉数据」看着是一行 `fetch`，真正决定它能不能上线的是失败路径。这一节按代码核实
（不是套通用模板）说清三件事：**哪些不变量已经落地、哪些是有意留的骨架、还有哪些已知缺陷
留待补**。先给容量基线，再讲不变量，最后诚实列出我在代码里发现的两个真实缺陷。

### 0. 容量与时延基线（先定量，再谈瓶颈）

没有量级的「系统设计」是空谈。给一组**当前规模**的实测/估算锚点，后面所有「够用 / 不够用」
都对着它说：

| 维度 | 当前（seed/mock） | 单次同步预算 | 触发改造的量级 |
|------|-------------------|--------------|----------------|
| 供应商数 | 3 | — | — |
| 发票数 | ~5 + 1 tombstone | — | 查询已服务端分页（`limit`+游标），单供应商 >1k 发票也只取一页 |
| 每轮 raw page | 6（`PAGE_SIZE=2`） | 6 次 S3 PUT + 6 条 SQS | 单轮 page 数 ×(投影耗时) 逼近 15min（见瓶颈 #3） |
| 查询时延 | 单次主键 `Query`，p99 预期 <50ms（个位数 item） | — | 单分区 item 上万 + 高读 QPS（见瓶颈 #2/#5） |
| 同步周期 | `rate(1 hour)`（可调） | Lambda 上限 15min | 单轮 >15min 或周期内跑不完（见缺陷 A） |
| 投影 SQS | `BatchSize=5`、`VisibilityTimeout=120s`、`maxReceiveCount=3` → DLQ | 单 page 最多被投 3 次 | — |
| 成本 | PAY_PER_REQUEST + Lambda，月内基本零费用（Free Tier） | — | 读 QPS 持续高时按需计费变贵，转预置或加缓存 |

> 数字大多是**估算与配置事实**（page 数、SQS 参数来自 `template.yaml`/`fetcher.ts`），
> 时延标注为「预期」而非压测结果——真值要部署后用 X-Ray / CloudWatch 实测，这里给的是
> 设计期的数量级判断。

### 1. 已落地的三条正确性不变量（经代码核实）

整条链路的安全性建立在三条不变量上，都能在代码里指到具体位置：

1. **投影幂等**（`sync-erp/repository.ts:264` `putFinanceItemVersioned`）：写 `CampfireFinance`
   用按主键 `PutItem` 覆盖（非 `UpdateItem` 累加），并加 `ConditionExpression:
   attribute_not_exists(PK) OR last_modified_at <= :lma`。过期/乱序/重复写被
   `ConditionalCheckFailedException` 拒为 no-op。→ 消息重投、SQS 乱序、DLQ 重放，最终态一致。
2. **删票不复活**：active 投影与 tombstone 走同一条 standard SQS（无序），但版本守卫使
   「晚到的旧活跃 upsert」无法覆盖「更新的 tombstone」——`last_modified_at` 较小直接被拒。
3. **游标前向单调**（`repository.ts:75` `setCursor`）：`CURSOR#` 写入也带
   `last_successful_sync_at <= :v` 条件，并发 run 拿旧候选游标回写会被拒，游标只升不降。

这三条合起来给出一个强保证：**拉取/投影侧无论怎么超时、重试、乱序、整轮失败，最坏后果
只是「下一轮从同一个游标重拉一遍」，不丢数据、不留脏数据。** 这也是下面敢把拉取容错降级为
「优化项」而非「正确性前提」的依据。

### 2. 拉取侧容错（当前是骨架，接 Campfire 时必须补）

真实 `HttpErpFetcher` 是 `fetcher.ts` 尾部的注释骨架（题目明确不要求真接入），所以下列
**尚未写进代码**，这里把方案定死，避免将来随手 `fetch` 了事：

- **超时**：每请求挂 `AbortController`（如 10s），单个慢请求不拖垮 15min Lambda 预算。
- **重试 + 退避**：`429`/`5xx`/网络抖动做有限次指数退避（如 3 次，base 200ms + 满 jitter）；
  `4xx`（除 429）是请求本身的错，**不重试**，直接抛错让本轮 run `FAILED`、游标不动。
- **限速**：优先读 `429` 的 `Retry-After` 头按其 sleep；无则退避。主动侧加客户端令牌桶，
  别把 ERP 自己打挂触发更狠的限流。
- **分页健壮性**：跟随 Campfire 的 `next` 绝对 URL 翻页（骨架已示范），不自拼 offset；对
  `next` 死循环设最大页数上限。
- **凭证**：API key 走 SSM SecureString 运行时读取，不进 env 明文（与 authorizer 同源策略）。

拉取中途失败本身已被设计吸收：Ingest 任一步抛错 → `app.ts:85` catch 写 run=`FAILED`、
**不推进游标**；已落 S3 的 raw page 只是无害冗余（同 `run_id` 前缀可识别/清理），业务表因
投影幂等不会留脏。

### 3. 已知缺陷与修复状态（诚实标注，不藏在「✅ 已实现」背后）

写系统设计文档不能只写漂亮的部分。下面三个是**读 `repository.ts` / `template.yaml`
后确认存在**的真实问题。其中 A、C 已修复并补了测试，B 仍是路线图（当前规模不触发）。

**缺陷 A — 候选游标提升存在并发丢更新（read-modify-write 非原子）。✅ 已修复。**
*原问题*：旧 `updateRunPageCounts` 的逻辑是 `getSyncState` 读出 `projected_pages`
→ 内存里 `+1` → `putSyncState` 整条覆盖，**没有原子计数器、没有条件写**。同一个 run 的
两个 page 若被两个并发 ProjectRaw 调用「同时」完成，二者都读到 `projected_pages=N`、都写回
`N+1`，丢掉一次自增。结果：计数永远到不了 `pages_queued`，游标永不提升、run 永远卡在
`QUEUED`——下一轮又从同一个旧游标重拉（靠幂等不会错乱，但会无限重复做无用功）。
*修复*（`repository.ts`）：
  - `projected_pages` / `failed_pages` 改用 DynamoDB 原子 `ADD`（`addRunPageCounts` 里
    `UpdateItem` + `ReturnValues: ALL_NEW`），自增在存储侧串行，并发无 lost update。
  - page 状态写改用 `UpdateItem` + `ALL_OLD`（`putPageStatus`）拿到旧状态，只有发生**真正
    的状态跃迁**时才动 run 计数——同一 page 被 SQS 重投不重复计数（幂等）。
  - 游标提升（`applyRunCompletion`）用 `cursor_promoted` 上的条件写抢锁，全局只成功一次。
  - `completeSyncRun` 的 QUEUED 路径也从「整条 `PutItem` 覆盖」改成 `UpdateItem`，且写完
    立刻评估一次提升，闭合「投影确认先到、QUEUED 写入后到」的对称竞态。
*测试*：`tests/sync-erp.test.ts` 新增「原子 ADD（非 read-modify-write）」「重投同页不重复
计数」两条用例，并改写既有用例匹配新的 `UpdateCommand` 形态；本地 `npm run sync:local`
两轮验证「第二轮增量为 0」，证明游标被正确提升。

**缺陷 B — 毒丸 page 会让游标永久停滞（运维悬崖）。⏳ 路线图。**
设计上「任一 page 进 DLQ → run 停 `PARTIAL_FAILED` → 游标不动」是为了不丢数据，但反面是：
只要那条 page 永远投不动（如 raw 格式坏、映射代码 bug），**游标就永远卡在该 run 之前**，
之后每一轮 Ingest 都从同一个旧游标重拉，增量窗口越拖越大、raw page 越堆越多。
*现状缓解*：DLQ 留存 14 天 + `ProjectionDlqVisibleMessagesAlarm` 在 DLQ 一有可见消息就告警，
逼人工介入。但「告警→人工修→重放」是手动闭环，没有自动兜底。
*修法*：DLQ 配 redrive 重放通道 + runbook；对「已进 DLQ 但人工确认可跳过」的 page 提供
显式 skip（标记该 page 为已处理、允许游标越过），把「不丢数据」与「不无限阻塞」解耦。

**缺陷 C（次要）— EventBridge 异步调用重试无 destination。✅ 已修复。**
*原问题*：同步 Lambda 由 EventBridge 异步触发，抛错后 Lambda 默认异步重试 2 次即丢弃，
模板未配 `EventInvokeConfig` 的 `OnFailure` destination。run 状态会落 `SyncState`（可查），
但平台层面的彻底失败没有死信去向。
*修复*（`template.yaml`）：给 `SyncErpFunction` 加 `EventInvokeConfig`
（`MaximumRetryAttempts: 2`、`MaximumEventAgeInSeconds: 3600`），`OnFailure` 指向专用
`SyncErpAsyncDeadLetterQueue`（SQS，留存 14 天），并补 `SyncErpAsyncDlqAlarm`
在该队列出现可见消息时告警，与现有 SNS 告警链路打通。彻底失败的事件不再静默丢弃，可查可重放。

---

## 系统瓶颈与演进预期

当前规模（见上方基线）无瓶颈。把**量级上去后第一个撞墙的地方**与**改造路径**按「先撞到的」
排序，每条都对着 §0 的基线给触发量级：

| # | 瓶颈 | 触发量级 | 现状为何够用 | 演进方向 | 是否需推倒重来 |
|---|------|----------|--------------|----------|----------------|
| 1 | ~~查询一次返回全部发票~~（已做服务端分页） | — | API 已暴露 `limit` + 不透明 `cursor`（包 `LastEvaluatedKey`）、回 `next_cursor`，前端「加载更多」逐页追加 | 单供应商发票破万再考虑：默认页大小调优、前端虚拟滚动 | 否，已落地 |
| 2 | **单 supplier 热分区** | 单分区 item 上万 + 高频读（接近 3000 RCU/分区上限） | 共置分区让查询变一次 Query，是特性 | 大客户按 `issue_date` 月分桶进多分区，或读侧缓存（#5） | 否，加分桶键 |
| 3 | **同步单函数顺序翻页** | 全量十万级 / 单轮 >15min | 增量窗口每轮只拉「变更过的」，量很小 | 按实体/日期分片多 Ingest 并行；或 Step Functions 分段续传 | 否，拆 fetcher 分片 |
| 4 | **单一全局游标** | 供应商与发票变更速率差异大、互相拖慢 | 共用 `CURSOR#INVOICE`，简单 | 按实体各维护游标，互不阻塞 | 否，已是 per-entity key |
| 5 | **每次查询直打 DynamoDB** | 读 QPS 高、热点反复查、按需计费变贵 | 主键 Query 已很快很便宜 | 读侧加 DAX / CloudFront 短 TTL 缓存 | 否，叠一层 |
| 6 | **tombstone 定位靠 mock 补字段** | 真接 Campfire，`include_deleted` 只回极少字段 | mock 在快照直接带 `supplier_id`/`issue_date` | 加 GSI 按 `invoice_id` 反查 SK，或维护 `id→SK` 映射 | 否，加 GSI |
| 7 | ~~候选游标提升丢更新（缺陷 A）~~（已修复） | — | 已改原子 `ADD` 计数 + `cursor_promoted` 条件写抢锁，并发投影无 lost update | 已落地，见 §3 缺陷 A | 否，已落地 |
| 8 | **毒丸 page 游标停滞（缺陷 B）** | 某 page 永久投不动 | DLQ 告警逼人工介入 | DLQ redrive + 显式 skip 通道（仍是路线图） | 否，加运维通道 |
| 9 | **SSM 单 key 鉴权** | 多用户/多租户/审计到人 | 练习内先把公网收口 | 换 Cognito/JWT/IAM，按角色授权 + key 轮换 | 否，换 authorizer |

**总基调**：地基——访问模式驱动的单表共置、原文归档 + 异步投影、上面三条正确性不变量——在
这些瓶颈触发时**都不需要推倒重来**（最后一列全是「否」）：分页已落地（`limit` + 游标）、
并行同步是拆 fetcher、缓存是叠一层、GSI 是按新访问模式增量加。原先并发丢更新的缺陷 A
已用 DynamoDB 原子 `ADD` + 提升锁条件写修复（见上 §3），缺陷 C 已加 EventBridge `OnFailure`
死信去向；仅剩缺陷 B（毒丸 page 游标停滞）作为已定位、有修法的运维项留待补。
当前实现不是「将来要重写的临时方案」，而是「**故意只做到当前规模、但每个扩展点都预留无侵入
改造路径、且已知缺陷都已定位并给出修法**」的最小切片。这正是两天时间该交付的东西：不堆功能，
而是把边界、不变量和缺陷都讲清楚。

---

## Production considerations

练习范围内做了有意简化，生产化时应补齐：

- **鉴权**：所有 HTTP API 路由已通过默认 Lambda authorizer 校验 `x-api-key`（key 存 SSM）。
  这能先完成公网收口；真正生产仍建议替换为 Cognito/JWT/IAM，并按用户、租户、角色做授权。
- **真实 ERP 接入**：把 `MockErpFetcher` 换成 `HttpErpFetcher`，对接 Campfire 真实 API
  （映射见 `doc/compfire_erp_finance_api_mapping.md`）。
- **凭证管理**：真实 API key 应放 SSM Parameter Store / Secrets Manager，不进 env 明文。
- **同步可靠性**：为同步函数配置失败告警与 DLQ（死信队列），失败可重投、可观测。
- **按实体维护游标**：供应商、发票分别维护各自的同步游标，互不阻塞。
- **分页**：查询接口已做服务端分页（`limit` + 不透明 `cursor`，响应回 `next_cursor`），单页直接由
  DynamoDB 原生 `Limit` 取数、`LastEvaluatedKey` 续页，不在内存里取全后切片；前端用「加载更多」续页。
  生产可在此基础上加默认排序方向切换、或把游标 token 加签防篡改。
- **告警通知**：当前 CloudWatch Alarm 已指向 SNS topic；生产应把该 topic 接到值班通知链路。
- **原文访问控制**：加签 URL 接口已随 HTTP API 默认 authorizer 收口；生产可进一步收紧为内部审计/管理员，
  并记录访问审计、缩短 URL 有效期、对 key 做轮换。
- **GSI**：运维接口已为 run 列表、日志视图和 raw file 列表添加专用 GSI；未来出现新访问模式时再按需添加。
- **CORS**：收紧到真实前端域名，不用 `*`。

---

## 生产就绪度路线图（Production Readiness Roadmap）

题目只要「建模 + 一个查询接口 + 部署 + README」，本项目已超额做到六 Lambda 的同步 /
投影 / 归档 / 鉴权 / 运维完整切片。这一节把视角拔高到「**真要长成生产服务还差什么**」，
按「已落地 vs 路线图」如实分档——已做的能在代码/模板里指到具体位置，未做的标清触发条件与改法，
不把规划伪装成成品。

### 已落地（本轮补强）

| 项 | 落地位置 | 说明 |
|----|----------|------|
| **DynamoDB PITR** | `template.yaml` 三张表的 `PointInTimeRecoverySpecification` | 业务表 / 文件元数据表 / 同步状态表均开启时间点恢复（35 天任意秒级）。游标误删、`file_id→S3` 映射丢失都能兜底，按需计费下不增读写成本 |
| **缺陷 A 修复：游标提升原子化** | `src/sync-erp/repository.ts` `addRunPageCounts` / `applyRunCompletion` | page 计数从 read-modify-write 改为 DynamoDB 原子 `ADD`（`UpdateItem` + `ALL_NEW`）；page 状态写用 `ALL_OLD` 拿旧状态保证幂等不重复计数；游标提升用 `cursor_promoted` 条件写抢锁，全局只成功一次。并发投影不再丢自增、不再卡在 `QUEUED` |
| **缺陷 C 修复：同步异步失败有死信去向** | `template.yaml` `SyncErpFunction.EventInvokeConfig` + `SyncErpAsyncDeadLetterQueue` | EventBridge 异步调用彻底失败的事件投递到专用 SQS DLQ，`SyncErpAsyncDlqAlarm` 接入 SNS 告警，平台层失败可观测、可重放 |

> 上述改动均已通过 `npm run build`、`npm test`（含新增的原子计数 / 幂等重投测试）、
> `sam validate` 与本地 `npm run sync:local`（二次运行增量为 0，验证游标正确提升）。

### 路线图（已定位、有改法、当前规模未触发）

按「先该做的」排序，每项给出**为什么现在不做**与**怎么做**：

| 优先级 | 缺口 | 为什么现在不做 | 改造方向 |
|--------|------|----------------|----------|
| P0 | **环境隔离 / 多 stage** | 练习单 stack 够演示；CORS 默认 `localhost` 混在生产配置里是征兆 | 拆 dev/staging/prod 三套 stack，CORS / 日志保留 / 同步频率 / 并发上限按环境用 SAM `Parameters` + `Mappings` 覆盖；`samconfig.toml` 分 profile |
| P0 | **CI/CD 流水线** | 47+ 测试与 `sam validate` 目前手动跑 | GitHub Actions：PR 触发 `npm ci → build → test → sam validate`，main 合并后 `sam deploy` 到 dev；prod 需人工审批 gate |
| P1 | **API 限流 / 并发护栏** | 当前单 key、低流量，仅有 Throttles 告警 | HTTP API stage 级 `RouteSettings`（burst/rate limit）；写入侧 Lambda 加 reserved concurrency，防单 key 滥用打满账户并发、爆按需账单 |
| P1 | **缺陷 B：毒丸 page 运维通道** | DLQ 留存 14 天 + 可见消息告警逼人工介入 | DLQ 配 redrive 重放 + runbook；对「已确认可跳过」的 page 提供显式 skip（标记已处理、允许游标越过），把「不丢数据」与「不无限阻塞」解耦 |
| P2 | **多租户 / 角色鉴权** | 单一共享高熵 key 先把公网收口 | 换 Cognito/JWT/IAM，按租户隔离分区、审计到人、key 轮换；详见瓶颈 #9 |
| P2 | **数据契约 / 版本治理** | 单消费方、字段稳定 | API 路由带 `/v1/`；raw page 归档打 schema version，ERP 字段变更时投影层显式失败而非静默错位 |
| P2 | **真实 ERP 接入** | 题目明确「不需真接入」 | 实现 `HttpErpFetcher`（`fetcher.ts` 尾部骨架）：超时 / 退避重试 / 限速 / 分页健壮性，API key 走 SSM SecureString，composition root 注入即可，其余层不动 |

> 取舍基调不变：地基不需要为这些改造推倒重来——环境隔离是参数化、CI 是加流水线、
> 限流是叠 stage 配置、缺陷 B 是加运维通道、多租户是换 authorizer、版本治理是加标记。
> 全是「在现有结构上增量加」，没有一项要改主链路。

---

## Project layout

```
.
├── package.json           # type:module；scripts: build(tsc --noEmit)/test(vitest run)/seed(tsx)
├── tsconfig.json
├── template.yaml          # SAM：六个 Lambda + HTTP API + DynamoDB 表 + S3 + SQS + EventBridge + SSM
├── samconfig.toml
├── src/
│   ├── shared/dynamo.ts   # 共享 DynamoDBDocumentClient 单例工厂
│   ├── shared/http.ts     # 共享 jsonResponse：统一 JSON HTTP 响应组装
│   ├── shared/logger.ts   # 结构化 JSON 日志
│   ├── shared/metrics.ts  # CloudWatch EMF 业务指标
│   ├── files/             # 共享文件模块：file_id 元数据、S3 原文归档、presigned URL
│   │   ├── app.ts         # GET /files/{file_id}/download-url
│   │   ├── service.ts     # FileService：归档 raw JSON / 生成下载 URL
│   │   ├── repository.ts  # FileMetadata 表读写
│   │   ├── object-store.ts# S3 putObject / getSignedUrl
│   │   ├── ids.ts
│   │   └── types.ts
│   ├── get-invoices/      # 查询 Lambda 四层，依赖单向：app → service → repository/serializers
│   ├── sync-erp/          # 同步 Lambda（EventBridge 定时触发）
│   │   ├── app.ts         # handler，composition root，按 ERP_SOURCE 选 fetcher（默认 Mock）
│   │   ├── fetcher.ts     # ErpFetcher 接口 + MockErpFetcher；HttpErpFetcher 骨架注释
│   │   ├── random-fetcher.ts # RandomErpFetcher：现造随机供应商/发票/tombstone（ERP_SOURCE=random）
│   │   ├── service.ts     # SyncService：读游标→增量拉取→幂等 upsert→tombstone→推进游标
│   │   └── repository.ts  # SyncRepository：游标读写 + upsert/tombstone
│   ├── project-raw/       # SQS 投影 Lambda：raw page -> Finance 查询模型
│   │   ├── app.ts
│   │   ├── queue.ts
│   │   ├── service.ts
│   │   └── types.ts
│   ├── authorizer/        # 鉴权 Lambda：统一校验 HTTP API x-api-key（对比 SSM 参数）
│   │   └── app.ts
│   └── ops/               # 运维 Lambda：只读暴露 /sync-runs、/sync-runs/{id}/raw-files、/app-logs
│       └── app.ts
├── seed/
│   └── seed_data.json     # 查询演示用 seed 数据
├── src/sync-erp/erp_snapshot.json  # mock ERP 快照（active + deleted），MockErpFetcher 与本地 web mock 共用
├── scripts/seed.ts        # 幂等写入脚本（BatchWriteCommand）
├── scripts/sync-local.ts  # 本地 JSON repository 调试同步链路 / 定时模拟
├── doc/data-model.md      # 表设计文档（PK/SK/GSI 取舍）
├── tests/
│   ├── get-invoices.test.ts  # 查询四层单元测试（vitest + aws-sdk-client-mock）
│   ├── sync-erp.test.ts      # 同步链路测试
│   └── authorizer.test.ts    # HTTP API authorizer 测试
└── web/                   # 前端演示（可选，见下）
```

> `web/` 为可选演示工具，仅在时间充裕时本地 `npm run dev` 演示，**不是主交付物**。
> 后端 API 才是核心交付（前端契约不变，`amount` 仍是 string）。
