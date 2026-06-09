# 执行计划（Execution Plan）

> Campfire ERP 财务数据查询服务 —— 入职前练习的实现路线图。
> 配套规范见根目录 `CLAUDE.md`，本文件聚焦「按什么顺序做、每步做什么、怎么算完成」。

---

## 1. 目标拆解

题目四项交付 + 一项自选前端 + 一条数据同步链路：

| 交付项 | 题目要求 | 对应产物 |
|--------|----------|----------|
| 数据建模 | DynamoDB 覆盖 suppliers / invoices，支持「按 supplier_id 查所有发票」 | `doc/data-model.md` + `template.yaml` 中的三张表定义 |
| Lambda 查询函数 | Node.js + TS，接收 `supplier_id`，查表返回 JSON | `src/get-invoices/app.ts` |
| API Gateway + 部署 | HTTP API `GET /invoices?supplier_id=xxx`，SAM 一键部署 | `template.yaml` + `samconfig.toml` |
| README | 部署步骤、表结构、关键设计选择 | `README.md` |
| ERP 同步链路 | 定时拉 ERP、归档 raw page、投递投影队列 | `src/sync-erp/` + EventBridge + SQS |
| 投影链路 | 从 raw page 生成业务查询模型 | `src/project-raw/` + SQS 触发 |
| 原文归档链路 | ERP 原始 page 归档到 S3，业务表只保存 file_id | `src/files/` + S3 bucket + `FileMetadata` 表 |
| 前端（自选加分） | 演示查询接口的页面 | `web/`（React + Vite + TS） |

核心约束：Node.js 20 + TypeScript、Lambda（`nodejs20.x` + arm64）、DynamoDB（Free Tier）、
HTTP API、AWS SAM（`BuildMethod: esbuild` 编译打包 TS）。

---

## 2. 代码结构 review

整体结构清晰、职责分离，符合 SAM 项目惯例。要点：

- **后端函数**：`src/get-invoices/` 放查询函数（四层），`src/sync-erp/` 放 Ingest 函数；
  `src/project-raw/` 放 SQS 投影函数；
  `src/files/` 放文件共享模块与下载 URL 函数；
  `src/authorizer/` 放 HTTP API 请求型 authorizer（校验 `/files` 路由的 `x-api-key`）；
  `src/ops/` 放运维只读函数（暴露同步运行/页状态/raw 文件，供前端运维台查看）；
  共享的 `DynamoDBDocumentClient` 单例提到 `src/shared/dynamo.ts`，避免重复创建连接。
- **共享治理模块**：`src/shared/logger.ts` 统一结构化日志，`src/shared/metrics.ts` 统一
  CloudWatch EMF 业务指标，避免观测逻辑散落在业务代码里。
- **IaC 单一来源**：`template.yaml` 是唯一资源声明处，表名经环境变量 `TABLE_NAME` 注入 Lambda，不硬编码。
- **seed 与运行解耦**：`seed/seed_data.json` 存查询演示数据；`src/sync-erp/erp_snapshot.json` 是 mock ERP
  快照的唯一事实源（被 fetcher.ts import）；`scripts/seed.ts` 负责写入；部署后跑一次，不进运行时路径。
- **测试隔离**：`tests/` 用 aws-sdk-client-mock 拦截 AWS SDK v3 调用，不依赖真实 AWS，CI 友好。
- **前端独立**：`web/` 是自包含子项目，通过环境变量拿 API 地址，与后端零代码耦合，可单独构建。
- **路径统一**：数据模型文档落在 `doc/`（复用题目已有目录），不另建 `docs/`。

潜在风险点（实现时重点关注）：

1. **金额精度**：JS 无 `Decimal`，`DynamoDBDocumentClient` 把 Number 解码成 JS `number` 会丢精度 ——
   金额端到端用 **String 存储 + String 输出**，不经过浮点。
2. **CORS**：前端走浏览器，HTTP API 必须配 `CorsConfiguration`，否则被拦。
3. **空结果语义**：查不到返回 `200 + []`，不是 404。
4. **最小权限**：查询 Lambda 只读业务表；Ingest Lambda 只写 raw/metadata/state/queue；
   ProjectRaw Lambda 消费 SQS、读 S3 raw、写业务投影和 page 状态；都不用 `dynamodb:*`。
