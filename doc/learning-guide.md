# 学习文档：本项目用到的技术栈

> 配合 Campfire ERP 财务查询服务这个项目，按「先看什么、本项目哪里用到、官方文档去哪查」整理。
> 建议学习顺序：**AWS 核心（SAM → Lambda → DynamoDB → API Gateway → EventBridge → IAM）→ AWS SDK v3 → 测试（vitest + aws-sdk-client-mock）→ 前端（Vite + React + TS）**。
> 先理解 AWS 这条主线，其余都是围绕它的工具。

---

## 0. 一张图看懂它们怎么串起来

```
浏览器(React/Vite)
   │  GET /invoices?supplier_id=xxx
   ▼
API Gateway (HTTP API) ──► 查询 Lambda ──► CampfireFinance 查询投影
        │
        └── GET /files/{file_id}/download-url ──► File Lambda ──► FileMetadata ──► S3 raw

EventBridge ──► Sync/Ingest Lambda ──► S3 raw + FileMetadata + SyncState ──► SQS
                                                                      │
                                                                      ▼
                                                    ProjectRaw Lambda ──► CampfireFinance
                                                                      └──► SyncState page 状态

整套资源由 AWS SAM (template.yaml) 定义并一键部署（BuildMethod: esbuild 编译 TS）
IAM 贯穿其中：查询 Lambda 只读业务表，Ingest 只写 raw/metadata/state/queue，ProjectRaw 才写业务投影。
```

---

## 1. AWS SAM（Serverless Application Model）—— 部署的总入口

**是什么**：一套用 YAML 描述 Serverless 资源的框架，是 CloudFormation 的「简化方言」。一个 `template.yaml` 就能定义 Lambda + API + 数据库 + 定时任务，`sam deploy` 一键拉起。

**本项目用到**：
- `template.yaml` 里的 `AWS::Serverless::Function`（六个 Lambda）、`AWS::Serverless::HttpApi`、`AWS::DynamoDB::Table`、`AWS::S3::Bucket`、`AWS::SQS::Queue`、`AWS::SSM::Parameter`
- 同步函数的 `Events` 用 `Schedule` 类型（EventBridge 定时规则）
- TS 编译：函数的 `Metadata.BuildMethod: esbuild`，`sam build` 自动用 esbuild 把 TS 打包成部署产物，无需手动 `tsc`
- `sam build` / `sam deploy` / `sam delete`
- `Globals` 段统一 Lambda 默认配置（运行时、架构）、`Outputs` 段导出 API URL、表名、队列 URL、bucket 与 `SyncFunctionName`、`Parameters` 段暴露 `SyncSchedule`
- `Policies: DynamoDBReadPolicy` / `DynamoDBCrudPolicy` / `SQSSendMessagePolicy` / `SQSPollerPolicy` 这种 SAM 内置策略模板

**重点学**：SAM 模板结构（Resources/Globals/Outputs/Parameters）、`!Ref` `!Sub` 这些内置函数、
`BuildMethod: esbuild` 如何编译 Node/TS、SAM 与底层 CloudFormation 的关系。

**官方文档**：
- SAM 开发者指南：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/
- SAM 模板规范（资源类型/属性）：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-specification.html
- 用 esbuild 构建 TS Lambda：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/building-typescript.html
- SAM CLI 命令参考：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-command-reference.html
- SAM 策略模板（含 DynamoDBReadPolicy / DynamoDBCrudPolicy）：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-policy-templates.html

---

## 2. AWS Lambda —— 跑代码的地方（无服务器）

**是什么**：上传一段函数代码，AWS 在有请求/事件时才运行它、按调用次数计费，不用管服务器。

