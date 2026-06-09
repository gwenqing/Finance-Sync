# 目录结构与边界取舍

> 本文件承载「项目长成什么样」与「为什么这么取舍」的业务细节。
> 根 `CLAUDE.md` 只保留稳定的工程基础规范，业务结构随需求迭代，落在这里。
> 数据建模细节见 `doc/data-model.md`，ERP 接口字段见 `doc/compfire_erp_finance_api_mapping.md`。

---

## 完整目录结构

```
.
├── CLAUDE.md                  # 工程基础规范（技术栈、代码习惯、安全/IaC/Git 基线），引用本目录的业务文档
├── README.md                  # 部署步骤 + 架构图 + 表结构 + 关键设计选择
├── template.yaml              # SAM 模板：6 个 Lambda + HTTP API + EventBridge + SQS(+DLQ) + 3 张 DynamoDB 表 + S3(raw 归档 + 前端托管) + CloudFront(OAC) + SSM + SNS 告警
├── samconfig.toml             # sam deploy 默认参数（stack 名、region 等）
├── package.json               # 根级 Node 工程（type=module，scripts: build/test/seed/sync:local）
├── tsconfig.json              # TS 编译配置（ESM）
├── src/
│   ├── shared/
│   │   ├── dynamo.ts          # 共享 DocumentClient 单例工厂
│   │   ├── http.ts            # 共享 jsonResponse：统一 JSON HTTP 响应组装
│   │   ├── logger.ts          # 结构化 JSON 日志
│   │   └── metrics.ts         # CloudWatch EMF 业务指标
│   ├── get-invoices/          # 查询 Lambda：接口 → 服务 → 持久 → 转换
│   │   ├── app.ts             # 接口层(handler)：解析 HTTP API v2 事件 → 编排 → 组装 HTTP 响应
│   │   ├── service.ts         # 服务层：业务规则(校验、空结果语义、过滤 tombstone)、编排
│   │   ├── repository.ts      # 持久层：DynamoDB Query + 分页（client/表名可注入）
│   │   └── serializers.ts     # 转换层：item → 对外 DTO，amount 兜底转 string
│   ├── sync-erp/              # 同步 Lambda（Ingest）：接口 → 服务 → 持久 → 数据源
│   │   ├── app.ts             # 接口层(handler)：EventBridge 触发，composition root
│   │   ├── service.ts         # 服务层：编排「拉取 → 归档 → 投递 SQS → 推进游标」
│   │   ├── repository.ts      # 持久层：游标读写 + 幂等 upsert + tombstone + 运行/页状态
│   │   ├── fetcher.ts         # ErpFetcher 接口 + MockErpFetcher(读 erp_snapshot.json) + HttpErpFetcher 骨架(注释)
│   │   ├── random-fetcher.ts  # RandomErpFetcher：每轮现造随机供应商/发票/tombstone（ERP_SOURCE=random 时用）
│   │   └── erp_snapshot.json  # ERP mock 快照的唯一事实源：被 fetcher.ts import 打进 Lambda bundle，本地 web/local-api.mjs 也读它
│   ├── project-raw/           # 投影 Lambda（ProjectRaw）：SQS 触发，从 S3 原文投影到业务表
│   │   ├── app.ts             # 接口层(handler)：SQS 事件 → 逐条投影 → ReportBatchItemFailures
│   │   ├── service.ts         # 服务层：读 FileMetadata → 取 S3 原文 → 幂等 upsert → 写页状态
│   │   ├── queue.ts           # SqsProjectionQueue：投递投影消息
│   │   └── types.ts           # ProjectionMessage / ProjectionQueue 契约
│   ├── files/                 # 文件模块：file_id ↔ S3 对象 的统一管理 + 下载加签
│   │   ├── app.ts             # 接口层(handler)：GET /files/{file_id}/download-url
│   │   ├── service.ts         # 服务层：归档 raw JSON / 生成预签名下载 URL
│   │   ├── repository.ts      # 持久层：FileMetadata 表读写
│   │   ├── object-store.ts    # S3FileObjectStore：put/get JSON + 预签名 URL
│   │   ├── ids.ts             # raw file_id 与 S3 key 的生成规则
│   │   └── types.ts           # FileMetadata / FileObjectStore / FileMetadataRepository 契约
│   ├── authorizer/            # 鉴权 Lambda：HTTP API 请求型 authorizer，统一校验 x-api-key
│   │   └── app.ts             # 比对请求头 x-api-key 与 SSM 参数（常量时间比较，fail-closed）
│   └── ops/                   # 运维 Lambda：只读暴露同步运行/页状态/raw 文件，供前端运维台查看
│       └── app.ts             # 接口层(handler)：GET /sync-runs、/sync-runs/{id}/raw-files、/app-logs（实时穿透 CloudWatch Logs Insights）
├── seed/
│   └── seed_data.json         # 查询用 seed 数据（供应商 + 发票）
├── scripts/
│   ├── seed.ts                # 把 seed_data.json 批量写入 DynamoDB（tsx 跑，BatchWrite 幂等）
│   ├── sync-local.ts          # 本地调试同步+投影链路，持久层换成本地 JSON，不依赖 AWS
│   └── aws-init.sh            # AWS 环境初始化辅助脚本
├── doc/
│   ├── project-structure.md   # 本文件：目录结构 + 边界取舍
│   ├── data-model.md          # 表设计（PK/SK/GSI + 同步游标 + 精度取舍）
│   ├── compfire_erp_finance_api_mapping.md  # Campfire ERP 接口与字段映射
│   ├── execution-plan.md      # 实现路线与交付物对应
│   └── learning-guide.md      # 技术栈学习指引
├── tests/
│   ├── get-invoices.test.ts   # 查询四层测试（vitest + aws-sdk-client-mock）
│   ├── sync-erp.test.ts       # 同步 fetcher/repository/service 测试
│   ├── authorizer.test.ts     # HTTP API authorizer 测试（放行/拒绝/大小写/fail-closed）
│   └── ops.test.ts            # 运维只读接口测试
├── web/                       # 前端演示子项目（React + Vite + TS，独立于后端）
│   ├── index.html
│   ├── package.json
│   ├── vite.config.ts
│   ├── .env.example           # VITE_API_BASE_URL 示例（真实值不入库）
│   ├── local-api.mjs          # 本地 mock API（读 src/sync-erp/erp_snapshot.json，前端联调用，不依赖 AWS）
│   └── src/
│       ├── main.tsx
│       ├── App.tsx            # 输入 supplier_id → 调接口 → 渲染发票列表
│       └── api.ts             # 封装 GET /invoices 请求
├── task/                      # 原始题目与补充说明（需求来源，非交付物）
│   ├── contractor-trial-campfire.md  # 题面：交付要求与背景
│   └── update-information.md          # 补充说明（语言选型等）
└── demo/                      # 独立的 AWS 原子化学习 demo（S3/DynamoDB/SQS/Lambda/API Gateway/EventBridge/SAM 各一份可运行示例），与主项目解耦，不参与部署链路
```

