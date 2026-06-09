# Campfire ERP 财务数据查询服务

对接 Campfire ERP 财务数据的一个最小切片：用 DynamoDB 建模供应商与发票，通过查询 Lambda + API Gateway HTTP API 暴露「按 supplier_id 查询该供应商所有发票」的接口；并用 EventBridge 定时触发的同步链路做 ERP 财务数据的增量同步。全部资源由 AWS SAM 定义并一键部署。

> 这是一份入职前练习，评判标准是**工程思路和代码习惯**，不追求功能堆砌。代码要清晰、可读、可部署。

---

## 文档结构（本文件 = 工程基础规范）

本文件只承载**跨业务、稳定**的工程基础规范：技术栈、代码习惯、分层原则、安全/IaC/Git 基线、验证要求。**业务细节（数据建模、ERP 同步流程、目录结构、边界取舍）随需求迭代，下沉到 `doc/` 子目录**，由下方引用串起来。在本文件里新增内容前先自问：这是「项目地基」还是「某块业务」？业务的归 `doc/`。

业务规范（详见子目录）：

- @doc/design.md — 完整系统设计：架构、ERP 同步链路、可靠性与容错（限速/重试/幂等）、瓶颈与演进、API 契约、可观测性、关键取舍
- @doc/project-structure.md — 完整目录结构、运行时拓扑、边界与取舍
- @doc/data-model.md — DynamoDB 表设计（PK/SK/GSI、同步游标、amount 精度取舍、同步写入路径）
- @doc/compfire_erp_finance_api_mapping.md — Campfire ERP 接口与字段映射
- @doc/execution-plan.md — 实现路线与交付物对应

> 另有两个顶层目录不属于主交付物：`task/` 存原始题目与补充说明（`contractor-trial-campfire.md` / `update-information.md`），是需求来源；`demo/` 是一组独立的 AWS 原子化学习 demo（S3 / DynamoDB / SQS / Lambda / API Gateway / EventBridge / SAM 各一份可运行示例），与主项目代码解耦，仅供熟悉构件用，不参与部署链路。

---

## 技术栈

| 维度 | 选型 | 版本/说明 |
|------|------|-----------|
| 语言 | Node.js + TypeScript | Node.js 20.x + TypeScript 5，ESM |
| 计算 | AWS Lambda | arm64，按职责拆分多个函数（HTTP 查询 / EventBridge 同步 / SQS 投影 / 文件下载 / 运维查询 / 下载鉴权） |
| 数据库 | Amazon DynamoDB | 按职责分表，`PAY_PER_REQUEST`，Free Tier 内 |
| API 网关 | API Gateway **HTTP API**（非 REST API） | `GET /invoices?supplier_id=xxx` |
| IaC | AWS SAM | `template.yaml` 定义全部资源 |
| SDK | AWS SDK v3 | `@aws-sdk/client-dynamodb` + `@aws-sdk/lib-dynamodb`（DocumentClient）；S3/SQS 各自的 client |
| 打包 | esbuild | SAM `BuildMethod: esbuild`，TS 源码（ESM）→ 单文件 CJS bundle（`Format: cjs`），无需手动打包 |
| 测试 | vitest + aws-sdk-client-mock | aws-sdk-client-mock 用于 mock AWS SDK 调用 |
| 前端 | React + Vite + TypeScript | 独立 `web/` 子项目，演示查询接口 |
| 前端请求 | fetch（原生） | 调 `GET /invoices?supplier_id=xxx`，不引重依赖 |

> 资源全景、目录结构与运行时拓扑见 @doc/project-structure.md。

---

## 代码规范

### TypeScript / Node.js
- 遵循 ESLint / TS 社区惯例；统一 ESM（`import`/`export`，`package.json` 设 `type: module`）。
- 显式类型注解：handler、各层接口、DTO 都给类型（如 `export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {...}`）；避免 `any`，优先 `unknown` + 收窄。
- handler 保持瘦：解析入参、调用 service、组装响应分层清晰，避免一坨。
- 所有响应统一 `Content-Type: application/json`，body 用 `JSON.stringify`，经共享 `src/shared/http.ts` 的 `jsonResponse` 组装，不在各 handler 手拼 header。
- 用 `@aws-sdk/lib-dynamodb` 的 DocumentClient 直接读写 JS 对象，避免手写 AttributeValue。