5. **同步幂等与游标推进**：upsert 必须幂等、只在全部成功后才推进游标，避免漏数据。
6. **可观测性**：请求、同步、错误、耗时、同步数量必须有结构化日志和指标，SAM 侧要有
   tracing、日志保留与基础告警。

---

## 3. 任务依赖图

```
#1 数据建模 ──┬──> #2 SAM template ──┬──> #8 前端演示 ──> #6 README
              ├──> #3 查询 Lambda ───┤                      ↑
              │         └──> #5 单元测试                    │
              ├──> #4 seed 数据                             │
              ├──> #9 Ingest Lambda ──> #11 ProjectRaw ────┤
              └──> #10 文件模块 ──────> #9/#8               │
                                                            │
#2,#3,#4,#5,#8,#9 ───────────> #7 本地验证 & 部署 ─────────┘
```

关键路径：**#1 → #2/#3 → #8 → #6**，以及 **#1 → #2/#3/#4/#5/#9 → #7**。
#1（建模）是一切的前置，必须先定稿。

---

## 4. 分步执行

### 步骤 1 ·设计数据模型（任务 #1）
- 产出 `doc/data-model.md`：表名、PK/SK 设计、属性清单、访问模式、为什么不需要 GSI、未来扩展时的 GSI 方案。
- 表设计：
  - `CampfireFinance` 业务表：
  - 供应商：`PK=SUPPLIER#<id>`，`SK=METADATA`
  - 发票：`PK=SUPPLIER#<id>`，`SK=INVOICE#<issue_date>#<invoice_id>`
  - `SyncState` 同步状态表：
  - 同步游标：`sync_key=CURSOR#<entity>`，含 `last_successful_sync_at`
  - 同步运行：`sync_key=RUN#<run_id>`，含 RUNNING/SUCCESS/FAILED 与计数
  - `FileMetadata` 文件元数据表：
  - 文件元数据：`file_id=<file_id>`，含 S3 bucket/key/hash/size
- 核心查询：`Query(PK=SUPPLIER#<id> AND begins_with(SK,"INVOICE#"))`，一次取全。
- **完成标准**：文档能让 reviewer 看懂「为什么这样建模、查询如何落地、取舍是什么」。

### 步骤 2 ·SAM 模板（任务 #2，依赖 #1）
- `template.yaml` 声明：三张 DynamoDB 表（均 `PAY_PER_REQUEST`）、查询 Lambda（`nodejs20.x`+arm64、
  `BuildMethod: esbuild`、`TABLE_NAME` 环境变量、`DynamoDBReadPolicy` 最小权限）、
  同步 Lambda（同运行时、`DynamoDBCrudPolicy`、EventBridge 定时触发，频率由参数 `SyncSchedule` 控制）、
  SQS 投影队列 + DLQ、ProjectRaw Lambda（SQS 触发，读 raw S3，写业务表和 page 状态）、
  HTTP API（`GET /invoices`、`GET /files/{file_id}/download-url` 路由 + `CorsConfiguration`）、
  S3 原文归档 bucket（加密、禁止公开、生命周期）。
- `Outputs` 导出 API URL、表名、`SyncFunctionName`。
- **完成标准**：`sam validate` 通过；资源、权限、路由、CORS、定时、输出齐全。

### 步骤 3 ·查询 Lambda（任务 #3，依赖 #1）
- `src/get-invoices/`（四层）：`app.ts` 解析 `APIGatewayProxyEventV2` → `service.ts` 校验 `supplier_id`
  → `repository.ts` 用 `QueryCommand` 查表 → `serializers.ts` 转 DTO（amount 保持 string）→ 返回 JSON。
- 错误处理：缺参 / 非法参数 400（`ValidationError`）、空结果 200+`[]`、tombstone 过滤、
  异常 500（不泄露内部细节）。
- 可观测性：handler 输出结构化日志与 EMF 指标，记录 request_id、supplier_id、状态码、
  发票数量、耗时和错误类型。
- **完成标准**：函数可读、分层清晰、覆盖三条路径。

