# Campfire Finance Invoice API

A read-only finance data query service: query all invoices for a given supplier by `supplier_id`. It comes with a pipeline that **continuously and incrementally syncs** Campfire ERP finance data into the store. All resources are defined by a single AWS SAM template and deployed to AWS with one command.

> A pre-onboarding exercise focused on engineering approach and coding habits, not feature count. See [`doc/design.md`](doc/design.md) for the full design and trade-offs.

## Try it in 30 seconds

No deployment needed — just open the deployed demo frontend and enter supplier ID `SUP001`:

```
Frontend: https://d12yyb8xlbbkz6.cloudfront.net
```

Or hit the API directly (all routes require the `x-api-key` header; the demo key is `1234`):

```bash
curl -H "x-api-key: 1234" \
  "https://s1jexjtswb.execute-api.us-east-1.amazonaws.com/invoices?supplier_id=SUP001"
```

> The URL and key are for demo only. After redeployment, take the URL from `Outputs`; production should switch to a high-entropy key + user-level authentication.

## What this is / what problem it solves

The company's admin backend needs to integrate finance data from [Campfire ERP](https://docs.campfire.ai/api-reference). This project implements one minimal but complete slice of it, doing two things:

1. **Expose a query API** — `GET /invoices?supplier_id=xxx`, returning all invoices for that supplier (JSON). This is the core deliverable required by the task.
2. **Answer "how does the data get into the store"** — manual seeding only demonstrates; in a real scenario the ERP continuously produces data and the query service needs to stay in sync. So a pipeline was added: **EventBridge scheduled trigger → incremental pull from ERP → archive raw data to S3 → asynchronous SQS projection into the query table**. This is where the system design trade-offs (incremental cursor, idempotency, fault tolerance, observability) are demonstrated.

The engineering problems to solve around these two things:

| Dimension | Problem | Approach |
|------|------|------|
| **Modeling** | How to make "query all invoices for a supplier" fastest | DynamoDB co-locates suppliers and invoices in the same partition, reducing it to a single primary-key `Query` (no join, no GSI) |
| **Precision** | Finance amounts must not lose precision | JS has no Decimal, so amounts are stored, read, and output as String end-to-end, never passing through IEEE-754 floating point |
| **Correctness** | The sync pipeline must not go wrong under failures | No data loss, no dirty data, and deleted invoices never come back to life under timeout / retry / out-of-order / whole-round failure (see "Reliability" below) |
| **Operability** | Must be debuggable when things break | One-click deploy; structured logs + business metrics + tracing + alarms all land in code and IaC |

## Architecture at a glance

```
Browser / curl ──► HTTP API ──► get-invoices Lambda ──► CampfireFinance (query projection)
                     │                                      ▲ raw_file_id
                     └► files Lambda ──► FileMetadata ──► S3 raw archive ◄┘
                                                              ▲
EventBridge ──► sync-erp Lambda ──► ErpFetcher ──► S3 + FileMetadata + SyncState
                                  └► SQS ──► project-raw Lambda ──► CampfireFinance
```

- **HTTP API** (not REST, cheaper and faster), six Lambdas (query / sync / projection / file download / authentication / ops), three DynamoDB tables (business query / file metadata / sync state), all `PAY_PER_REQUEST`.
- The ERP data source is abstracted into an `ErpFetcher` interface; by default `MockErpFetcher` reads a local snapshot. Real integration only requires implementing `HttpErpFetcher`, with no intrusion into the other layers.
- Raw data is archived to S3 first (the source of truth), then asynchronously projected into the query table (the projection model); retried per page, failures go to the DLQ.
- The frontend `web/` (React + Vite) is hosted on a private S3 + CloudFront(OAC), with HTTPS handled by CloudFront.

## Table structure

Three DynamoDB tables with separated responsibilities, all `PAY_PER_REQUEST` (on-demand billing, fits the Free Tier).

**`CampfireFinance` (business query table)** — composite primary key `PK` + `SK`. **Supplier metadata and its invoices are co-located in the same partition** (sharing `PK`), turning the core query into a single primary-key `Query`:

| Entity | PK | SK | Key attributes |
|------|----|----|---------|
| Supplier | `SUPPLIER#<supplier_id>` | `METADATA` | name, email, phone, tax_id |
| Invoice | `SUPPLIER#<supplier_id>` | `INVOICE#<issue_date>#<invoice_id>` | amount(String), currency, issue_date, status, is_deleted, raw_file_id |

Core query: `PK = "SUPPLIER#<id>" AND begins_with(SK, "INVOICE#")` — goes through the primary key, triggers no Scan, needs no GSI. The SK embeds a zero-padded `issue_date`, so invoices are naturally ordered by date, also leaving zero-rework room for future "query by date range".

**`FileMetadata` (file metadata table)** — primary key `file_id`, mapping to S3 `bucket`/`key`/`sha256`/`size_bytes`/`sync_run_id`. The business table only stores `raw_file_id` and never exposes the physical storage path.

**`SyncState` (sync state table)** — primary key `sync_key`, three kinds of records: incremental cursor `CURSOR#<entity>`, scheduled run record `RUN#<sync_run_id>`, and page projection status `RUN#<id>#PAGE#<entity>#<page_no>`.

> See [`doc/data-model.md`](doc/data-model.md) for the full attribute list, GSI trade-offs, and hot-partition analysis.

## Key design choices

| Choice | Rationale |
|------|------|
| **Co-locate suppliers and invoices in one partition, no GSI** | The only access pattern is "query all invoices by supplier_id"; co-location reduces it to a single primary-key `Query`, with no join and no write amplification. This is the standard "access-pattern-driven modeling" approach in DynamoDB; not adding a GSI is a deliberate decision — adding it before a second access pattern appears is just over-engineering. |
| **Store and output amounts as String** | JS only has IEEE-754 double-precision `number`, no Decimal. `DynamoDBDocumentClient` by default decodes Number into `number`, which loses precision (the classic `0.1+0.2`). Amounts go through String end-to-end, never passing through floating point from write to read — precision first. The cost is that consumers must parse it themselves for numeric operations. |
| **Archive raw to S3 first, then project asynchronously** | The S3 raw page is the source of truth for ERP ingestion, and `CampfireFinance` is the query projection. A mapping failure only affects a single page, which can be taken over by SQS retry / DLQ and replayed from S3, without re-pulling the whole round from the ERP. |
| **The cursor is only promoted after all pages are successfully projected** | If the cursor advances at enqueue time, then once a page goes to the DLQ the cursor has already moved past it, and the next round won't go back to the source — so the data is permanently lost. Therefore only a candidate cursor is recorded after enqueue, and it is promoted to the real `CURSOR#` only once all pages of that run are `PROJECTED`; if any page fails, the cursor stays put and the next round safely re-pulls. |
| **Projection uses a conditional write guarded by the `last_modified_at` version** | Active and deleted projections go through the same unordered standard SQS, so a late-arriving old "active upsert" could overwrite a newer "tombstone" and bring a deleted invoice back to life. The conditional write only allows records with a newer `last_modified_at` to overwrite, making projection independent of SQS ordering, freely replayable, and ensuring deleted invoices never come back. |
| **Observability lands in code and IaC, not just docs** | Logs, metrics, tracing, log retention, and alarms all land in `src/shared/*` and `template.yaml`. Debugging doesn't rely on ad-hoc `console.log`; every request and sync has searchable context and business counts. |

## Tech stack and AWS services used

**Language / toolchain**: Node.js 20 + TypeScript (ESM), esbuild bundling, vitest + aws-sdk-client-mock for tests, AWS SDK v3. Frontend React 18 + Vite.

**AWS services (all declared by a single SAM template `template.yaml`)**:

| Service | Role | Usage |
|------|------|------|
| API Gateway **HTTP API** | Entry gateway | Routes like `GET /invoices`, with CORS, fronted by a Lambda authorizer |
| AWS **Lambda** | Compute | Six functions (query / sync / projection / file download / authentication / ops), `nodejs20.x` + arm64 |
| Amazon **DynamoDB** | Database | Three tables (business query / file metadata / sync state), `PAY_PER_REQUEST` |
| Amazon **SQS** | Message queue | Raw page projection queue + DLQ, decoupling Ingest from Projection, retried per page |
| Amazon **S3** | Object storage | ERP raw archive bucket (private, encrypted) + frontend static hosting bucket (private) |
| Amazon **CloudFront** | CDN | Frontend HTTPS access, OAC origin to private S3, SPA routing fallback |
| Amazon **EventBridge** | Scheduling | Scheduled trigger for the sync Lambda (frequency controlled by the `SyncSchedule` parameter) |
| AWS **SSM Parameter Store** | Config / secrets | Stores the API access key, read by the authorizer at runtime, never in plaintext env vars |
| Amazon **SNS** | Alarm notification | CloudWatch alarms feed into a topic, can subscribe via email |
| Amazon **CloudWatch** + **X-Ray** | Observability | Structured logs, EMF business metrics, basic alarms, Lambda tracing |
| AWS **SAM** | IaC | A single `template.yaml` defines and deploys all of the above with one command |

## API

```
GET /invoices?supplier_id=SUP001      # requires the x-api-key header
```

Returns all invoices for that supplier. If none are found, returns `200 + empty list` (an empty result is a normal business state, not 404). All HTTP API routes are validated for `x-api-key` by the Lambda authorizer. In the response, `amount` is a **string** (precision first, JS has no Decimal). See [`doc/design.md`](doc/design.md) for the full request/response contract (including pagination `limit` / `cursor`).

## Deploy

Prerequisites: install the [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) and Node.js 20, and configure AWS credentials (`aws configure`). `samconfig.toml` already has the stack name and region preset, so `--guided` is not needed the first time.

```bash
# Standard SAM deploy (the one-click path required by the task)
npm install
sam build
sam deploy --parameter-overrides ApiAccessKey="$(openssl rand -hex 32)"
```

> `ApiAccessKey` must be passed: the template writes it into SSM for the authorizer to validate `x-api-key`, and leaving it empty will cause the SSM write to fail. After deployment, take the API URL from `Outputs`'s `ApiBaseUrl` (or `sam list stack-outputs --stack-name campfire-finance`), and append `/invoices?supplier_id=SUP001` to access it.

You can also use the wrapper script to do "deploy + seed + build and upload frontend + trigger one sync" in one command:

```bash
npm run aws:init -- --deploy-web --api-key "<high-entropy random key>" --seed --sync-once
```

> Be sure to pass `--api-key` consistently. Without it, a new key is generated and written to SSM each time, invalidating the old key and forcing the frontend to be re-filled. For a long-term fixed value, use `export API_ACCESS_KEY="<key>"` and the script will read the environment variable automatically.

### About the API key

All HTTP API routes are validated for `x-api-key` by the Lambda authorizer (the key is stored in SSM, not committed). **In the current demo** both the frontend and backend defaults are fixed to `1234`, working out of the box with no need to fill it in manually on the "Settings" page. This is a **deliberate simplification for demo only** — production should switch to a high-entropy key (`openssl rand -hex 32`) + user-level authentication (Cognito/JWT/IAM), and never bake a shared key into the frontend static bundle.

### Frontend release

The frontend `web/` is a pure static Vite site; the build output is hosted on a private S3 and served over HTTPS by CloudFront(OAC). Releasing = build `web/dist` → upload to S3 → invalidate the CloudFront cache.

**Option 1: wrapper script (recommended, release frontend only without touching the backend)**

```bash
npm run aws:init -- --deploy-web --skip-deploy
```

**Option 2: manual commands** (take the bucket name / distribution ID from `sam list stack-outputs`; below are the currently deployed resources)

```bash
cd web
npm run build                                                          # produces web/dist
aws s3 sync dist "s3://campfire-finance-webbucket-6uac9tydm5q7" --delete
aws cloudfront create-invalidation --distribution-id E4CP61PEMW3KO --paths "/*"
```

