# Campfire Finance Invoice API

A minimal slice for integrating with Campfire ERP finance data: model suppliers and invoices
with DynamoDB, and expose a "query all invoices for a given `supplier_id`" endpoint via a single
Lambda + API Gateway HTTP API; plus an EventBridge-scheduled sync Lambda that incrementally feeds
ERP data into the tables and archives the ERP raw payloads to S3.
All resources are defined and deployed in one shot by AWS SAM.

> A pre-onboarding exercise; the focus is engineering judgment and coding habits, not feature stacking.

---

## What it does

A read-only query endpoint:

```
GET /invoices?supplier_id=SUP001
```

Returns all invoices for that supplier (JSON). When the supplier is not found or has no invoices,
it returns `200 + empty list` rather than 404 — an empty result is a normal business state.

Plus a **pipeline that gets data into the tables**: a scheduled sync Lambda incrementally pulls
suppliers and invoices from the ERP (currently a mock), first archives the ERP raw payloads to S3,
then asynchronously projects them into the business query table via SQS for the query endpoint to read.

## Architecture

```
Browser / curl
     │  GET /invoices?supplier_id=xxx
     ▼
API Gateway HTTP API ──► Query Lambda ───────────────► CampfireFinance (query projection)
        │                                                   ▲
        │ GET /files/{file_id}/download-url                 │ raw_file_id
        ▼                                                   │
    File Lambda ───────► FileMetadata ───────► S3 raw archive ◄─┘
                                                              ▲
EventBridge ──► Sync/Ingest Lambda ──► ErpFetcher ──► S3 + FileMetadata + SyncState
                                      │
                                      ▼
                               SQS Projection Queue ──► ProjectRaw Lambda ──► CampfireFinance
                                                        │
                                                        └──► SyncState page status
```

- **HTTP API** (not REST API): cheaper, faster, simpler to configure; this scenario does not need REST's advanced features.
- **Query Lambda**: single function, handler kept thin (parse input / call query / assemble response are separated), least-privilege IAM (read-only).
- **Sync Lambda (Ingest)**: EventBridge-scheduled, responsible only for incremental fetch, raw archiving, writing FileMetadata/SyncState, and enqueueing SQS.
- **Projection Lambda (ProjectRaw)**: SQS-triggered, maps supplier/invoice summaries from the S3 raw page and idempotently writes them into the business table.
- **File module**: `src/files/` is a shared module that uniformly manages `file_id -> S3 bucket/key` metadata and signed URLs.
- **DynamoDB**: three tables with separated responsibilities: the business query table, the file metadata table, and the sync state table; all `PAY_PER_REQUEST`.
- **Runtime**: Lambda `nodejs20.x` + arm64, SAM `BuildMethod: esbuild` compiles and bundles TypeScript directly.
- **SDK**: AWS SDK v3, `@aws-sdk/lib-dynamodb`'s `DynamoDBDocumentClient` (shared singleton, see `src/shared/dynamo.ts`).
- **Observability**: structured JSON logging, CloudWatch EMF business metrics, Lambda X-Ray tracing,
  CloudWatch Logs retention and basic alarms — all explicitly defined in code and the SAM template.

## ERP Data Sync (Sync)

The original query slice missed a key link: **how data gets into the tables**. Manual seeding can only
demonstrate; it does not reflect the engineering reality where "the ERP continuously produces data and
the query service needs to stay in sync." This pipeline fills that link, and it is also where
system-design trade-offs show.

**Design highlights:**

- **Abstract the data source**: the sync Lambda abstracts ERP access into an `ErpFetcher` interface. By default it injects
  `MockErpFetcher` (reads `src/sync-erp/erp_snapshot.json`); there is also a `RandomErpFetcher` that generates random suppliers/
  invoices/tombstones each round (switch with `--erp-source random` at deploy time, to verify incremental and projection behavior under changing data);
  the real implementation `HttpErpFetcher` is left as a skeleton comment. All three satisfy the same interface and are chosen by the composition root as needed.
  The problem statement explicitly says "no need to really integrate with Campfire," so this both meets the requirement and allows a non-invasive swap when a real API is connected later.
- **Incremental cursor**: the `SyncState` table stores a sync cursor (`sync_key=CURSOR#<entity>`, containing `last_successful_sync_at`).
  Each sync reads the cursor and uses `last_modified_at__gte` to incrementally page through, fetching only records changed since last time, avoiding a full rescan.
- **Raw archiving**: Ingest archives the raw response to S3 per ERP page, and writes file metadata into the separate `FileMetadata` table;
  supplier/invoice summaries only keep `raw_file_id` and never expose bucket/key.
- **Sync run status**: each scheduled task writes a separate `SyncState` table record, starting at `RUNNING`,
  becoming `QUEUED` once Ingest finishes enqueueing; once all pages of that run project successfully it turns `PROJECTED`,
  and if a page goes to the DLQ it stops at `PARTIAL_FAILED`; an Ingest failure itself is `FAILED`.
  ProjectRaw also writes a `PROJECTED` / `FAILED` status for each page.