**本项目用到**：
- 查询函数 `src/get-invoices/app.ts` 的 handler 入口，由 HTTP API 触发，解析 `APIGatewayProxyEventV2`
- 文件函数 `src/files/app.ts` 的 handler 入口，由 HTTP API 触发，返回 S3 加签 URL
- 同步函数 `src/sync-erp/app.ts` 的 handler 入口，由 EventBridge 定时触发（event 是 scheduled event）
- 投影函数 `src/project-raw/app.ts` 的 handler 入口，由 SQS 触发，读取 S3 raw 并写业务投影
- 运行时 `nodejs20.x` + `arm64` 架构（更便宜、性能好）
- 从环境变量读取表名、bucket、queue URL（SAM 注入）
- 模块级初始化 `DynamoDBDocumentClient` 单例（`src/shared/dynamo.ts`）以复用连接，降低冷启动后开销

**重点学**：handler 签名（async/Promise 返回）、event/context 是什么、HTTP API（payload v2）的 event 结构、
EventBridge scheduled event 结构、冷启动、环境变量、为什么 SDK client 要放模块级。

**官方文档**：
- Lambda 开发者指南：https://docs.aws.amazon.com/lambda/latest/dg/welcome.html
- Node.js 运行时与 handler：https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html
- TypeScript 编写 Lambda：https://docs.aws.amazon.com/lambda/latest/dg/lambda-typescript.html
- API Gateway 触发 Lambda 的 event 结构（payload 2.0）：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html
- 用 EventBridge 定时触发 Lambda：https://docs.aws.amazon.com/lambda/latest/dg/services-cloudwatchevents.html

---

## 3. Amazon DynamoDB —— NoSQL 数据库（本项目的建模重点）

**是什么**：全托管的 key-value / 文档型 NoSQL 数据库。没有 join，靠主键和索引取数，建模思路和关系型完全不同——**先想查询，再设计表**。

**本项目用到**：
- 业务查询表 `CampfireFinance`：复合主键 `PK` + `SK`，供应商与发票共置同一分区（`PK = SUPPLIER#<id>`）
- 文件元数据表 `FileMetadata`：`file_id -> S3 bucket/key/hash/size`
- 同步状态表 `SyncState`：cursor、run 状态、page 投影状态
- 核心查询用 `Query` + `begins_with(SK, "INVOICE#")`，不用 `Scan`
- 同步写入用 `PutItem` 按主键覆盖（幂等 upsert）、删除用 tombstone 软删除
- `PAY_PER_REQUEST` 按需计费
- 「为什么不需要 GSI」的取舍（见 `doc/data-model.md`）

**重点学**（这是面试最可能被追问的）：
- 分区键(PK)/排序键(SK)的作用、`Query` vs `Scan` 的区别（性能/成本）
- 访问模式驱动建模；业务表内部可做共置分区，但治理类数据要按职责拆表
- 幂等写入（`PutItem` 覆盖）与 tombstone 软删除
- GSI（全局二级索引）什么时候需要、热分区问题
- 计费模式（按需 vs 预置容量）

**官方文档**：
- DynamoDB 开发者指南：https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Introduction.html
- 核心概念（表/项/属性/主键）：https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.CoreComponents.html
- Query 操作：https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Query.html
- 二级索引（GSI/LSI）：https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/SecondaryIndexes.html
- 单表设计最佳实践：https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-modeling-nosql-B.html
- 数据建模通用最佳实践：https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/best-practices.html

---

## 4. API Gateway —— HTTP 入口

**是什么**：托管的 API 网关，把外部 HTTP 请求路由到后端（这里是 Lambda）。本项目用的是 **HTTP API**（不是 REST API）。

**本项目用到**：
- `GET /invoices` 集成到查询 Lambda
- `GET /files/{file_id}/download-url` 集成到文件 Lambda，返回短期 S3 加签 URL
- `CorsConfiguration` 配置跨域（前端浏览器请求必需）
- HTTP API 比 REST API 更便宜、更快、配置更简单——这是个关键设计选择

**重点学**：HTTP API 与 REST API 的差异（功能/价格）、路由与集成、CORS 为什么需要、payload 版本。

**官方文档**：
- HTTP API 文档：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api.html
- HTTP API vs REST API 选型对比：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html
- 配置 CORS：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-cors.html

---

## 5. Amazon EventBridge —— 定时触发同步