#### 领域常量集中（单一事实源，不散落硬编码）
- **DynamoDB Key schema、`entity_type`、状态机取值、entity 名等「跨模块共享且决定数据正确性」的常量，统一收口到 `src/shared/keys.ts`，不在各文件各写各的字符串字面量。** 这类字面量散落最危险：它们都是合法字符串、编译器不报错，改格式时漏改一处只会在运行时静默查不到数据（典型：查询侧 `begins_with(SK, "INVOICE#")` 与写入侧 SK 构造对不上）。
  - Key 构造用函数：`FinanceKeys.supplierPk(id)` / `invoiceSk(date, id)` / `invoiceSkPrefix`（查询前缀与写入 SK 必须同源）、`SyncKeys.cursor(entity)` / `run(id)` / `runPage(...)`。
  - 枚举值用 `as const` 对象 + 推导类型：`EntityType`、`SyncRunStatus`、`SyncPageStatus`、`CursorEntity`、`ProjectionEntities`。需要运行时校验未知输入时，从同一常量派生数组（如 `SYNC_RUN_STATUSES`），不要把类型与校验各写一份。
  - 生产代码与 `scripts/`（seed、本地调试）共用同一套常量；本地调试脚本应复用生产 repository，而非复制其 Key/状态逻辑（见 `scripts/sync-local.ts` 用 fake DocumentClient 注入真实 `SyncRepository`）。
- **不硬编码表名 / bucket / queue URL**，从环境变量读取（由 SAM 注入）。
- 纯展示性的魔法数（分页 `DEFAULT_LIMIT` / `MAX_LIMIT`、`PAGE_SIZE`、presigned URL 有效期等）就近声明为具名常量即可，不必上提到 `keys.ts`。

#### HTTP 响应码约定（语义固定，不必抽常量）
- 标准状态码（`200/400/404/500`）是全局共识，直接用裸数字即可，**不抽成 `HttpStatus.*` 常量**——那只增加间接、降低可读性，且无漂移风险。要固定的是「场景 → 码」的语义一致性：
  - **列表 / 集合查询的空结果 → `200 + 空列表`**，不是 404（空结果是正常业务态，如「供应商无发票」）。
  - **按 id 定位的具体资源不存在 → `404`**（如 `file_id` / `sync_run_id` 查不到）。
  - 缺失 / 非法入参 → `400`（领域层抛 `ValidationError`，接口层转 400，文案可回传）。
  - 未预期异常 → `500`，**响应体保持笼统、不泄露内部细节**（细节进 CloudWatch）。
- 不吞异常：领域错误与未预期异常分别落到上面的码，由接口层统一映射。

### 分层架构（所有 Lambda 通用）
每个 Lambda 都按职责拆成单向、无环的若干层，依赖方向 `app → service → 持久 / 数据源 / 转换`：

- **接口层（`app.ts`）**：事件边界。解析触发源事件（HTTP API v2 / EventBridge / SQS）、装配各层（composition root）、把结果/异常映射成响应。瘦，不含业务规则、不碰 SDK 细节。
- **服务层（`service.ts`）**：业务规则与编排。入参校验、领域语义、跨持久层/数据源的流程编排。校验失败抛领域错误（如 `ValidationError`），由接口层转对应状态码。不关心 HTTP/事件源、不直接碰 SDK。
- **持久层（`repository.ts` / `object-store.ts` / `queue.ts`）**：封装对外部资源（DynamoDB / S3 / SQS）的访问。对外暴露领域意义的方法，隐藏 Key 表达式、分页等细节。`client` 与资源名经构造函数/参数注入（测试传 mock），不传则用共享工厂 + 环境变量。
- **数据源 / 转换层（`fetcher.ts` / `serializers.ts`）**：外部数据来源抽象（接口 + mock + 真实实现骨架）或纯数据形状转换。

> 各 Lambda 的具体层划分见 @doc/project-structure.md。

### 安全
- Lambda 的 IAM 权限走**最小权限**，按函数拆分，只授予该函数实际需要的动作与资源，不给 `*`：
  - 只读函数用读策略（如 `DynamoDBReadPolicy`），读写函数用 CRUD 策略（如 `DynamoDBCrudPolicy`）。
  - S3 / SQS 权限用内联 `Statement` 限定到具体 Action 与 Resource 前缀，不放开整桶/整服务。
- 入参做校验和清洗，避免把原始入参直接拼进任何表达式或资源路径。
- 外部系统的 API key / 密钥应放 **SSM Parameter Store（SecureString）**，运行时按需读取，**不进环境变量明文**。
- 对外暴露的接口若**无鉴权**，必须在 README 显式标注是练习范围的有意简化，并给出生产化建议（API Key / IAM / Cognito）。新增对外端点时同步评估鉴权与数据暴露面。