- **Async projection**: a raw page enters SQS, and ProjectRaw reads the raw content from S3 then writes `CampfireFinance`.
  A single page failure affects only that page, and can be handled by SQS retry / DLQ.
- **Order-independent, replayable idempotent writes**: active projection and deleted projection go through the same standard SQS queue,
  and standard SQS **does not guarantee delivery order** — a late-arriving "active upsert" that directly overwrites would resurrect a deleted invoice.
  Therefore ProjectRaw writes `CampfireFinance` with a **`last_modified_at` version-guarded conditional write**
  (`ConditionExpression`): only when the incoming record's `last_modified_at >= the one stored in the table` does it overwrite,
  and stale writes are rejected as no-ops. This makes projection independent of SQS order, idempotent across duplicate deliveries, and a deleted invoice will not be resurrected.
- **Soft delete (tombstone)**: records deleted on the ERP side are pulled back via `include_deleted` and written as a tombstone marker
  (containing `last_modified_at`, which participates in the version guard above), rather than physically deleted, preserving an audit trail;
  the query endpoint filters out `is_deleted=true` records and does not return soft-deleted invoices to the caller.
- **Cursor advancement boundary (avoid data loss)**: the cursor **is not advanced at the moment of enqueueing**. If it were advanced on enqueue, and some page
  exhausted its SQS retries and went to the DLQ, the cursor would already have passed those records and the next round would not go back to the ERP, so data would be permanently missed.
  The correct approach: after enqueueing, Ingest only records the candidate cursor on `RUN#` and sets the status to `QUEUED`;
  only after all pages of that run are `PROJECTED` does it promote the candidate cursor to a real `CURSOR#`.
  Any page going to the DLQ → the cursor stays put, and the next round safely re-pulls from the ERP (replay-safe, thanks to the version guard above).
  The `CURSOR#` write itself is forward-monotonic (conditional write); a concurrent/out-of-order stale candidate cursor cannot roll it back.
- **Sync frequency**: controlled by the SAM parameter `SyncSchedule`, defaulting to `rate(1 hour)`.

After deployment you can manually invoke the sync function to trigger one sync for a demo (the function name is in the Outputs `SyncFunctionName`):

```bash
aws lambda invoke --function-name <SyncFunctionName> /dev/stdout
```

You can also debug the sync pipeline locally without depending on AWS. The script reuses the production Ingest + Projector logic,
only swapping DynamoDB/S3/SQS for local JSON/files/in-memory queue, making it easy to verify the cursor, enqueueing, projection, tombstones, logging, and metrics:

```bash
# Run one sync; the three local tables are written to .local/sync-state.json
# ERP raw pages are written to .local/raw/raw/erp/...
npm run sync:local

# Simulate an EventBridge schedule, running once every 10 seconds
npm run sync:local:watch -- --every 10
```

The first run archives 6 raw pages, delivers 6 local queue messages, projects 3 suppliers, 5 invoices,
and 1 tombstone, and writes the sync run + page statuses. The local script consumes the queue synchronously after `service.run()` to do the projection,
and the cursor is only promoted after all pages project successfully (consistent with production's "advance only after projection is confirmed");
the second run shows an incremental count of 0 because the cursor has already advanced. `.local/` is the local debug state directory and is added to `.gitignore`.

## DynamoDB data model

Three DynamoDB tables with separated responsibilities.

### CampfireFinance business query table

`CampfireFinance` uses a composite primary key `PK` + `SK` (both String). The supplier metadata and its invoices
are **co-located in the same partition**, so the core query degenerates into a single primary-key `Query`.

| Entity | PK | SK | Key attributes |
|------|----|----|---------|
| Supplier | `SUPPLIER#<supplier_id>` | `METADATA` | name, email, phone, tax_id |
| Invoice | `SUPPLIER#<supplier_id>` | `INVOICE#<issue_date>#<invoice_id>` | amount, currency, issue_date, status |

### FileMetadata file metadata table

| Primary key | Key attributes |
|------|---------|
| `file_id` | bucket, key, sha256, content_type, size_bytes, sync_run_id |

### SyncState sync state table

| Primary key `sync_key` | Purpose | Key attributes |
|-----------------|------|---------|
| `CURSOR#<entity>` | Sync cursor | last_successful_sync_at |
| `RUN#<sync_run_id>` | Scheduled task run record | status, cursor_from, cursor_to, counts, error |

Core query:

```
KeyConditionExpression:
    PK = "SUPPLIER#<supplier_id>" AND begins_with(SK, "INVOICE#")
```

The SK embeds a zero-padded `issue_date`, so invoices are naturally ordered by date, and it also
reserves zero-rework room for a future "query by date range." For the full design and GSI trade-offs see [`doc/data-model.md`](doc/data-model.md).

## API

**Request**

| Parameter | Location | Required | Description |
|------|------|------|------|
| `supplier_id` | query string | Yes | Supplier ID, e.g. `SUP001`; allows letters, digits, underscores, hyphens, up to 64 chars |
| `limit` | query string | No | Invoices per page, integer `[1, 100]`, default `25`; out of range or non-integer returns `400` |
| `cursor` | query string | No | The previous page's `next_cursor`, used to fetch the next page; not passed for the first page. An opaque token (internally the base64url encoding of DynamoDB's `LastEvaluatedKey`); an invalid cursor returns `400` |

