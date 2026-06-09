# Learning Guide: Tech Stack Used in This Project

> Organized around the Campfire ERP finance query service project, following "what to read first, where it's used in this project, where to find the official docs".
> Suggested learning order: **AWS core (SAM → Lambda → DynamoDB → API Gateway → EventBridge → IAM) → AWS SDK v3 → testing (vitest + aws-sdk-client-mock) → frontend (Vite + React + TS)**.
> Understand the AWS main line first; everything else is tooling built around it.

---

## 0. One diagram to see how they connect

```
Browser (React/Vite)
   │  GET /invoices?supplier_id=xxx
   ▼
API Gateway (HTTP API) ──► Query Lambda ──► CampfireFinance query projection
        │
        └── GET /files/{file_id}/download-url ──► File Lambda ──► FileMetadata ──► S3 raw

EventBridge ──► Sync/Ingest Lambda ──► S3 raw + FileMetadata + SyncState ──► SQS
                                                                      │
                                                                      ▼
                                                    ProjectRaw Lambda ──► CampfireFinance
                                                                      └──► SyncState page status

The whole resource set is defined by AWS SAM (template.yaml) and deployed in one command (BuildMethod: esbuild compiles TS)
IAM runs through it all: the query Lambda reads the business table only, Ingest only writes raw/metadata/state/queue, and only ProjectRaw writes the business projection.
```

---

## 1. AWS SAM (Serverless Application Model) — the main entry point for deployment

**What it is**: a framework that describes Serverless resources in YAML, a "simplified dialect" of CloudFormation. A single `template.yaml` can define Lambda + API + database + scheduled tasks, and `sam deploy` brings it all up in one command.

**Used in this project**:
- `AWS::Serverless::Function` (six Lambdas), `AWS::Serverless::HttpApi`, `AWS::DynamoDB::Table`, `AWS::S3::Bucket`, `AWS::SQS::Queue`, `AWS::SSM::Parameter` in `template.yaml`
- The sync function's `Events` use the `Schedule` type (EventBridge scheduled rule)
- TS compilation: the function's `Metadata.BuildMethod: esbuild`; `sam build` automatically uses esbuild to bundle TS into the deployment artifact, no manual `tsc` needed
- `sam build` / `sam deploy` / `sam delete`
- The `Globals` section unifies Lambda default config (runtime, architecture), the `Outputs` section exports the API URL, table names, queue URL, bucket, and `SyncFunctionName`, the `Parameters` section exposes `SyncSchedule`
- `Policies: DynamoDBReadPolicy` / `DynamoDBCrudPolicy` / `SQSSendMessagePolicy` / `SQSPollerPolicy` — these SAM built-in policy templates

**Focus on**: SAM template structure (Resources/Globals/Outputs/Parameters), built-in functions like `!Ref` and `!Sub`,
how `BuildMethod: esbuild` compiles Node/TS, the relationship between SAM and the underlying CloudFormation.

**Official docs**:
- SAM Developer Guide: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/
- SAM template specification (resource types/properties): https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-specification.html
- Building TS Lambdas with esbuild: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/building-typescript.html
- SAM CLI command reference: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-command-reference.html
- SAM policy templates (including DynamoDBReadPolicy / DynamoDBCrudPolicy): https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-policy-templates.html

---

## 2. AWS Lambda — where the code runs (serverless)

**What it is**: you upload a piece of function code, AWS runs it only when there's a request/event, billing per invocation, with no servers to manage.

**Used in this project**:
- The handler entry of the query function `src/get-invoices/app.ts`, triggered by HTTP API, parsing `APIGatewayProxyEventV2`
- The handler entry of the file function `src/files/app.ts`, triggered by HTTP API, returning an S3 presigned URL
- The handler entry of the sync function `src/sync-erp/app.ts`, triggered on a schedule by EventBridge (the event is a scheduled event)
- The handler entry of the projection function `src/project-raw/app.ts`, triggered by SQS, reading S3 raw and writing the business projection
- Runtime `nodejs20.x` + `arm64` architecture (cheaper, good performance)
- Reads table names, bucket, queue URL from environment variables (injected by SAM)
- Module-level initialization of the `DynamoDBDocumentClient` singleton (`src/shared/dynamo.ts`) to reuse connections and reduce post-cold-start overhead

**Focus on**: handler signature (async/Promise return), what event/context are, the event structure of HTTP API (payload v2),
the EventBridge scheduled event structure, cold starts, environment variables, why the SDK client should be placed at module level.

**Official docs**:
- Lambda Developer Guide: https://docs.aws.amazon.com/lambda/latest/dg/welcome.html
- Node.js runtime and handler: https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html
- Writing Lambda in TypeScript: https://docs.aws.amazon.com/lambda/latest/dg/lambda-typescript.html
- Event structure for API Gateway triggering Lambda (payload 2.0): https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html
- Triggering Lambda on a schedule with EventBridge: https://docs.aws.amazon.com/lambda/latest/dg/services-cloudwatchevents.html