**是什么**：AWS 的事件总线 / 调度服务。本项目用它的「定时规则（scheduled rule）」按固定频率触发同步 Lambda。

**本项目用到**：
- 在 SAM 同步函数的 `Events` 里声明 `Schedule` 事件，表达式默认 `rate(1 hour)`
- 频率由 SAM 参数 `SyncSchedule` 控制，部署时可覆盖
- 这是把「数据怎么定期进表」这一环自动化的关键 —— 原始查询设计只解决了「读」，没解决「写入/更新」

**重点学**：`rate(...)` 与 `cron(...)` 表达式语法、scheduled event 的结构、定时与 Lambda 的集成方式。

**官方文档**：
- EventBridge 用户指南：https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-what-is.html
- 定时规则（rate/cron 表达式）：https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-rule-schedule.html
- SAM `Schedule` 事件源：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-property-function-schedule.html

---

## 6. IAM —— 权限（最小权限原则）

**是什么**：AWS 的身份与访问管理。控制「谁能对哪个资源做什么」。

**本项目用到**：
- 查询 Lambda 的执行角色只给业务表 `DynamoDBReadPolicy`，不给 `dynamodb:*`
- 文件 Lambda 只读 `FileMetadata`，只对 raw archive 前缀有 `s3:GetObject`
- 同步 Ingest Lambda 写 `SyncState`、`FileMetadata`、S3 raw，并投递 SQS，不直接写业务表
- ProjectRaw Lambda 消费 SQS、读 S3 raw、写 `CampfireFinance` 和 page 状态
- 按职责拆分权限，是「最小权限」的体现，安全加分项
- 真接 Campfire 时，API key 应放 SSM Parameter Store（由 IAM 控制读取），不进 env 明文

**重点学**：IAM 角色(Role) vs 策略(Policy)、最小权限原则、按函数职责拆分权限、Lambda 的执行角色是怎么回事。

**官方文档**：
- IAM 用户指南：https://docs.aws.amazon.com/IAM/latest/UserGuide/introduction.html
- 最小权限最佳实践：https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html
- Lambda 执行角色：https://docs.aws.amazon.com/lambda/latest/dg/lambda-intro-execution-role.html
- SSM Parameter Store（存密钥）：https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-parameter-store.html

---

## 7. AWS SDK v3 —— Node.js 操作 AWS 的 SDK

**是什么**：AWS 官方 JavaScript/TypeScript SDK 第 3 版，模块化（按服务/命令分包）。代码里调 DynamoDB 靠它。

**本项目用到**：
- `@aws-sdk/client-dynamodb` 的底层 `DynamoDBClient`
- `@aws-sdk/lib-dynamodb` 的 `DynamoDBDocumentClient` —— 自动在 JS 原生对象与 DynamoDB 属性格式之间转换，免去手写 `{ S: ... }`
- 命令式 API：`new QueryCommand({...})`、`new PutCommand({...})`，配合 `client.send(cmd)`
- `src/shared/dynamo.ts` 提供 DocumentClient 单例工厂，两个函数共用
- **金额精度坑**（见下，第 8 节）：DocumentClient 默认把 Number 解码成 JS `number` 会丢精度 —— 本项目用 String 存金额规避

**重点学**：v3 的模块化 + 命令式风格（与 v2 的 `client.query(...)` 不同）、
`DynamoDBClient` vs `DynamoDBDocumentClient` 的区别、`marshall/unmarshall` 行为、`send(command)` 模式。

**官方文档**：
- AWS SDK for JavaScript v3 开发者指南：https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/welcome.html
- `@aws-sdk/lib-dynamodb`（DocumentClient）：https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-lib-dynamodb/
- DynamoDB client（v3 API 参考）：https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-clients-client-dynamodb/

---

## 8. TypeScript / Node.js 20 —— 后端语言

**本项目用到**：
- 类型注解与接口：handler 用 `APIGatewayProxyEventV2`、`APIGatewayProxyResultV2`（来自 `@types/aws-lambda`），
  DTO / `ErpFetcher` 接口、依赖注入（client/tableName/fetcher 可注入便于测试）