> **Server-side pagination (real pagination, not in-memory slicing)**: a single request uses DynamoDB's native `Limit` to fetch only one page,
> and continues with `ExclusiveStartKey` / `LastEvaluatedKey`, never reading the entire supplier partition into Lambda memory.
> The cursor is opaque to the caller — the internal primary-key structure is wrapped in base64url, the caller should not parse or construct it, and only needs to pass
> `next_cursor` back as-is. `begins_with(SK, "INVOICE#")` is a key condition rather than a filter,
> so `Limit` counts invoice rows precisely and is not diluted by the `METADATA` row.

**Response**

| Status code | Scenario | body |
|--------|------|------|
| `200` | Query succeeded (including empty results) | `{ supplier_id, count, invoices: [...], next_cursor }` |
| `400` | Missing/invalid `supplier_id`, invalid `limit`, invalid `cursor` | `{ error }` |
| `500` | Unexpected server-side exception | `{ error }` (does not leak internal details) |

> `count` is the number of invoices on **this page**, not the total — server-side pagination does not precompute a total (avoiding an extra full table scan).
> `next_cursor` is an opaque string indicating "there is a next page"; `null` means "the last page has been reached."

All HTTP API routes require a uniform access key:

```
x-api-key: <ApiAccessKey>
```

Internal traceability endpoint:

```
GET /files/{file_id}/download-url
```

The HTTP API has a default Lambda authorizer attached: a request must carry the `x-api-key` header, and only when its value matches the
`ApiAccessKey` written to SSM at deploy time is it allowed; missing or mismatched returns `401`. In production this should be replaced with user-level
authentication such as Cognito/JWT/IAM; here a uniform high-entropy key is used to first lock down invoice queries, the ops endpoints, and raw downloads.

Returns a short-lived S3 presigned URL:

```json
{
  "file_id": "raw_20260609T055723495Z_invoices_0001",
  "expires_in_seconds": 300,
  "url": "https://..."
}
```

Ops console sync-record endpoints:

```
GET /sync-runs
GET /sync-runs/{sync_run_id}/raw-files
GET /app-logs        # Live passthrough to CloudWatch Logs Insights, no secondary storage
```

When the frontend clicks "raw data" for a run in the "Scheduled task run records," it first calls
`/sync-runs/{sync_run_id}/raw-files` to list the raw pages archived by that sync; after clicking "download" it then calls
`/files/{file_id}/download-url` to get the S3 presigned URL. In a remote environment the frontend needs to enter, on the "Settings" page,
the API access key generated/passed in by the deploy script; the key is no longer compiled into the Vite static build.

Success response example:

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

Fetch the next page: pass the previous page's `next_cursor` back as `cursor` (when `next_cursor=null` it is the last page, no further request needed):

```
GET /invoices?supplier_id=SUP001&limit=25&cursor=<previous page's next_cursor>
```

> `amount` is a **string**: JS has no `Decimal` type, and `DynamoDBDocumentClient` by default decodes Number
> into a JS `number` (IEEE-754 double-precision float), which loses precision. So amounts are changed to **store as a String attribute and
> output as String**, never passing through a float end to end. Consumers that need numeric computation must parse it themselves (`parseFloat` /
> a decimal library). The frontend contract is unchanged (`amount` is still a string). This is a deliberate precision-first trade-off.

**Live endpoint** (deployed, us-east-1)

```bash
# API (all routes require the x-api-key header)
curl -H "x-api-key: <ApiAccessKey>" \
  "https://s1jexjtswb.execute-api.us-east-1.amazonaws.com/invoices?supplier_id=SUP001"

# Frontend (private S3 + CloudFront)
https://d12yyb8xlbbkz6.cloudfront.net
```

> `<ApiAccessKey>` is the high-entropy key passed in at deploy time, stored in SSM, not committed; the frontend enters the same key on the "Settings" page.
> If the address changes after a redeploy, take the latest value from the `Outputs` `ApiBaseUrl` / `WebUrl`
> (or `sam list stack-outputs --stack-name campfire-finance`).

## Deploy

Prerequisites: [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html)
and Node.js 20 are installed, and AWS credentials are configured (`aws configure`). `samconfig.toml` already has the stack name,
region, and other parameters preset, so the first deploy does not need `--guided`.

```bash
# 1. Install dependencies (build-time deps such as esbuild)
npm install

# 2. Initialize AWS resources in one shot and write the remote API into the frontend config
npm run aws:init -- --seed --sync-once
```

CORS allows `http://localhost:5173` by default (local Vite dev). When deploying to production, override via a parameter:

```bash
npm run aws:init -- --cors-origin https://your-frontend.example
```

The sync frequency can also be overridden via a parameter:

```bash
npm run aws:init -- --sync-schedule "rate(15 minutes)"
```

Log retention days can also be overridden, to avoid unbounded CloudWatch Logs growth:

```bash
npm run aws:init -- --log-retention-days 7
```

The sync data source can be switched between `mock` (reads the local seed snapshot, default) and `random` (generates random suppliers/invoices/tombstones each round):

```bash
npm run aws:init -- --erp-source random --sync-once
```

The init script does the following:

- Checks that `node` / `npm` / `aws` / `sam` are available.
- Installs root and `web/` dependencies.
- Generates or uses `--api-key`, passing it to SAM's `ApiAccessKey` parameter.
- Optionally uses `--alarm-email` to create an email subscription for the CloudWatch alarm.
- Optionally uses `--erp-source random` to switch the sync Lambda's data source to the random generator (default `mock` reads seed).
- `sam build` + `sam deploy`.
- Reads stack outputs such as `ApiBaseUrl` / `TableName` / `SyncFunctionName`.
- Writes `web/.env.local`:

```bash
VITE_API_BASE_URL=https://<api-id>.execute-api.<region>.amazonaws.com
```

- `--seed` loads `seed/seed_data.json` into the remote DynamoDB business table.
- `--sync-once` manually invokes the sync Lambda once.

If the AWS resources already exist and you only want to refresh the frontend's remote API config:

```bash
npm run aws:init -- --skip-deploy
```

All HTTP API routes go through Lambda authorizer authentication, and a high-entropy random key must be passed in at deploy time; the template writes it into
SSM, and at runtime the authorizer reads it and compares it against the request header `x-api-key` (see Security below):

```bash
sam deploy --parameter-overrides ApiAccessKey="$(openssl rand -hex 32)"
```

### Deploy the frontend to S3 + CloudFront (optional)

`web/` is a pure static Vite site, and the build output can be hosted on S3 + CloudFront. The template already declares
**a private `WebBucket` + CloudFront(OAC) `WebDistribution`**: the bucket is fully private (no public read,
no static website hosting), and only that distribution can read it via OAC; HTTPS, CDN caching, and the SPA routing fallback
(403/404 → `index.html`) are all handled by CloudFront. The CloudFront domain is automatically added to the HTTP API's
CORS allowed origins, so browser requests are not blocked.

Note that `VITE_API_BASE_URL` is injected at **build time**, so you must get the stack outputs before building:

```bash
# 1. After deploy, get the outputs (including ApiBaseUrl / WebBucketName / WebDistributionId / WebUrl)
sam list stack-outputs --stack-name <stack-name>

# 2. Build the frontend with the real API URL (write it into web/.env.production or pass it as an env var)
cd web
echo "VITE_API_BASE_URL=https://<api-id>.execute-api.<region>.amazonaws.com" > .env.production
npm run build               # produces web/dist

# 3. Sync to S3 and invalidate the old CloudFront cache
aws s3 sync dist "s3://<WebBucketName>" --delete
aws cloudfront create-invalidation --distribution-id <WebDistributionId> --paths "/*"

# 4. Open the WebUrl from the outputs in a browser (https://xxx.cloudfront.net)
```

> Creating a CloudFront distribution for the first time takes a dozen or so minutes to be fully ready. If you change the API URL you must re-run
> `npm run build` and then sync — the address in the old bundle is hardcoded at build time.

## Seed data

The problem statement says manual insertion is fine. Here we additionally provide an idempotent script to make the seed reproducible and reloadable in one shot:

```bash
# The table name is taken from --table or the TABLE_NAME env var
npm run seed -- --table <stack-name>-CampfireFinance
```

For the data see [`seed/seed_data.json`](seed/seed_data.json): 3 suppliers (including one with no invoices,
to demonstrate the empty-result state), with invoices across multiple currencies / statuses / dates.
[`src/sync-erp/erp_snapshot.json`](src/sync-erp/erp_snapshot.json) is the mock ERP snapshot (including active and deleted
records), read by the sync Lambda's `MockErpFetcher`.

Verify:

```bash
curl "<API_URL>/invoices?supplier_id=SUP001"
```

## Test

```bash
npm install
# Type check (tsc --noEmit)
npm run build
# Unit tests (vitest run)
npm test
# Local sync pipeline debugging (no AWS dependency)
npm run sync:local
```

Tests use **vitest + aws-sdk-client-mock** (mocking AWS SDK v3 calls, no real cloud, CI-friendly),
47 tests in total, covering the four query layers + the sync skeleton + file-download authentication:

- **Transform layer** (serializers): String amount precision preservation, missing-field tolerance.
- **Service layer** (service): missing / blank / invalid `supplier_id` throws `ValidationError`, empty result is a normal state,
  tombstone filtering, orchestrating the persistence layer + transform layer (using an injected fake repository, no AWS dependency).
- **Persistence layer** (repository): mock `QueryCommand`, verifying the primary-key Query, `begins_with` filtering out
  `METADATA`, supplier isolation, and pagination.