---

## 3. Amazon DynamoDB — NoSQL database (the modeling focus of this project)

**What it is**: a fully managed key-value / document NoSQL database. No joins; you fetch data by primary key and indexes, and the modeling mindset is completely different from relational — **think about queries first, then design the table**.

**Used in this project**:
- Business query table `CampfireFinance`: composite primary key `PK` + `SK`, with suppliers and invoices co-located in the same partition (`PK = SUPPLIER#<id>`)
- File metadata table `FileMetadata`: `file_id -> S3 bucket/key/hash/size`
- Sync state table `SyncState`: cursor, run status, page projection status
- The core query uses `Query` + `begins_with(SK, "INVOICE#")`, not `Scan`
- Sync writes use `PutItem` overwrite by primary key (idempotent upsert), deletes use tombstone soft-deletes
- `PAY_PER_REQUEST` on-demand billing
- The "why no GSI is needed" tradeoff (see `doc/data-model.md`)

**Focus on** (the most likely follow-up in interviews):
- The role of partition key (PK) / sort key (SK), the difference between `Query` and `Scan` (performance/cost)
- Access-pattern-driven modeling; the business table can co-locate partitions internally, but governance data should be split into tables by responsibility
- Idempotent writes (`PutItem` overwrite) and tombstone soft-deletes
- When a GSI (Global Secondary Index) is needed, and the hot partition problem
- Billing modes (on-demand vs provisioned capacity)

**Official docs**:
- DynamoDB Developer Guide: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Introduction.html
- Core concepts (tables/items/attributes/primary keys): https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.CoreComponents.html
- Query operation: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Query.html
- Secondary indexes (GSI/LSI): https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/SecondaryIndexes.html
- Single-table design best practices: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-modeling-nosql-B.html
- General data modeling best practices: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/best-practices.html

---

## 4. API Gateway — the HTTP entry point

**What it is**: a managed API gateway that routes external HTTP requests to the backend (here, Lambda). This project uses **HTTP API** (not REST API).

**Used in this project**:
- `GET /invoices` integrated with the query Lambda
- `GET /files/{file_id}/download-url` integrated with the file Lambda, returning a short-lived S3 presigned URL
- `CorsConfiguration` for cross-origin (required for frontend browser requests)
- HTTP API is cheaper, faster, and simpler to configure than REST API — this is a key design choice

**Focus on**: the differences between HTTP API and REST API (features/price), routes and integrations, why CORS is needed, payload versions.

**Official docs**:
- HTTP API docs: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api.html
- HTTP API vs REST API comparison: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html
- Configuring CORS: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-cors.html

---

## 5. Amazon EventBridge — scheduled sync triggering

**What it is**: AWS's event bus / scheduling service. This project uses its "scheduled rule" to trigger the sync Lambda at a fixed frequency.

**Used in this project**:
- Declaring a `Schedule` event in the SAM sync function's `Events`, with the expression defaulting to `rate(1 hour)`
- The frequency is controlled by the SAM parameter `SyncSchedule`, overridable at deploy time
- This is the key to automating the "how data periodically gets into the table" step — the original query design only solved "reads", not "writes/updates"

**Focus on**: the `rate(...)` and `cron(...)` expression syntax, the structure of a scheduled event, how scheduling integrates with Lambda.

**Official docs**:
- EventBridge User Guide: https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-what-is.html
- Scheduled rules (rate/cron expressions): https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-rule-schedule.html
- SAM `Schedule` event source: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-property-function-schedule.html

---

## 6. IAM — permissions (least privilege principle)

**What it is**: AWS Identity and Access Management. Controls "who can do what to which resource".

**Used in this project**:
- The query Lambda's execution role only grants `DynamoDBReadPolicy` on the business table, not `dynamodb:*`
- The file Lambda only reads `FileMetadata`, and only has `s3:GetObject` on the raw archive prefix
- The sync Ingest Lambda writes `SyncState`, `FileMetadata`, S3 raw, and sends to SQS, without writing the business table directly
- The ProjectRaw Lambda consumes SQS, reads S3 raw, and writes `CampfireFinance` and page status
- Splitting permissions by responsibility reflects "least privilege" and is a security plus
- When actually connecting to Campfire, the API key should go in SSM Parameter Store (with read access controlled by IAM), not in plaintext env

**Focus on**: IAM Role vs Policy, the least privilege principle, splitting permissions by function responsibility, what the Lambda execution role is about.

**Official docs**:
- IAM User Guide: https://docs.aws.amazon.com/IAM/latest/UserGuide/introduction.html
- Least privilege best practices: https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html
- Lambda execution role: https://docs.aws.amazon.com/lambda/latest/dg/lambda-intro-execution-role.html
- SSM Parameter Store (storing secrets): https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-parameter-store.html