After releasing, wait a minute or two for the cache invalidation to take effect, then open `WebUrl` (currently `https://d12yyb8xlbbkz6.cloudfront.net`). If the URL changes after redeployment, take it from `Outputs`.

## Common commands

| Scenario | Command |
|------|------|
| Full deploy (backend + frontend) | `npm run aws:init -- --deploy-web --api-key "<KEY>"` |
| Backend only | `npm run aws:init -- --api-key "<KEY>"` |
| Frontend only (instant release after UI changes) | `npm run aws:init -- --deploy-web --skip-deploy` |
| Type check | `npm run build` |
| Unit tests | `npm test` |
| Locally debug the sync pipeline (no AWS) | `npm run sync:local` |
| Load seed data | `npm run seed -- --table <stack-name>-CampfireFinance` |
| Check deployment outputs | `sam list stack-outputs --stack-name <stack-name>` |
| Tear down the whole resource set | `sam delete` |

`npm run` arguments must be separated by `--`. For more switches (`--cors-origin` / `--sync-schedule` / `--log-retention-days` / `--erp-source` / `--alarm-email`), see the Deploy section of [`doc/design.md`](doc/design.md).

## Reliability and production readiness

The task only asks for "modeling + query API + deploy + README"; here it delivers a complete slice across six Lambdas — sync / projection / archive / authentication / ops — and lands the key reliability invariants in code and IaC rather than only in docs.

**Correctness guarantees already in place:**

- **Three idempotency invariants**: projection uses `PutItem` by primary key + `last_modified_at` version guard (consistent results under re-delivery / SQS reordering / DLQ replay, deleted invoices don't come back); the cursor is forward-monotonic (conditional write rejects regression); the cursor is only promoted after all pages are successfully projected.
- **DynamoDB PITR**: all three tables have point-in-time recovery enabled, providing a safety net for accidental cursor deletion / lost file mapping.
- **Atomic cursor promotion**: page counts use DynamoDB atomic `ADD`, and promotion uses a conditional write to grab the lock, so concurrent projections don't lose increments and don't get stuck in `QUEUED` (fixes defect A listed in design.md).
- **Async sync failures have a dead-letter destination**: EventBridge async invocations that fully fail go to a dedicated SQS DLQ + alarm (fixes defect C).

**Evolution roadmap (located, with a fix in mind, not triggered at the current scale):**

| Priority | Gap | Direction |
|--------|------|----------|
| P0 | Environment isolation / multi-stage | Split dev/staging/prod, parameterize CORS / logs / frequency / concurrency per environment |
| P0 | CI/CD | GitHub Actions: PR runs build+test+validate, merge to main auto-deploys dev |
| P1 | API rate limiting / concurrency guardrails | HTTP API stage rate limiting + reserved concurrency on the write-side Lambda |
| P2 | Multi-tenancy / role-based authentication | Single key → Cognito/JWT/IAM, tenant isolation + audit-to-person + key rotation |
| P2 | Data contract / version governance | API carries `/v1/`, raw pages tagged with a schema version |
| P2 | Real ERP integration | Implement `HttpErpFetcher`: timeout / backoff / rate limiting / pagination robustness |

> See the "Reliability engineering" and "Production readiness roadmap" sections of [`doc/design.md`](doc/design.md) for the full capacity baseline, invariant code locations, defect analysis, and roadmap.

## Documentation

| Document | Contents |
|------|------|
| [`doc/design.md`](doc/design.md) | Full design: architecture, ERP sync pipeline, API contract, observability, key trade-offs, productionization advice |
| [`doc/data-model.md`](doc/data-model.md) | DynamoDB table design (PK/SK/GSI, sync cursor, precision trade-offs) |
| [`doc/project-structure.md`](doc/project-structure.md) | Full directory structure, runtime topology, boundary trade-offs |
| [`doc/compfire_erp_finance_api_mapping.md`](doc/compfire_erp_finance_api_mapping.md) | Campfire ERP interface and field mapping |
| [`doc/execution-plan.md`](doc/execution-plan.md) | Implementation roadmap and deliverable mapping |