- **Interface layer** (handler): end-to-end coverage of 200 normal, missing-param 400, empty-result 200, exception 500 not leaking details.
- **Sync pipeline** (sync-erp / project-raw): `MockErpFetcher` incremental fetch, raw page archiving,
  SQS delivery, local projection, idempotent upsert, tombstone, page status recording.
- **HTTP API authentication** (authorizer): x-api-key match allows, mismatch denies, header name case-insensitive,
  SSM read failure fail-closed denies (without throwing).

## Observability

This exercise does not just make the pipeline "run"; it also adds minimal troubleshooting capability:

- **Structured logging**: `src/shared/logger.ts` uniformly outputs JSON. Query logs include `service`, `request_id`,
  `supplier_id`, `status_code`, `invoice_count`, `duration_ms`, `error_type`, and other fields;
  sync logs include `cursor_from`, `cursor_to`, `suppliers_upserted`, `invoices_upserted`,
  `invoices_deleted`, `raw_files_archived`, `pages_queued`, `sync_run_id`, `duration_ms`;
  projection logs include `raw_file_id`, `entity`, `record_count`, and failed-page info.
- **Business metrics**: `src/shared/metrics.ts` outputs CloudWatch EMF. Query metrics include
  `GetInvoicesSuccess`, `GetInvoicesValidationError`, `GetInvoicesServerError`,
  `GetInvoicesEmptyResult`, `InvoicesReturned`, `GetInvoicesDurationMs`; sync metrics include
  `SyncSuccess`, `SyncFailure`, `RawFilesArchived`, `PagesQueued`, `ProjectionSuccess`,
  `ProjectionFailure`, `RecordsProjected`, `SyncDurationMs`. The namespace is controlled by `METRICS_NAMESPACE`, defaulting to `CampfireFinance`.
- **Run status**: scheduled-task run/page status goes into the `SyncState` table, suitable for a traceable view in an admin console.
  Ordinary application logs only go to CloudWatch and are no longer copied into DynamoDB, avoiding turning the logging system into a business-database burden.
- **Tracing**: SAM enables `Tracing: Active` for Lambdas, so you can see Lambda and AWS SDK call latency in X-Ray.
- **Log retention**: SAM explicitly creates the Lambda LogGroup, retaining 14 days by default, overridable via `LogRetentionDays`.
- **Basic alarms**: SAM defines query Lambda `Errors` / `Duration`, sync Lambda `Errors` /
  `Throttles`, projection Lambda `Errors`, and projection DLQ visible-messages alarms, all wired to an SNS topic.
  You can create an email subscription via `AlarmNotificationEmail` / `--alarm-email`; production can further connect Slack or PagerDuty.

The basic path for troubleshooting a `500`:

```text
1. Search structured logs in CloudWatch Logs by request_id or supplier_id
2. Check whether CampfireFinance / GetInvoicesServerError is rising
3. Check whether the Lambda Errors / Duration alarms have fired
4. Go into the X-Ray trace to see whether latency is concentrated in the Lambda logic or the DynamoDB call
```

## Key design decisions

**1. The business query table internally uses a co-located partition design.**

The only query access pattern is "query all invoices by `supplier_id`." Placing the supplier and its invoices in the same partition
of the business table (sharing the `PK`) degenerates this query into a single primary-key `Query` — no join, no GSI,
the most efficient read. This is the standard DynamoDB practice of "access-pattern-driven modeling": first determine the queries to support,
then make the table structure fit them, rather than copying the relational "one entity, one table."

"Not adding a GSI" is also a deliberate decision: before a second access pattern appears, adding a GSI only brings extra write amplification
and cost. In the future, if "reverse lookup by invoice number" or "cross-supplier query by date" is needed, add the corresponding GSI then — the approach and
hot-partition trade-offs are written out clearly in `doc/data-model.md`.

**2. The sync pipeline abstracts the data source into an interface.**

The original slice only did "query" and did not answer "how does the data come in." Now the pipeline is split into Ingest and Projection:
Ingest only guarantees the ERP raw page lands in S3 and is enqueued; ProjectRaw is responsible for projecting the raw page into the query model.
This way mapping failures can be retried per page, and can also be replayed from S3 raw.

**3. Amount is stored as String rather than Number.**

JS has no `Decimal`, and floats introduce IEEE-754 errors. Financial amounts go through String end to end, precision first.

**4. Observability lives in the code and IaC, not just in docs.**

Logging, metrics, tracing, log retention, and basic alarms are all landed in `src/shared/*` and `template.yaml`.
This way troubleshooting is not done by temporarily adding `console.log`, but every request and every sync has searchable context, business counts, and platform alarms.

**5. Raw archiving is decoupled from online queries.**

The supplier/invoice in DynamoDB is a query-oriented summary model, while the raw page in S3 is the ERP original. The business item
only keeps `raw_file_id`; the real bucket/key, hash, content-type, size, and owning sync run are stored in the `FileMetadata`
metadata. When the frontend needs to trace, it gets a short-lived signed URL via `/files/{file_id}/download-url`, rather than touching the S3 path directly.