---

## 7. AWS SDK v3 — the SDK for operating AWS in Node.js

**What it is**: the official AWS JavaScript/TypeScript SDK version 3, modular (split into packages by service/command). The code relies on it to call DynamoDB.

**Used in this project**:
- The low-level `DynamoDBClient` from `@aws-sdk/client-dynamodb`
- The `DynamoDBDocumentClient` from `@aws-sdk/lib-dynamodb` — automatically converts between native JS objects and the DynamoDB attribute format, avoiding hand-writing `{ S: ... }`
- Command-style API: `new QueryCommand({...})`, `new PutCommand({...})`, used with `client.send(cmd)`
- `src/shared/dynamo.ts` provides a DocumentClient singleton factory, shared by both functions
- **The amount precision pitfall** (see Section 8 below): DocumentClient by default decodes Number into JS `number`, which loses precision — this project stores amounts as String to avoid it

**Focus on**: v3's modular + command-style approach (different from v2's `client.query(...)`),
the difference between `DynamoDBClient` and `DynamoDBDocumentClient`, `marshall/unmarshall` behavior, the `send(command)` pattern.

**Official docs**:
- AWS SDK for JavaScript v3 Developer Guide: https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/welcome.html
- `@aws-sdk/lib-dynamodb` (DocumentClient): https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-lib-dynamodb/
- DynamoDB client (v3 API reference): https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-clients-client-dynamodb/

---

## 8. TypeScript / Node.js 20 — the backend language

**Used in this project**:
- Type annotations and interfaces: the handler uses `APIGatewayProxyEventV2`, `APIGatewayProxyResultV2` (from `@types/aws-lambda`),
  DTO / `ErpFetcher` interfaces, dependency injection (client/tableName/fetcher can be injected for easier testing)
- ESM: `"type": "module"` in `package.json`, using `import`/`export`
- `tsc --noEmit` only does type checking (`npm run build`); the actual bundling is left to SAM's esbuild
- **Amount precision**: JS only has IEEE-754 double-precision `number`, no `Decimal`. Financial amounts that go through `number` will have floating-point error.
  This project keeps amounts **as String end-to-end**: DynamoDB stores them as a String attribute → DocumentClient reads them out as String unchanged → serialization outputs String,
  never touching floats. Consumers that need to do arithmetic should `parseFloat` themselves / use a decimal library. This is the conclusion carried over from the Python version's "Number storage + `Decimal` read-out + str output".

**Focus on**: basic types / interface / generics, ESM modules, key items in `tsconfig.json`, why financial amounts should avoid `number` in JS.

**Official docs**:
- TypeScript docs: https://www.typescriptlang.org/docs/
- Node.js docs: https://nodejs.org/docs/latest-v20.x/api/
- `@types/aws-lambda` (Lambda event types): https://www.npmjs.com/package/@types/aws-lambda
- Why floating point is imprecise (background): https://0.30000000000000004.com/

---

## 9. vitest — the testing framework

**What it is**: a Vite-based testing framework with native TS / ESM support, an API close to Jest (`describe`/`it`/`expect`), and it runs fast.

**Used in this project**:
- The test cases in `tests/get-invoices.test.ts` / `tests/sync-erp.test.ts` / `tests/authorizer.test.ts`
- `describe`/`it`/`expect`, `beforeEach` to set up mocks, dependency injection passing in a fake repository / fetcher
- `npm test` is `vitest run` (a one-shot run, for CI); 47 tests cover the query's four layers + the sync skeleton + the authorizer

**Focus on**: how to write `describe`/`it`/`expect`, `beforeEach`/`afterEach`, stubbing with `vi.fn()`, `run` vs watch mode.

**Official docs**:
- vitest docs: https://vitest.dev/guide/
- API reference: https://vitest.dev/api/
- mocking: https://vitest.dev/guide/mocking.html

---

## 10. aws-sdk-client-mock — mocking AWS SDK v3

**What it is**: a mock library specifically for AWS SDK v3. In tests it intercepts a client's command calls and specifies return values, with no real cloud, no cost, and no network dependency. CI friendly.

**Used in this project**:
- `mockClient(DynamoDBDocumentClient)` wraps the DocumentClient
- `.on(QueryCommand).resolves({ Items: [...] })` and the like specify the return for each command
- Verifying that the persistence layer indeed sent the right command with the right parameters (the `KeyConditionExpression` of Query, the Item of Put, etc.)

**Focus on**: how to use `mockClient`, `.on(Command).resolves/.rejects(...)`, `.resetHistory()`, asserting command call counts and arguments.
The counterpart to the Python version's moto: moto is "spin up an in-memory fake AWS", while aws-sdk-client-mock is "intercept commands at the SDK layer" — finer-grained and lighter.