### SAM / IaC
- 所有资源都在 `template.yaml` 里声明，不手动在控制台创建。
- Lambda runtime 用 `nodejs20.x`、架构 arm64；构建用 `BuildMethod: esbuild`（TS 源码 → 单文件 bundle），由 SAM 打包，无需手动 bundle。源码统一 ESM，但 esbuild 产物输出 `Format: cjs`——Lambda 的 `nodejs20.x` 对 ESM 入口有额外约束（需 `.mjs` 或 `package.json type:module` 进 bundle），落地用 CJS 最省心且稳定，源码的 ESM 写法不受影响。
- 表名、函数名、队列名等用 `!Sub` 带上 stack 名，避免多环境冲突。
- 可调参数（CORS 源、同步频率、日志保留期等）用 SAM `Parameters`，便于按环境覆盖。
- DynamoDB 计费模式用 `PAY_PER_REQUEST`（按需），契合 Free Tier 且零运维。
- 用 `Outputs` 导出 API endpoint URL 等关键值，部署后直接可见、可贴进 README。

### 可观测性
- 结构化 JSON 日志（`src/shared/logger.ts`），带 `service` / `request_id` / `trace_id`，支持 `LOG_LEVEL` 控制。
- CloudWatch EMF 业务指标（`src/shared/metrics.ts`），与 Lambda 平台指标告警互补。
- Lambda 开启 X-Ray tracing；CloudWatch Logs 保留期与基础告警由 SAM 模板显式定义。

### 前端（web/）
- 定位是**演示工具**，不是产品：只做「输入 supplier_id → 展示该供应商发票列表」一个场景，不过度设计。
- 技术栈 React 18 + Vite + TypeScript，函数组件 + Hooks，`<App />` 单组件即可，复杂逻辑再拆分。
- API 地址从环境变量 `VITE_API_BASE_URL` 读取（`.env.local`，不入库），不硬编码真实 endpoint；提供 `.env.example` 示范。
- 请求用原生 `fetch`，集中封装在 `api.ts`，不为一个接口引入 axios 等重依赖。
- UI 要处理三态：加载中、成功（渲染表格）、失败/空结果（友好提示），并展示 HTTP 错误。
- 默认本地 `npm run dev` 演示 + README 截图，保持「零费用」基调。
- 后端必须为前端开启 **CORS**（HTTP API 的 `CorsConfiguration`，允许 GET 与本地 dev 源），否则浏览器请求会被拦。

---

## 常用命令

```bash
# 安装依赖
npm install

# 类型检查（tsc --noEmit）
npm run build

# 测试
npm test                        # vitest run

# 本地调试同步+投影链路（不依赖 AWS）
npm run sync:local
npm run sync:local:watch -- --every 10

# 部署（首次用 --guided 生成 samconfig.toml）
sam build                       # esbuild 打包 TS
sam deploy --guided
sam deploy                      # 后续用已保存配置

# 查看部署输出（含 API URL）
sam list stack-outputs --stack-name <stack-name>

# 灌入 seed 数据（部署后跑一次，tsx 执行）
npm run seed -- --table <stack-name>-CampfireFinance

# 验证接口
curl "<API_URL>/invoices?supplier_id=SUP001"

# 清理（删除整套资源）
sam delete

# ===== 前端（web/ 目录下执行）=====
cd web
npm install
cp .env.example .env.local      # 填入部署后的 API URL
npm run dev                     # 本地起前端，浏览器访问演示
npm run build                   # 产出静态文件到 web/dist
```

---

## 验证要求

改完代码后，按顺序确认：
1. `npm run build` 类型检查通过、`sam build`（esbuild）通过。
2. `npm test`（vitest）全绿（查询 handler 的正常/缺参/空结果/异常路径、同步链路都要覆盖）。
3. 部署后 `curl` 真实 endpoint 能拿到 seed 供应商的发票列表，且 JSON 结构符合预期（amount 为 string）。
4. README 里的 API URL 是当前可访问的。

清理掉验证过程中产生的临时文件。

---

## Git 规范

- 不直接提交到 main/master，按需开分支。
- **绝不**提交 AWS 凭证、`.env`、`*.pem`、`.aws-sam/` 构建产物、`node_modules/`、`dist/`、`.local/` 调试产物（均已在 `.gitignore` 覆盖）。
- `samconfig.toml` **入库**，但只准放非敏感配置（stack 名、region、确认开关）；敏感的 `parameter-overrides`（如 `ApiAccessKey`）绝不写进该文件，部署时用 `--parameter-overrides` 命令行传入。
- commit message 用祈使句、聚焦「为什么」，例如 `Add single-table model for suppliers and invoices`。
- 只有用户明确要求时才创建 commit。