- ESM：`package.json` 里 `"type": "module"`，用 `import`/`export`
- `tsc --noEmit` 只做类型检查（`npm run build`），真正的打包交给 SAM 的 esbuild
- **金额精度**：JS 只有 IEEE-754 双精度 `number`，没有 `Decimal`。财务金额若走 `number` 会有浮点误差。
  本项目让金额**端到端是 String**：DynamoDB 以 String 属性存 → DocumentClient 原样读出 String → 序列化输出 String，
  全程不碰浮点。消费方要算数自己 `parseFloat` / 用 decimal 库。这是从 Python 版「Number 存储 + `Decimal` 读出 + str 输出」迁移过来的结论。

**重点学**：基本类型 / interface / 泛型、ESM 模块、`tsconfig.json` 关键项、为什么财务金额在 JS 里要避开 `number`。

**官方文档**：
- TypeScript 文档：https://www.typescriptlang.org/docs/
- Node.js 文档：https://nodejs.org/docs/latest-v20.x/api/
- `@types/aws-lambda`（Lambda event 类型）：https://www.npmjs.com/package/@types/aws-lambda
- 浮点为什么不精确（背景）：https://0.30000000000000004.com/

---

## 9. vitest —— 测试框架

**是什么**：基于 Vite 的测试框架，原生支持 TS / ESM，API 与 Jest 接近（`describe`/`it`/`expect`），跑得快。

**本项目用到**：
- `tests/get-invoices.test.ts` / `tests/sync-erp.test.ts` / `tests/authorizer.test.ts` 的测试用例
- `describe`/`it`/`expect`、`beforeEach` 准备 mock、依赖注入传入 fake repository / fetcher
- `npm test` 即 `vitest run`（一次性跑完，CI 用）；47 个测试覆盖查询四层 + 同步骨架 + 鉴权器

**重点学**：`describe`/`it`/`expect` 写法、`beforeEach`/`afterEach`、`vi.fn()` 打桩、`run` vs watch 模式。

**官方文档**：
- vitest 文档：https://vitest.dev/guide/
- API 参考：https://vitest.dev/api/
- mocking：https://vitest.dev/guide/mocking.html

---

## 10. aws-sdk-client-mock —— mock AWS SDK v3

**是什么**：专门给 AWS SDK v3 用的 mock 库。在测试里拦截某个 client 的命令调用、指定返回值，不连真实云、不花钱、不依赖网络。CI 友好。

**本项目用到**：
- `mockClient(DynamoDBDocumentClient)` 包住 DocumentClient
- `.on(QueryCommand).resolves({ Items: [...] })` 之类指定每个命令的返回
- 验证持久层确实发了对的命令、对的参数（Query 的 `KeyConditionExpression`、Put 的 Item 等）

**重点学**：`mockClient` 用法、`.on(Command).resolves/.rejects(...)`、`.resetHistory()`、断言命令调用次数与入参。
与 Python 版的 moto 对应：moto 是「起一个内存假 AWS」，aws-sdk-client-mock 是「在 SDK 层拦截命令」，粒度更细、更轻。

**官方文档**：
- aws-sdk-client-mock（GitHub / README）：https://github.com/m-radzikowski/aws-sdk-client-mock
- npm 包：https://www.npmjs.com/package/aws-sdk-client-mock

---

## 11. ERP 同步链路 —— 本项目的系统设计加分点

**为什么需要**：原始查询设计只回答了「数据怎么读出来」，没回答「数据怎么进表、怎么保持和 ERP 一致」。
同步链路补上这一环 —— 定时从 Campfire ERP 拉取增量，先归档 raw page，再异步投影进查询模型。

**怎么做（核心要点）**：
- **抽象数据源**：`ErpFetcher` 接口隔离「从哪拿数据」。默认注入 `MockErpFetcher`（读 `src/sync-erp/erp_snapshot.json`），
  符合题目「不需真接入」；真实 `HttpErpFetcher` 留了骨架注释，未来无侵入替换。
