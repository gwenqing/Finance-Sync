# Campfire Finance Invoice API

一个只读的财务数据查询服务：按 `supplier_id` 查询某供应商的所有发票。配套一条把 Campfire ERP 财务数据**持续增量同步**进库的链路。全部资源由一份 AWS SAM 模板定义，一键部署到 AWS。

> 入职前练习，重点是工程思路与代码习惯，而非功能堆砌。完整设计与取舍见 [`doc/design.md`](doc/design.md)。

## 30 秒先试一下

无需部署，直接打开已部署的演示前端，输入供应商 ID `SUP001`：

```
前端: https://d12yyb8xlbbkz6.cloudfront.net
```

或直接打 API（所有路由都需带 `x-api-key` 头，演示 key 为 `1234`）：

```bash
curl -H "x-api-key: 1234" \
  "https://s1jexjtswb.execute-api.us-east-1.amazonaws.com/invoices?supplier_id=SUP001"
```

> 地址与 key 仅供演示。重新部署后地址以 `Outputs` 为准；生产应换成高熵 key + 用户级鉴权。

## 这是什么 / 解决什么问题

公司管理后台要对接 [Campfire ERP](https://docs.campfire.ai/api-reference) 的财务数据。本项目取其中一个最小但完整的切片落地，做两件事：

1. **对外提供一个查询接口** —— `GET /invoices?supplier_id=xxx`，返回该供应商的所有发票（JSON）。这是题目要求的核心交付。
2. **回答「数据怎么进表」** —— 手动 seed 只能演示；真实场景里 ERP 持续产生数据、查询服务需要保持同步。所以补了一条 **EventBridge 定时触发 → 增量拉取 ERP → 原文归档 S3 → SQS 异步投影到查询表** 的链路，它是体现系统设计取舍（增量游标、幂等、容错、可观测性）的地方。

围绕这两件事，要解决的工程问题：

| 维度 | 问题 | 取法 |
|------|------|------|
| **建模** | 怎么让「查某供应商所有发票」最快 | DynamoDB 供应商与发票共置同一分区，退化成一次主键 `Query`（无 join、无 GSI） |
| **精度** | 财务金额不能丢精度 | JS 无 Decimal，金额端到端用 String 存取与输出，不经过 IEEE-754 浮点 |
| **正确性** | 同步链路在故障下不能出错 | 超时 / 重试 / 乱序 / 整轮失败下不丢数据、不留脏数据、删票不复活（见下「可靠性」） |
| **可运维** | 出问题要能查 | 一键部署；结构化日志 + 业务指标 + tracing + 告警都进代码与 IaC |

## 架构速览

```
浏览器 / curl ──► HTTP API ──► get-invoices Lambda ──► CampfireFinance (查询投影)
                     │                                      ▲ raw_file_id
                     └► files Lambda ──► FileMetadata ──► S3 原文归档 ◄┘
                                                              ▲
EventBridge ──► sync-erp Lambda ──► ErpFetcher ──► S3 + FileMetadata + SyncState
                                  └► SQS ──► project-raw Lambda ──► CampfireFinance
```

- **HTTP API**（非 REST，更便宜更快），六个 Lambda（查询 / 同步 / 投影 / 文件下载 / 鉴权 / 运维），三张 DynamoDB 表（业务查询 / 文件元数据 / 同步状态），均 `PAY_PER_REQUEST`。
- ERP 数据来源抽象成 `ErpFetcher` 接口，默认 `MockErpFetcher` 读本地快照；真实接入只需实现 `HttpErpFetcher`，对其余层无侵入。
- 原文先归档 S3（事实源），再异步投影到查询表（投影模型）；按 page 重试，失败进 DLQ。
- 前端 `web/`（React + Vite）托管在私有 S3 + CloudFront(OAC)，HTTPS 由 CloudFront 承担。

## 表结构

三张 DynamoDB 表分离职责，均为 `PAY_PER_REQUEST`（按需计费，契合 Free Tier）。

**`CampfireFinance`（业务查询表）** —— 复合主键 `PK` + `SK`。**供应商元数据与它的发票共置在同一分区**（共享 `PK`），把核心查询变成一次主键 `Query`：

| 实体 | PK | SK | 关键属性 |
|------|----|----|---------|
| 供应商 | `SUPPLIER#<supplier_id>` | `METADATA` | name, email, phone, tax_id |
| 发票 | `SUPPLIER#<supplier_id>` | `INVOICE#<issue_date>#<invoice_id>` | amount(String), currency, issue_date, status, is_deleted, raw_file_id |

核心查询：`PK = "SUPPLIER#<id>" AND begins_with(SK, "INVOICE#")`——走主键，不触发 Scan、不需要 GSI。SK 里嵌入零填充的 `issue_date`，发票天然按日期有序，也为未来「按日期范围查询」预留零改造空间。

**`FileMetadata`（文件元数据表）** —— 主键 `file_id`，映射到 S3 `bucket`/`key`/`sha256`/`size_bytes`/`sync_run_id`。业务表只存 `raw_file_id`，不暴露物理存储路径。

**`SyncState`（同步状态表）** —— 主键 `sync_key`，三类记录：增量游标 `CURSOR#<entity>`、定时任务运行记录 `RUN#<sync_run_id>`、page 投影状态 `RUN#<id>#PAGE#<entity>#<page_no>`。

> 完整属性清单、GSI 取舍与热分区分析见 [`doc/data-model.md`](doc/data-model.md)。

## 关键设计选择

| 选择 | 理由 |
|------|------|
| **供应商与发票共置分区，不加 GSI** | 唯一访问模式是「按 supplier_id 查所有发票」，共置后退化成一次主键 `Query`，无 join、无写放大。这是 DynamoDB「访问模式驱动建模」的标准做法；不加 GSI 是有意决策——出现第二种访问模式前加它只是过度设计。 |
| **金额用 String 存储与输出** | JS 只有 IEEE-754 双精度 `number`，没有 Decimal。`DynamoDBDocumentClient` 默认把 Number 解码成 `number` 会丢精度（经典 `0.1+0.2`）。金额端到端走 String，从入库到出库不经过浮点，精度优先。代价是消费方要数值运算需自行解析。 |
| **原文先归档 S3，再异步投影** | S3 raw page 是 ERP 摄入的事实源，`CampfireFinance` 是查询投影。映射失败只影响单个 page，可由 SQS 重试 / DLQ 接管、从 S3 重放，不必整轮重拉 ERP。 |
| **游标只在全部 page 投影成功后才提升** | 若入队即推进游标，某 page 进 DLQ 后游标已越过、下轮又不回源，数据就永久漏了。所以入队后只记候选游标，待该 run 全部 page `PROJECTED` 才提升为真正的 `CURSOR#`；任一 page 失败则游标原地不动，下轮安全重拉。 |
| **投影用 `last_modified_at` 版本守卫的条件写** | active 与 deleted 投影走同一条无序 standard SQS，晚到的旧「活跃 upsert」可能覆盖新「tombstone」把删票复活。条件写只允许 `last_modified_at` 更新的记录覆盖，让投影与 SQS 顺序无关、可任意重放、删票不复活。 |
| **可观测性进代码与 IaC，不只写在文档** | 日志、指标、tracing、日志保留、告警都在 `src/shared/*` 与 `template.yaml` 落地。排障不靠临时加 `console.log`，每次请求和同步都有可检索上下文与业务计数。 |

## 技术栈与用到的 AWS 服务

**语言 / 工具链**：Node.js 20 + TypeScript（ESM），esbuild 打包，vitest + aws-sdk-client-mock 测试，AWS SDK v3。前端 React 18 + Vite。

**AWS 服务（全部由 `template.yaml` 一份 SAM 模板声明）**：

| 服务 | 角色 | 用法 |
|------|------|------|
| API Gateway **HTTP API** | 入口网关 | `GET /invoices` 等路由，配 CORS，挂 Lambda authorizer |
| AWS **Lambda** | 计算 | 六个函数（查询 / 同步 / 投影 / 文件下载 / 鉴权 / 运维），`nodejs20.x` + arm64 |
| Amazon **DynamoDB** | 数据库 | 三张表（业务查询 / 文件元数据 / 同步状态），`PAY_PER_REQUEST` |
| Amazon **SQS** | 消息队列 | raw page 投影队列 + DLQ，解耦 Ingest 与 Projection，按 page 重试 |
| Amazon **S3** | 对象存储 | ERP 原文归档桶（私有加密）+ 前端静态托管桶（私有） |
| Amazon **CloudFront** | CDN | 前端 HTTPS 访问，OAC 回源私有 S3，SPA 路由兜底 |
| Amazon **EventBridge** | 定时调度 | 定时触发同步 Lambda（频率由 `SyncSchedule` 参数控制） |
| AWS **SSM Parameter Store** | 配置 / 密钥 | 存 API access key，authorizer 运行时读取，不进环境变量明文 |
| Amazon **SNS** | 告警通知 | CloudWatch 告警接入 topic，可订阅邮件 |
| Amazon **CloudWatch** + **X-Ray** | 可观测性 | 结构化日志、EMF 业务指标、基础告警、Lambda tracing |
| AWS **SAM** | IaC | 单份 `template.yaml` 定义并一键部署上述全部资源 |

## API

```
GET /invoices?supplier_id=SUP001      # 需带 x-api-key 头
```

返回该供应商的所有发票。查不到返回 `200 + 空列表`（空结果是正常业务态，非 404）。所有 HTTP API 路由都经 Lambda authorizer 校验 `x-api-key`。响应里 `amount` 是**字符串**（精度优先，JS 无 Decimal）。完整请求/响应契约（含分页 `limit` / `cursor`）见 [`doc/design.md`](doc/design.md)。

## 部署

前提：装好 [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) 和 Node.js 20，并配置 AWS 凭证（`aws configure`）。`samconfig.toml` 已预置 stack 名与 region，首次无需 `--guided`。

```bash
# 标准 SAM 部署（题目要求的一键路径）
npm install
sam build
sam deploy --parameter-overrides ApiAccessKey="$(openssl rand -hex 32)"
```

> `ApiAccessKey` 必须传：模板会把它写进 SSM 供 authorizer 校验 `x-api-key`，留空会导致 SSM 写入失败。部署后从 `Outputs` 的 `ApiBaseUrl` 取 API 地址（或 `sam list stack-outputs --stack-name campfire-finance`），拼上 `/invoices?supplier_id=SUP001` 即可访问。

也可用封装脚本一键完成「部署 + 灌 seed + 构建上传前端 + 触发一次同步」：

```bash
npm run aws:init -- --deploy-web --api-key "<高熵随机 key>" --seed --sync-once
```

> `--api-key` 务必固定传入。不传则每次现生成新 key 写进 SSM，旧 key 失效、前端要重填。想长期固定可 `export API_ACCESS_KEY="<key>"`，脚本会自动读环境变量。

### 关于 API key

所有 HTTP API 路由都经 Lambda authorizer 校验 `x-api-key`（key 存 SSM，不入库）。**当前演示**前端与后端默认值都固定为 `1234`，开箱即用、无需在「设置」页手动填写。这是**仅供演示的有意简化**——生产应换成高熵 key（`openssl rand -hex 32`）+ 用户级鉴权（Cognito/JWT/IAM），不要把共享 key 编进前端静态包。

### 前端发布

前端 `web/` 是纯静态 Vite 站点，构建产物托管在私有 S3、由 CloudFront(OAC) 提供 HTTPS。发布 = 构建 `web/dist` → 上传 S3 → 失效 CloudFront 缓存。

**方式一：封装脚本（推荐，只发前端不动后端）**

```bash
npm run aws:init -- --deploy-web --skip-deploy
```

**方式二：手动命令**（桶名 / 分发 ID 从 `sam list stack-outputs` 取，下为当前已部署资源）

```bash
cd web
npm run build                                                          # 产出 web/dist
aws s3 sync dist "s3://campfire-finance-webbucket-6uac9tydm5q7" --delete
aws cloudfront create-invalidation --distribution-id E4CP61PEMW3KO --paths "/*"
```

发布后等一两分钟缓存失效生效，打开 `WebUrl`（当前 `https://d12yyb8xlbbkz6.cloudfront.net`）即可。重新部署后地址若变化，以 `Outputs` 为准。

## 常用命令

| 场景 | 命令 |
|------|------|
| 全量部署（后端 + 前端） | `npm run aws:init -- --deploy-web --api-key "<KEY>"` |
| 只部署后端 | `npm run aws:init -- --api-key "<KEY>"` |
| 只发前端（改完 UI 秒发） | `npm run aws:init -- --deploy-web --skip-deploy` |
| 类型检查 | `npm run build` |
| 单元测试 | `npm test` |
| 本地调试同步链路（不连 AWS） | `npm run sync:local` |
| 灌 seed 数据 | `npm run seed -- --table <stack-name>-CampfireFinance` |
| 查部署输出 | `sam list stack-outputs --stack-name <stack-name>` |
| 清理整套资源 | `sam delete` |

`npm run` 传参必须有 `--` 分隔。更多开关（`--cors-origin` / `--sync-schedule` / `--log-retention-days` / `--erp-source` / `--alarm-email`）见 [`doc/design.md`](doc/design.md) 的 Deploy 一节。

## 可靠性与生产就绪度

题目只要「建模 + 查询接口 + 部署 + README」，这里做到了六 Lambda 的同步 / 投影 / 归档 / 鉴权 / 运维完整切片，并把可靠性的关键不变量落到了代码与 IaC，而非只写在文档里。

**已落地的正确性保障：**

- **三条幂等不变量**：投影按主键 `PutItem` + `last_modified_at` 版本守卫（重投 / SQS 乱序 / DLQ 重放结果一致，删票不复活）；游标前向单调（条件写拒回退）；游标只在全部 page 投影成功后提升。
- **DynamoDB PITR**：三张表均开启时间点恢复，游标误删 / 文件映射丢失可兜底。
- **游标提升原子化**：page 计数用 DynamoDB 原子 `ADD`、提升用条件写抢锁，并发投影不丢自增、不卡死在 `QUEUED`（修复 design.md 自列的缺陷 A）。
- **同步异步失败有死信去向**：EventBridge 异步调用彻底失败进专用 SQS DLQ + 告警（修复缺陷 C）。

**演进路线图（已定位、有改法、当前规模未触发）：**

| 优先级 | 缺口 | 改造方向 |
|--------|------|----------|
| P0 | 环境隔离 / 多 stage | 拆 dev/staging/prod，按环境参数化 CORS / 日志 / 频率 / 并发 |
| P0 | CI/CD | GitHub Actions：PR 跑 build+test+validate，main 合并自动部署 dev |
| P1 | API 限流 / 并发护栏 | HTTP API stage 限流 + 写入侧 Lambda reserved concurrency |
| P1 | 缺陷 B：毒丸 page 运维通道 | DLQ redrive + 显式 skip，解耦「不丢数据」与「不无限阻塞」 |
| P2 | 多租户 / 角色鉴权 | 单 key → Cognito/JWT/IAM，按租户隔离 + 审计到人 + key 轮换 |
| P2 | 数据契约 / 版本治理 | API 带 `/v1/`，raw page 打 schema version |
| P2 | 真实 ERP 接入 | 实现 `HttpErpFetcher`：超时 / 退避 / 限速 / 分页健壮性 |

> 完整的容量基线、不变量代码位置、缺陷分析与路线图见 [`doc/design.md`](doc/design.md) 的「Reliability engineering」与「生产就绪度路线图」两节。

## 文档

| 文档 | 内容 |
|------|------|
| [`doc/design.md`](doc/design.md) | 完整设计：架构、ERP 同步链路、API 契约、可观测性、关键取舍、生产化建议 |
| [`doc/data-model.md`](doc/data-model.md) | DynamoDB 表设计（PK/SK/GSI、同步游标、精度取舍） |
| [`doc/project-structure.md`](doc/project-structure.md) | 完整目录结构、运行时拓扑、边界取舍 |
| [`doc/compfire_erp_finance_api_mapping.md`](doc/compfire_erp_finance_api_mapping.md) | Campfire ERP 接口与字段映射 |
| [`doc/execution-plan.md`](doc/execution-plan.md) | 实现路线与交付物对应 |