---

## 运行时拓扑

```
浏览器 / curl
     │  GET /invoices?supplier_id=xxx
     ▼
API Gateway HTTP API ──► get-invoices Lambda ──────────► CampfireFinance (查询投影)
        │                                                     ▲
        │ GET /files/{file_id}/download-url                   │ raw_file_id
        │   （x-api-key ──► authorizer Lambda ──► SSM）        │
        ▼                                                     │
    files Lambda ───────► FileMetadata ───────► S3 原文归档 ◄─┘
        │                                                       ▲
        │ GET /sync-runs、/sync-runs/{id}/raw-files、/app-logs   │
        ▼                                                       │
    ops Lambda（只读 SyncState / FileMetadata + Logs Insights） │
                                                                ▲
EventBridge ──► sync-erp Lambda ──► ErpFetcher ──► S3 + FileMetadata + SyncState
                                   │
                                   ▼
                            SQS Projection Queue ──► project-raw Lambda ──► CampfireFinance
                              │ (+ DLQ)                  └──► SyncState page status
```

六个 Lambda（查询 / 同步 / 投影 / 文件下载 / 鉴权 / 运维）与三张表的职责见 `README.md` 的 Architecture 一节；数据建模见 `doc/data-model.md`。
其中 authorizer 作为 HTTP API 默认鉴权器收口所有业务/运维/文件下载路由，ops 只读暴露同步运行状态，两者都不参与同步写入链路。

---

## 边界与取舍

- **单表 vs 多表**：业务查询表 `CampfireFinance` 内部用单表共置分区，让「查某供应商所有发票」变成一次 Query，无需 join、无需 GSI。文件元数据与同步状态各自独立成表（`FileMetadata` / `SyncState`），按职责物理隔离。详见 `doc/data-model.md`。
- **不真接 Campfire API**：用 `seed/seed_data.json` 与 `src/sync-erp/erp_snapshot.json` 写死数据，聚焦建模与部署链路。真实接入由 `HttpErpFetcher` 吸收差异，对上层无侵入。
- **HTTP API vs REST API**：选 HTTP API，更便宜、更快、配置更简单，本场景不需要 REST API 的高级特性。
- **金额用 String**：JS 无 `Decimal`，Number 解码会丢精度，所以 amount 全程字符串存取与输出，serializers 兜底。详见 `doc/data-model.md` §5。
- **同步抽象 fetcher**：ERP 来源抽象成 `ErpFetcher`，默认 `MockErpFetcher` 读本地 seed；真接入只需实现 `HttpErpFetcher` 并在 composition root 注入，对其余层无侵入。
- **原文归档 + 异步投影**：同步 Lambda 先把 ERP 原文 page 归档到 S3、写 FileMetadata，再投递 SQS；投影 Lambda 从 S3 原文映射出查询模型。S3 raw 是事实源，业务表是查询投影，按 page 重试、失败进 DLQ。详见 `doc/data-model.md` §6。
- **seed 一次性 vs 同步持续**：`scripts/seed.ts` 是一次性灌初始演示数据；`sync-erp` 是定时增量持续追平，两者职责分离、互不替代。
- **统一鉴权**：HTTP API 默认挂 Lambda authorizer，所有业务/运维/文件下载路由都校验 `x-api-key`（key 存 SSM）。生产化建议（IAM / Cognito / JWT、按用户与角色授权）见 README。
- **ops 运维只读**：`/sync-runs`、`/sync-runs/{id}/raw-files` 读两张治理表暴露同步运行/页状态/raw 文件；`/app-logs` 实时穿透 CloudWatch Logs Insights 跨各函数 log group 查结构化应用日志，不做任何二次存储。三者由独立 ops Lambda 暴露供前端运维台排障，与发票查询主链路解耦；权限为两张治理表只读 + 限定 log group 的 `logs:StartQuery`/`GetQueryResults`。