### 步骤 4 ·seed 数据（任务 #4，依赖 #1）
- `seed/seed_data.json`：2~3 个供应商，每个挂几条不同币种/日期/状态的发票。
- `src/sync-erp/erp_snapshot.json`：mock ERP 快照（唯一事实源），含 active 与 deleted 记录，供 `MockErpFetcher` 读取。
- `scripts/seed.ts`：读 JSON 用 `BatchWriteCommand` 批量写入表，表名可由 `--table` 参数或环境变量传入。
- **完成标准**：`npm run seed -- --table <表名>` 跑一次后表里有可查数据。

### 步骤 5 ·单元测试（任务 #5，依赖 #3、#9）
- `tests/get-invoices.test.ts`、`tests/sync-erp.test.ts`（vitest + aws-sdk-client-mock）：
  查询四层（serializer / service / repository / handler）+ 同步骨架（增量拉取、幂等 upsert、tombstone、游标推进）。
- **完成标准**：`npm test` 全绿（49 个测试）。

### 步骤 6 ·前端演示（任务 #8，依赖 #2、#3）
- `web/`：Vite + React + TS。`App.tsx` 输入框 + 查询按钮 + 发票表格；`api.ts` 封装 `fetch`。
- 处理加载中 / 成功 / 失败·空 三态；API 地址读 `VITE_API_BASE_URL`。发票行显示 `raw_file_id`，
  点击后调用 `/files/{file_id}/download-url` 获取加签地址追溯原文。
- **完成标准**：`npm run dev` 能输入 supplier_id 并渲染真实接口返回的发票。

### 步骤 7 ·README（任务 #6，依赖 #1、#2、#3、#8、#9）
- 覆盖：部署命令（`npm install && sam build && sam deploy`）、表结构说明、关键设计选择及理由、
  ERP 同步链路说明、可观测性与排障路径、可访问的 API URL、前端运行方式 + 截图。
- **完成标准**：照着 README 能从零部署并验证。

### 步骤 8 ·验证与部署（任务 #7，依赖 #2~#5、#8、#9）
- `npm install` → `npm run build`（类型检查）→ `npm test` → `sam build` → `sam deploy`
  → `npm run seed -- --table <表名>` → `curl` 验证查询 → 手动 invoke 同步函数验证 → 前端联调。
- 把真实 API URL 回填进 README。
- **完成标准**：线上 endpoint 可访问、返回正确；同步函数可触发；前端能连通；测试全绿；临时文件清理干净。

### 步骤 9 ·Ingest 同步 Lambda（任务 #9，依赖 #1、#10）
- `src/sync-erp/`：`fetcher.ts` 定义 `ErpFetcher` 接口 + `MockErpFetcher`（读 `erp_snapshot.json`），
  真实 `HttpErpFetcher` 留骨架注释；`service.ts`（`SyncService`）读游标 → 用 `last_modified_at__gte`
  增量翻页拉取 → 每页原文归档到 file 模块/S3 → 投递 SQS projection message →
  raw page 全部归档并入队后推进游标；
  `repository.ts`（`SyncRepository`）负责游标读写 + sync run/page 状态；
  `app.ts` 是 composition root，默认注入 `MockErpFetcher`。
- 每次运行写 `SyncState` 表的 `RUN#<run_id>`：开始为 RUNNING，入队完成为 QUEUED，失败为 FAILED。
- 可观测性：同步完成/失败都输出结构化日志与 EMF 指标，记录 cursor、upsert/delete 计数、
  耗时和错误类型；异常继续抛出，让 Lambda 平台错误指标与重试机制生效。
- **完成标准**：手动 invoke 后 S3 出现 raw page，FileMetadata 写入，SQS 收到 projection message，
  SyncState run 进入 QUEUED，游标推进。

### 步骤 11 ·ProjectRaw 投影 Lambda（任务 #11，依赖 #9、#10）
- `src/project-raw/`：SQS handler 读取 `{ sync_run_id, entity, page_no, raw_file_id }`，
  通过 FileMetadata 找 S3 原文，按 entity 映射并幂等写入 `CampfireFinance`。