## Reliability engineering (exceptions / rate limiting / retry / idempotency)

"Pulling data from the ERP" looks like one line of `fetch`, but what really decides whether it can ship is the failure path. This section, verified against the code
(not applying a generic template), clarifies three things: **which invariants are already landed, which are intentionally left as skeletons, and which known defects
remain to be filled**. First the capacity baseline, then the invariants, and finally an honest list of the two real defects I found in the code.

### 0. Capacity and latency baseline (quantify first, then discuss bottlenecks)

"System design" without an order of magnitude is empty talk. Here is a set of measured/estimated anchors at the **current scale**, against which all subsequent
"enough / not enough" judgments are made:

| Dimension | Current (seed/mock) | Per-sync budget | Magnitude that triggers rework |
|------|-------------------|--------------|----------------|
| Number of suppliers | 3 | — | — |
| Number of invoices | ~5 + 1 tombstone | — | Queries are already server-side paginated (`limit`+cursor); even >1k invoices for one supplier only fetches one page |
| Raw pages per round | 6 (`PAGE_SIZE=2`) | 6 S3 PUTs + 6 SQS | Pages per round ×(projection time) approaching 15 min (see bottleneck #3) |
| Query latency | A single primary-key `Query`, p99 expected <50ms (single-digit items) | — | Tens of thousands of items in one partition + high read QPS (see bottleneck #2/#5) |
| Sync period | `rate(1 hour)` (adjustable) | Lambda cap 15 min | A single round >15 min or not finishing within the period (see defect A) |
| Projection SQS | `BatchSize=5`, `VisibilityTimeout=120s`, `maxReceiveCount=3` → DLQ | A single page is delivered at most 3 times | — |
| Cost | PAY_PER_REQUEST + Lambda, essentially zero cost within the month (Free Tier) | — | When read QPS stays high, on-demand billing gets expensive; switch to provisioned or add caching |

> The numbers are mostly **estimates and configuration facts** (page count and SQS parameters come from `template.yaml`/`fetcher.ts`),
> and latency is marked "expected" rather than load-test results — the true values must be measured after deployment with X-Ray / CloudWatch; what is given here is a
> design-time order-of-magnitude judgment.

### 1. Three correctness invariants already landed (verified against the code)

The safety of the whole pipeline rests on three invariants, each of which can be pointed to a specific location in the code:

1. **Projection idempotency** (`sync-erp/repository.ts:264` `putFinanceItemVersioned`): writing `CampfireFinance`
   uses `PutItem` overwrite by primary key (not an accumulating `UpdateItem`), with `ConditionExpression:
   attribute_not_exists(PK) OR last_modified_at <= :lma`. Stale/out-of-order/duplicate writes are
   rejected by `ConditionalCheckFailedException` as no-ops. → message redelivery, SQS reordering, and DLQ replay all converge to a consistent final state.
2. **Deleted invoices do not resurrect**: active projection and tombstone go through the same standard SQS (unordered), but the version guard makes
   a "late-arriving stale active upsert" unable to overwrite a "newer tombstone" — a smaller `last_modified_at` is rejected outright.
3. **Cursor forward-monotonicity** (`repository.ts:75` `setCursor`): the `CURSOR#` write also carries the
   `last_successful_sync_at <= :v` condition, so a concurrent run writing back a stale candidate cursor is rejected; the cursor only goes up, never down.

These three together give a strong guarantee: **no matter how the fetch/projection side times out, retries, reorders, or fails an entire round, the worst case
is only "the next round re-pulls from the same cursor," with no data loss and no dirty data left behind.** This is also the basis for downgrading fetch fault tolerance below to
an "optimization item" rather than a "correctness prerequisite."

### 2. Fetch-side fault tolerance (currently a skeleton; must be filled when integrating Campfire)

The real `HttpErpFetcher` is the commented skeleton at the tail of `fetcher.ts` (the problem statement explicitly does not require a real integration), so the following
is **not yet written into the code**; here the approach is nailed down to avoid casually `fetch`-ing later:

- **Timeout**: attach an `AbortController` (e.g. 10s) per request, so a single slow request does not drag down the 15-min Lambda budget.
- **Retry + backoff**: do limited exponential backoff for `429`/`5xx`/network jitter (e.g. 3 times, base 200ms + full jitter);
  `4xx` (except 429) is an error in the request itself, **do not retry**, throw directly to let this round's run be `FAILED` and the cursor stay put.
- **Rate limiting**: prefer reading the `Retry-After` header of a `429` and sleeping accordingly; otherwise back off. On the proactive side, add a client-side token bucket,
  so you do not hammer the ERP into outage and trigger harsher rate limiting.
- **Pagination robustness**: follow Campfire's `next` absolute URL to page (the skeleton already demonstrates this), do not hand-build offsets; set a max page count for a
  `next` loop.
- **Credentials**: the API key goes through SSM SecureString read at runtime, not in env plaintext (same policy as the authorizer).

A mid-fetch failure is already absorbed by design: any step in Ingest throwing → the `app.ts:85` catch writes run=`FAILED` and
**does not advance the cursor**; raw pages already landed in S3 are just harmless redundancy (identifiable/cleanable by the same `run_id` prefix), and the business table
stays clean thanks to projection idempotency.

---

## Production considerations

Deliberate simplifications were made within the scope of the exercise, and should be filled in for production:

- **Authentication**: all HTTP API routes already validate `x-api-key` via the default Lambda authorizer (the key is stored in SSM).
  This first completes the public-internet lockdown; true production still recommends replacing it with Cognito/JWT/IAM, with authorization by user, tenant, and role.
- **Real ERP integration**: replace `MockErpFetcher` with `HttpErpFetcher` to integrate with Campfire's real API
  (mapping in `doc/compfire_erp_finance_api_mapping.md`).
- **Credential management**: the real API key should go in SSM Parameter Store / Secrets Manager, not in env plaintext.
- **Sync reliability**: configure failure alarms and a DLQ (dead-letter queue) for the sync function, so failures can be redelivered and observed.
- **Per-entity cursors**: suppliers and invoices each maintain their own sync cursor, not blocking each other.
- **Pagination**: the query endpoint already does server-side pagination (`limit` + an opaque `cursor`, with `next_cursor` returned in the response); a single page is fetched directly by
  DynamoDB's native `Limit` and continued via `LastEvaluatedKey`, not fetched fully and sliced in memory; the frontend continues with "load more."
  Production can additionally add a default sort-direction switch on top of this, or sign the cursor token to prevent tampering.
- **Alarm notifications**: the current CloudWatch Alarm already points to an SNS topic; production should connect that topic to the on-call notification chain.
- **Raw access control**: the signed-URL endpoint is already locked down by the HTTP API's default authorizer; production can further tighten it to internal audit/admin,
  log access audits, shorten the URL validity, and rotate the key.
- **GSI**: the ops endpoints already added dedicated GSIs for the run list, log view, and raw file list; add more as needed when new access patterns appear in the future.
- **CORS**: tighten to the real frontend domain, do not use `*`.

---

## Production Readiness Roadmap

The problem statement only asks for "modeling + one query endpoint + deployment + README," and this project has gone well beyond that, delivering a complete six-Lambda slice of sync /
projection / archiving / authentication / ops. This section raises the perspective to "**what is still missing to truly grow into a production service**,"
honestly tiered into "already landed vs roadmap" — what is done can be pointed to a specific location in the code/template, and what is not done has clearly marked trigger conditions and fixes,
without disguising plans as finished products.

### Already landed (this round's hardening)

| Item | Landing location | Description |
|----|----------|------|
| **DynamoDB PITR** | `PointInTimeRecoverySpecification` on all three tables in `template.yaml` | The business table / file metadata table / sync state table all have point-in-time recovery enabled (any second within 35 days). Accidental cursor deletion or loss of the `file_id→S3` mapping can be recovered, with no extra read/write cost under on-demand billing |
| **Defect A fix: cursor promotion made atomic** | `src/sync-erp/repository.ts` `addRunPageCounts` / `applyRunCompletion` | Page counting changed from read-modify-write to a DynamoDB atomic `ADD` (`UpdateItem` + `ALL_NEW`); page status writes use `ALL_OLD` to get the old status, guaranteeing idempotent non-duplicate counting; cursor promotion uses a `cursor_promoted` conditional write to grab the lock, succeeding globally only once. Concurrent projections no longer lose increments or get stuck in `QUEUED` |
| **Defect C fix: a dead-letter destination for async sync failures** | `template.yaml` `SyncErpFunction.EventInvokeConfig` + `SyncErpAsyncDeadLetterQueue` | Events that completely fail an EventBridge async invocation are delivered to a dedicated SQS DLQ, and `SyncErpAsyncDlqAlarm` is wired to the SNS alarm, so platform-level failures are observable and replayable |

> The above changes have all passed `npm run build`, `npm test` (including the new atomic-counting / idempotent-redelivery tests),
> `sam validate`, and local `npm run sync:local` (the second run has an incremental count of 0, verifying the cursor is correctly promoted).

### Roadmap (located, with a fix, not triggered at the current scale)

Sorted by "what should be done first," each item gives **why not now** and **how to do it**:

| Priority | Gap | Why not now | Direction of rework |
|--------|------|----------------|----------|
| P0 | **Environment isolation / multi-stage** | A single stack is enough for the exercise demo; the default CORS `localhost` mixed into the production config is a sign | Split dev/staging/prod into three stacks, overriding CORS / log retention / sync frequency / concurrency limit per environment via SAM `Parameters` + `Mappings`; split `samconfig.toml` into profiles |
| P0 | **CI/CD pipeline** | 47+ tests and `sam validate` are currently run manually | GitHub Actions: PR triggers `npm ci → build → test → sam validate`, and after merging to main `sam deploy` to dev; prod needs a manual approval gate |
| P1 | **API rate limiting / concurrency guardrails** | Currently a single key, low traffic, only Throttles alarms | HTTP API stage-level `RouteSettings` (burst/rate limit); add reserved concurrency to write-side Lambdas, to prevent a single key's abuse from maxing out account concurrency and blowing up the on-demand bill |
| P1 | **Defect B: poison-pill page ops channel** | DLQ retains 14 days + visible-message alarm forces manual intervention | Configure DLQ redrive replay + a runbook; for a page that is "confirmed skippable," provide an explicit skip (mark it processed, allow the cursor to pass), decoupling "no data loss" from "no infinite blocking" |
| P2 | **Multi-tenant / role-based auth** | A single shared high-entropy key first locks down the public internet | Switch to Cognito/JWT/IAM, isolating partitions per tenant, auditing to the individual, and rotating keys; see bottleneck #9 |
| P2 | **Data contract / version governance** | A single consumer, stable fields | API routes carry `/v1/`; raw page archives stamp a schema version, so the projection layer fails explicitly rather than silently misaligning when ERP fields change |
| P2 | **Real ERP integration** | The problem statement explicitly says "no need for a real integration" | Implement `HttpErpFetcher` (the skeleton at the tail of `fetcher.ts`): timeout / backoff retry / rate limiting / pagination robustness, with the API key going through SSM SecureString, injected at the composition root, leaving the other layers untouched |

> The trade-off tone is unchanged: the foundation does not need to be torn down for any of this rework — environment isolation is parameterization, CI is adding a pipeline,
> rate limiting is layering on stage config, defect B is adding an ops channel, multi-tenant is swapping the authorizer, and version governance is adding a stamp.
> All are "incrementally added on the existing structure," with not a single one requiring a change to the main pipeline.

---

## Project layout

```
.
├── package.json           # type:module; scripts: build(tsc --noEmit)/test(vitest run)/seed(tsx)
├── tsconfig.json
├── template.yaml          # SAM: six Lambdas + HTTP API + DynamoDB tables + S3 + SQS + EventBridge + SSM
├── samconfig.toml
├── src/
│   ├── shared/dynamo.ts   # Shared DynamoDBDocumentClient singleton factory
│   ├── shared/http.ts     # Shared jsonResponse: unified JSON HTTP response assembly
│   ├── shared/logger.ts   # Structured JSON logging
│   ├── shared/metrics.ts  # CloudWatch EMF business metrics
│   ├── files/             # Shared file module: file_id metadata, S3 raw archiving, presigned URL
│   │   ├── app.ts         # GET /files/{file_id}/download-url
│   │   ├── service.ts     # FileService: archive raw JSON / generate download URL
│   │   ├── repository.ts  # FileMetadata table read/write
│   │   ├── object-store.ts# S3 putObject / getSignedUrl
│   │   ├── ids.ts
│   │   └── types.ts
│   ├── get-invoices/      # Query Lambda four layers, unidirectional dependency: app → service → repository/serializers
│   ├── sync-erp/          # Sync Lambda (EventBridge scheduled)
│   │   ├── app.ts         # handler, composition root, picks fetcher by ERP_SOURCE (default Mock)
│   │   ├── fetcher.ts     # ErpFetcher interface + MockErpFetcher; HttpErpFetcher skeleton comment
│   │   ├── random-fetcher.ts # RandomErpFetcher: generates random suppliers/invoices/tombstones (ERP_SOURCE=random)
│   │   ├── service.ts     # SyncService: read cursor → incremental fetch → idempotent upsert → tombstone → advance cursor
│   │   └── repository.ts  # SyncRepository: cursor read/write + upsert/tombstone
│   ├── project-raw/       # SQS projection Lambda: raw page -> Finance query model
│   │   ├── app.ts
│   │   ├── queue.ts
│   │   ├── service.ts
│   │   └── types.ts
│   ├── authorizer/        # Authorizer Lambda: uniformly validates HTTP API x-api-key (compared against the SSM parameter)
│   │   └── app.ts
│   └── ops/               # Ops Lambda: read-only exposure of /sync-runs, /sync-runs/{id}/raw-files, /app-logs
│       └── app.ts
├── seed/
│   └── seed_data.json     # Seed data for query demos
├── src/sync-erp/erp_snapshot.json  # mock ERP snapshot (active + deleted), shared by MockErpFetcher and the local web mock
├── scripts/seed.ts        # Idempotent write script (BatchWriteCommand)
├── scripts/sync-local.ts  # Local JSON repository for debugging the sync pipeline / schedule simulation
├── doc/data-model.md      # Table design doc (PK/SK/GSI trade-offs)
├── tests/
│   ├── get-invoices.test.ts  # Query four-layer unit tests (vitest + aws-sdk-client-mock)
│   ├── sync-erp.test.ts      # Sync pipeline tests
│   └── authorizer.test.ts    # HTTP API authorizer tests
└── web/                   # Frontend demo (optional, see below)
```

> `web/` is an optional demo tool, only run locally with `npm run dev` when time permits, **not the main deliverable**.
> The backend API is the core deliverable (the frontend contract is unchanged, `amount` is still a string).