**Official docs**:
- aws-sdk-client-mock (GitHub / README): https://github.com/m-radzikowski/aws-sdk-client-mock
- npm package: https://www.npmjs.com/package/aws-sdk-client-mock

---

## 11. ERP sync pipeline — the systems-design plus of this project

**Why it's needed**: the original query design only answered "how data is read out", not "how data gets into the table and stays consistent with the ERP".
The sync pipeline fills in this step — periodically pulling increments from Campfire ERP, archiving raw pages first, then asynchronously projecting into the query model.

**How to do it (core points)**:
- **Abstract the data source**: the `ErpFetcher` interface isolates "where to get data". It injects `MockErpFetcher` by default (reads `src/sync-erp/erp_snapshot.json`),
  meeting the task's "no real integration needed"; the real `HttpErpFetcher` is left as a skeleton comment for future non-invasive replacement.
- **Incremental cursor**: read `last_successful_sync_at` from `sync_key=CURSOR#<entity>` in `SyncState`, and use `last_modified_at__gte` to pull only changed records, paging through all of them.
- **Raw archiving**: Ingest writes each ERP page to S3, and records `file_id -> bucket/key/hash/size` in `FileMetadata`.
- **Asynchronous projection**: Ingest sends to SQS; ProjectRaw consumes the message, reads the raw page from S3, then writes `CampfireFinance` and the page status.
- **Idempotent upsert**: ProjectRaw uses `PutItem` to overwrite by primary key, so repeated projection yields consistent results, supporting SQS at-least-once delivery.
- **tombstone soft-delete**: deleted records pulled via `include_deleted` are written as tombstones, preserving the audit trail rather than physically deleting.
- **Cursor advancement boundary**: the cursor is advanced after the raw page is successfully archived and delivered to SQS; subsequent projection failures are replayed from S3 raw + SQS/DLQ, without going back to the ERP source.

**Focus on**: incremental sync vs full sync, cursor / watermark, idempotency, at-least-once vs exactly-once, soft-deletes.

**Corresponding docs**: the sync strategy aligns with `doc/compfire_erp_finance_api_mapping.md` (Campfire API field mapping).

---

## 12. Frontend: Vite + React + TypeScript

**Positioning**: a demo tool — input supplier_id → call the API → render the invoice table. It's a plus, not the main deliverable. The contract is unchanged (`amount` is still a string).

### Vite — build tool / dev server
- Used in this project: `npm run dev` to start the local server, `npm run build` to bundle, `import.meta.env.VITE_API_BASE_URL` to read environment variables
- Focus on: the environment variable convention (only the `VITE_` prefix is exposed to the frontend), the dev/build flow
- Docs: https://vitejs.dev/guide/ | environment variables: https://vitejs.dev/guide/env-and-mode.html

### React 18 — UI library
- Used in this project: function components, `useState` to manage the three states (loading/success/failure), `fetch` to call the API
- Focus on: function components, Hooks (`useState`/`useEffect`), controlled forms
- Docs (the new official tutorial is great): https://react.dev/learn | Hooks reference: https://react.dev/reference/react

### TypeScript — adding types to JS
- Used in this project: interface return type definitions, `.tsx`, `vite-env.d.ts` declaring environment variable types
- Focus on: basic types, interface/type, generics, `.d.ts` declaration files
- Docs: https://www.typescriptlang.org/docs/ | 5-minute intro: https://www.typescriptlang.org/docs/handbook/typescript-in-5-minutes.html

### Browser fetch API
- Used in this project: native `fetch` in `api.ts` to call the API, without bringing in axios
- Docs (MDN): https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch

---

## 13. Suggested learning path (by priority)

1. **DynamoDB modeling** — the soul of the project, the most likely deep-dive in interviews (Query vs Scan, single-table design, GSI tradeoffs, sync cursor).
2. **SAM + Lambda + API Gateway + EventBridge** — the deployment main line; understand how the four are wired together in `template.yaml` (including esbuild compiling TS).
3. **The systems design of the ERP sync pipeline** — incremental cursor, idempotency, tombstones, advancing the cursor only on success; this reflects systems thinking.
4. **AWS SDK v3's amount precision tradeoff + IAM least privilege** — shows you understand practical details (why JS stores amounts as String).
5. **vitest + aws-sdk-client-mock** — know how to test AWS SDK v3 code without connecting to the cloud.
6. **Frontend (Vite/React/TS)** — go deeper if time allows; being able to explain the three-state handling and CORS is enough.

> When reading the docs, cross-reference this repo's `doc/data-model.md`, `template.yaml`, `src/get-invoices/`, `src/sync-erp/`, `tests/`,
> matching "the concepts the docs talk about" with "how they're written in the code" one-to-one — that's the fastest way to absorb it.