- **增量游标**：读 `SyncState` 中 `sync_key=CURSOR#<entity>` 的 `last_successful_sync_at`，用 `last_modified_at__gte` 只拉变化的记录，翻页取全。
- **原文归档**：Ingest 把每个 ERP page 写入 S3，并在 `FileMetadata` 记录 `file_id -> bucket/key/hash/size`。
- **异步投影**：Ingest 投递 SQS；ProjectRaw 消费消息，从 S3 读 raw page，再写 `CampfireFinance` 和 page 状态。
- **幂等 upsert**：ProjectRaw 用 `PutItem` 按主键覆盖，重复投影结果一致，支持 SQS at-least-once 投递。
- **tombstone 软删除**：`include_deleted` 拉到的删除记录写 tombstone，保留审计痕迹而非物理删。
- **游标推进边界**：raw page 成功归档并投递 SQS 后推进游标；后续投影失败由 S3 raw + SQS/DLQ 重放，不再回源 ERP。

**重点学**：增量同步 vs 全量同步、游标 / 水位线（watermark）、幂等性、at-least-once vs exactly-once、软删除。

**对应文档**：同步策略对齐 `doc/compfire_erp_finance_api_mapping.md`（Campfire API 字段映射）。

---

## 12. 前端：Vite + React + TypeScript

**定位**：演示工具，输入 supplier_id → 调接口 → 渲染发票表格。是加分项，不是主交付。契约不变（`amount` 仍是 string）。

### Vite —— 构建工具 / dev server
- 本项目用到：`npm run dev` 起本地服务、`npm run build` 打包、`import.meta.env.VITE_API_BASE_URL` 读环境变量
- 重点学：环境变量约定（`VITE_` 前缀才会暴露给前端）、dev/build 流程
- 文档：https://vitejs.dev/guide/ ｜ 环境变量：https://vitejs.dev/guide/env-and-mode.html

### React 18 —— UI 库
- 本项目用到：函数组件、`useState` 管理三态（加载/成功/失败）、`fetch` 调接口
- 重点学：函数组件、Hooks（`useState`/`useEffect`）、受控表单
- 文档（新版官方教程，很好）：https://react.dev/learn ｜ Hooks 参考：https://react.dev/reference/react

### TypeScript —— 给 JS 加类型
- 本项目用到：接口返回类型定义、`.tsx`、`vite-env.d.ts` 声明环境变量类型
- 重点学：基本类型、interface/type、泛型、`.d.ts` 声明文件
- 文档：https://www.typescriptlang.org/docs/ ｜ 5 分钟上手：https://www.typescriptlang.org/docs/handbook/typescript-in-5-minutes.html

### 浏览器 fetch API
- 本项目用到：`api.ts` 里原生 `fetch` 调接口，不引 axios
- 文档（MDN）：https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch

---

## 13. 建议学习路线（按优先级）

1. **DynamoDB 建模** —— 项目的灵魂，面试最可能深问（Query vs Scan、单表设计、GSI 取舍、同步游标）。
2. **SAM + Lambda + API Gateway + EventBridge** —— 部署主线，理解四者怎么在 `template.yaml` 里串起来（含 esbuild 编译 TS）。
3. **ERP 同步链路的系统设计** —— 增量游标、幂等、tombstone、只成功才推进游标，体现 systems thinking。
4. **AWS SDK v3 的金额精度取舍 + IAM 最小权限** —— 体现你懂实战细节（为什么 JS 用 String 存金额）。
5. **vitest + aws-sdk-client-mock** —— 知道怎么在不连云的情况下测 AWS SDK v3 代码。
6. **前端（Vite/React/TS）** —— 时间够再深入，能讲清三态处理和 CORS 即可。

> 看文档时对照本仓库的 `doc/data-model.md`、`template.yaml`、`src/get-invoices/`、`src/sync-erp/`、`tests/`，
> 「文档讲的概念」和「代码里的写法」一一对上，吸收最快。