- 投影成功写 SyncState page `PROJECTED`；失败写 `FAILED` 并返回 batch item failure，让 SQS 重试，
  超过次数进入 DLQ。
- **完成标准**：本地同步能走内存队列完成投影；云端 SQS 失败有 DLQ，单页失败不影响其他 page。

### 步骤 10 ·文件共享模块（任务 #10，依赖 #1、#9）
- `src/files/`：`FileService` 统一管理 raw JSON 归档与下载 URL；`S3FileObjectStore` 只负责 S3
  `PutObject` / presigned URL；`DynamoFileMetadataRepository` 只负责 `FileMetadata` 表。
- 同步服务只接收 `file_id`，业务摘要 item 只写 `raw_file_id`，不泄露 bucket/key。
- 本地调试由 `scripts/sync-local.ts` 写 `.local/raw/...` 和 `.local/sync-state.json`。
- **完成标准**：本地同步能生成 raw page 文件、FILE 元数据、SYNC_RUN 状态；前端可通过 file_id 获取下载 URL。

---

## 5. 验收清单（Definition of Done）

- [ ] `doc/data-model.md` 写清 PK/SK/GSI 取舍 + 同步游标
- [ ] `template.yaml` 通过 `sam validate`，含查询 Lambda + 同步 Lambda + HTTP API + DynamoDB + EventBridge + CORS + Outputs
- [ ] 查询 Lambda 覆盖正常 / 缺参 / 非法参数 / 空结果 / tombstone 过滤，amount 以 String 正确输出
- [ ] Ingest Lambda 覆盖增量拉取 / raw 归档 / SQS 投递 / cursor 推进
- [ ] ProjectRaw Lambda 覆盖幂等 upsert / tombstone / page PROJECTED 或 FAILED
- [ ] 同步运行状态落表（RUNNING/QUEUED/FAILED），page 状态可追踪，前端可通过 `raw_file_id` 追溯原文
- [ ] 文件模块封装 S3 path，业务层只使用 `file_id`
- [ ] 结构化日志、EMF 指标、Lambda tracing、日志保留、基础告警已落地
- [ ] `npm run build`（tsc --noEmit）无类型错误，`npm test` 全绿（47 个测试）
- [ ] seed 数据可写入、可查询；`erp_snapshot.json` 可被 MockErpFetcher 读取
- [ ] 前端三态完整，能连真实接口
- [ ] README 部署步骤可复现，API URL 真实可访问
- [ ] IAM 最小权限（查询只读 / 同步读写），无凭证入库
- [ ] 临时文件清理

---

## 6. 风险与取舍备忘

| 项 | 决策 | 理由 |
|----|------|------|
| 业务表内部建模 | 供应商与发票共置分区 | 「查某供应商所有发票」变成一次 Query，无 join、无 GSI |
| 业务 / 文件 / 同步状态 | 三张物理表 | 权限、生命周期、访问模式不同，不能把所有治理数据塞进 FinanceTable |
| HTTP API vs REST API | HTTP API | 更便宜、更快、配置更简单 |
| 金额存储 | String 存储 + String 输出 | JS 无 Decimal，避免 IEEE-754 浮点误差，精度优先 |
| 不真接 Campfire API | 抽象 `ErpFetcher` + `MockErpFetcher` 读 seed | 符合题目「不需真接入」，真实 `HttpErpFetcher` 可无侵入替换 |
| 同步游标推进时机 | raw page 归档并入队后推进 | 投影失败从 S3 raw + SQS/DLQ 重放，不再重复打 ERP |
| 同步幂等 | ProjectRaw 按主键 `PutItem` 覆盖 | 支持 SQS at-least-once 投递，重复投影结果一致 |
| 删除处理 | tombstone 软删除 | 保留审计痕迹，下游不会突然丢数据 |
| 可观测性 | JSON 日志 + EMF 指标 + tracing + 告警 | 出问题能按 request_id、业务指标和平台指标定位 |
| 无鉴权 | 练习内简化 | README 标注生产应加 API Key / IAM / Cognito，API key 进 SSM |
| 前端定位 | 演示工具非产品 | 本地 `npm run dev` + 截图，保持零费用基调 |
