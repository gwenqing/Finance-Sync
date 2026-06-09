# Execution Plan

> Campfire ERP financial data query service —— implementation roadmap for the pre-onboarding exercise.
> For the accompanying conventions see the root `CLAUDE.md`; this file focuses on "what order to do things in, what each step does, and what counts as done".

---

## 1. Goal breakdown

The task's four deliverables + one optional frontend + one data sync pipeline:

| Deliverable | Task requirement | Corresponding artifact |
|--------|----------|----------|
| Data modeling | DynamoDB covering suppliers / invoices, supporting "query all invoices by supplier_id" | `doc/data-model.md` + the three table definitions in `template.yaml` |
| Lambda query function | Node.js + TS, accepts `supplier_id`, queries the table and returns JSON | `src/get-invoices/app.ts` |
| API Gateway + deployment | HTTP API `GET /invoices?supplier_id=xxx`, one-click SAM deployment | `template.yaml` + `samconfig.toml` |
| README | Deployment steps, table structure, key design choices | `README.md` |
| ERP sync pipeline | Periodically pull ERP, archive raw pages, deliver to projection queue | `src/sync-erp/` + EventBridge + SQS |
| Projection pipeline | Generate the business query model from raw pages | `src/project-raw/` + SQS trigger |
| Raw archive pipeline | Archive ERP raw pages to S3, the business table only stores file_id | `src/files/` + S3 bucket + `FileMetadata` table |
| Frontend (optional bonus) | A page demonstrating the query interface | `web/` (React + Vite + TS) |

Core constraints: Node.js 20 + TypeScript, Lambda (`nodejs20.x` + arm64), DynamoDB (Free Tier),
HTTP API, AWS SAM (`BuildMethod: esbuild` to compile and bundle TS).

---

## 2. Code structure review

The overall structure is clear, with separated responsibilities, conforming to SAM project conventions. Key points:

- **Backend functions**: `src/get-invoices/` holds the query function (four layers), `src/sync-erp/` holds the Ingest function;
  `src/project-raw/` holds the SQS projection function;
  `src/files/` holds the shared file module and download URL function;
  `src/authorizer/` holds the HTTP API request authorizer (validates the `x-api-key` of the `/files` route);
  `src/ops/` holds the read-only ops function (exposes sync run/page status/raw files for the frontend ops console to view);
  the shared `DynamoDBDocumentClient` singleton is lifted into `src/shared/dynamo.ts` to avoid creating connections repeatedly.
- **Shared governance modules**: `src/shared/logger.ts` unifies structured logging, `src/shared/metrics.ts` unifies
  CloudWatch EMF business metrics, avoiding observability logic being scattered across business code.
- **Single source of IaC**: `template.yaml` is the only place resources are declared; table names are injected into Lambda via the `TABLE_NAME` environment variable, not hardcoded.
- **Decoupling seed from runtime**: `seed/seed_data.json` stores query demo data; `src/sync-erp/erp_snapshot.json` is the single source of truth for the mock ERP
  snapshot (imported by fetcher.ts); `scripts/seed.ts` is responsible for writing; run once after deployment, not in the runtime path.
- **Test isolation**: `tests/` uses aws-sdk-client-mock to intercept AWS SDK v3 calls, not depending on real AWS, CI-friendly.
- **Frontend independence**: `web/` is a self-contained subproject that gets the API address via an environment variable, with zero code coupling to the backend, and can be built independently.
- **Unified paths**: the data model docs live in `doc/` (reusing the directory the task already has), not creating a separate `docs/`.

Potential risk points (focus during implementation):

1. **Amount precision**: JS has no `Decimal`; `DynamoDBDocumentClient` decoding a Number into a JS `number` loses precision ——
   amounts use **String storage + String output** end-to-end, never going through floating point.
2. **CORS**: the frontend goes through a browser, the HTTP API must configure `CorsConfiguration`, otherwise it is blocked.
3. **Empty result semantics**: when nothing is found, return `200 + []`, not 404.
4. **Least privilege**: the query Lambda only reads the business table; the Ingest Lambda only writes raw/metadata/state/queue;
   the ProjectRaw Lambda consumes SQS, reads S3 raw, and writes the business projection and page status; none use `dynamodb:*`.
5. **Sync idempotency and cursor advancement**: upserts must be idempotent and only advance the cursor after everything succeeds, avoiding missed data.
6. **Observability**: requests, syncs, errors, latency, and sync counts must all have structured logging and metrics, and on the SAM side there must be
   tracing, log retention, and basic alarms.

---

## 3. Task dependency graph

```
#1 Data modeling ─┬──> #2 SAM template ──┬──> #8 Frontend demo ──> #6 README
                  ├──> #3 Query Lambda ──┤                          ↑
                  │         └──> #5 Unit tests                      │
                  ├──> #4 seed data                                 │
                  ├──> #9 Ingest Lambda ──> #11 ProjectRaw ─────────┤
                  └──> #10 File module ──────> #9/#8                │
                                                                    │
#2,#3,#4,#5,#8,#9 ───────────> #7 Local verification & deploy ─────┘
```

Critical path: **#1 → #2/#3 → #8 → #6**, and **#1 → #2/#3/#4/#5/#9 → #7**.
#1 (modeling) is the prerequisite for everything and must be finalized first.

---

## 4. Step-by-step execution

### Step 1 · Design the data model (Task #1)
- Produce `doc/data-model.md`: table names, PK/SK design, attribute list, access patterns, why no GSI is needed, and the GSI plan for future expansion.
- Table design:
  - `CampfireFinance` business table:
  - Supplier: `PK=SUPPLIER#<id>`, `SK=METADATA`
  - Invoice: `PK=SUPPLIER#<id>`, `SK=INVOICE#<issue_date>#<invoice_id>`
  - `SyncState` sync state table:
  - Sync cursor: `sync_key=CURSOR#<entity>`, with `last_successful_sync_at`
  - Sync run: `sync_key=RUN#<run_id>`, with RUNNING/SUCCESS/FAILED and counts
  - `FileMetadata` file metadata table:
  - File metadata: `file_id=<file_id>`, with S3 bucket/key/hash/size
- Core query: `Query(PK=SUPPLIER#<id> AND begins_with(SK,"INVOICE#"))`, fetching everything at once.
- **Done criteria**: the doc lets a reviewer understand "why it is modeled this way, how the query lands, and what the tradeoffs are".

### Step 2 · SAM template (Task #2, depends on #1)
- `template.yaml` declares: three DynamoDB tables (all `PAY_PER_REQUEST`), the query Lambda (`nodejs20.x`+arm64,
  `BuildMethod: esbuild`, `TABLE_NAME` environment variable, `DynamoDBReadPolicy` least privilege),
  the sync Lambda (same runtime, `DynamoDBCrudPolicy`, EventBridge scheduled trigger, frequency controlled by the `SyncSchedule` parameter),
  the SQS projection queue + DLQ, the ProjectRaw Lambda (SQS-triggered, reads raw S3, writes the business table and page status),
  the HTTP API (`GET /invoices`, `GET /files/{file_id}/download-url` routes + `CorsConfiguration`),
  the S3 raw archive bucket (encrypted, public access blocked, lifecycle).
- `Outputs` exports the API URL, table names, and `SyncFunctionName`.
- **Done criteria**: `sam validate` passes; resources, permissions, routes, CORS, schedule, and outputs are all complete.

### Step 3 · Query Lambda (Task #3, depends on #1)
- `src/get-invoices/` (four layers): `app.ts` parses `APIGatewayProxyEventV2` → `service.ts` validates `supplier_id`
  → `repository.ts` queries the table with `QueryCommand` → `serializers.ts` converts to DTO (amount stays string) → returns JSON.
- Error handling: missing/invalid parameter 400 (`ValidationError`), empty result 200+`[]`, tombstone filtering,
  exceptions 500 (not leaking internal details).
- Observability: the handler outputs structured logs and EMF metrics, recording request_id, supplier_id, status code,
  invoice count, latency, and error type.
- **Done criteria**: the function is readable, clearly layered, and covers the three paths.

### Step 4 · seed data (Task #4, depends on #1)
- `seed/seed_data.json`: 2~3 suppliers, each with a few invoices across different currencies/dates/statuses.
- `src/sync-erp/erp_snapshot.json`: the mock ERP snapshot (single source of truth), containing active and deleted records, read by `MockErpFetcher`.
- `scripts/seed.ts`: reads JSON and uses `BatchWriteCommand` to batch-write into the table; the table name can be passed via the `--table` parameter or an environment variable.
- **Done criteria**: after running `npm run seed -- --table <table-name>` once, the table has queryable data.

### Step 5 · Unit tests (Task #5, depends on #3, #9)
- `tests/get-invoices.test.ts`, `tests/sync-erp.test.ts` (vitest + aws-sdk-client-mock):
  the query's four layers (serializer / service / repository / handler) + the sync skeleton (incremental pull, idempotent upsert, tombstone, cursor advancement).
- **Done criteria**: `npm test` is all green (49 tests).

### Step 6 · Frontend demo (Task #8, depends on #2, #3)
- `web/`: Vite + React + TS. `App.tsx` has an input box + query button + invoice table; `api.ts` wraps `fetch`.
- Handles loading / success / failure·empty as three states; the API address is read from `VITE_API_BASE_URL`. Invoice rows show `raw_file_id`,
  and clicking calls `/files/{file_id}/download-url` to get the signed address to trace the raw data.
- **Done criteria**: `npm run dev` can take a supplier_id input and render the invoices returned by the real interface.

### Step 7 · README (Task #6, depends on #1, #2, #3, #8, #9)
- Covers: deployment commands (`npm install && sam build && sam deploy`), table structure explanation, key design choices and their rationale,
  ERP sync pipeline explanation, observability and troubleshooting paths, an accessible API URL, and how to run the frontend + screenshots.
- **Done criteria**: following the README, one can deploy from scratch and verify.

### Step 8 · Verification and deployment (Task #7, depends on #2~#5, #8, #9)
- `npm install` → `npm run build` (type check) → `npm test` → `sam build` → `sam deploy`
  → `npm run seed -- --table <table-name>` → `curl` to verify the query → manually invoke the sync function to verify → frontend integration.
- Backfill the real API URL into the README.
- **Done criteria**: the live endpoint is accessible and returns correctly; the sync function can be triggered; the frontend connects; tests are all green; temporary files are cleaned up.

### Step 9 · Ingest sync Lambda (Task #9, depends on #1, #10)
- `src/sync-erp/`: `fetcher.ts` defines the `ErpFetcher` interface + `MockErpFetcher` (reads `erp_snapshot.json`),
  with the real `HttpErpFetcher` left as a skeleton comment; `service.ts` (`SyncService`) reads the cursor → uses `last_modified_at__gte`
  to paginate incrementally → archives each page's raw data to the file module/S3 → delivers an SQS projection message →
  advances the cursor after all raw pages are archived and enqueued;
  `repository.ts` (`SyncRepository`) is responsible for cursor read/write + sync run/page status;
  `app.ts` is the composition root, injecting `MockErpFetcher` by default.
- Each run writes `RUN#<run_id>` to the `SyncState` table: RUNNING at the start, QUEUED once enqueued, FAILED on failure.
- Observability: both sync completion/failure output structured logs and EMF metrics, recording the cursor, upsert/delete counts,
  latency, and error type; exceptions continue to be thrown so the Lambda platform error metrics and retry mechanism take effect.
- **Done criteria**: after manual invoke, raw pages appear in S3, FileMetadata is written, SQS receives the projection message,
  the SyncState run enters QUEUED, and the cursor advances.

### Step 11 · ProjectRaw projection Lambda (Task #11, depends on #9, #10)
- `src/project-raw/`: the SQS handler reads `{ sync_run_id, entity, page_no, raw_file_id }`,
  finds the S3 raw via FileMetadata, and maps and idempotently writes into `CampfireFinance` by entity.
- On projection success it writes the SyncState page `PROJECTED`; on failure it writes `FAILED` and returns a batch item failure, letting SQS retry,
  entering the DLQ after exceeding the retry count.
- **Done criteria**: local sync can complete projection via an in-memory queue; in the cloud, SQS failures have a DLQ, and a single page failure does not affect other pages.

### Step 10 · Shared file module (Task #10, depends on #1, #9)
- `src/files/`: `FileService` uniformly manages raw JSON archiving and download URLs; `S3FileObjectStore` is only responsible for S3
  `PutObject` / presigned URLs; `DynamoFileMetadataRepository` is only responsible for the `FileMetadata` table.
- The sync service only receives `file_id`, the business summary item only writes `raw_file_id`, not leaking bucket/key.
- Local debugging is handled by `scripts/sync-local.ts` writing `.local/raw/...` and `.local/sync-state.json`.
- **Done criteria**: local sync can generate raw page files, FILE metadata, and SYNC_RUN status; the frontend can get a download URL via file_id.

---

## 5. Acceptance checklist (Definition of Done)

- [ ] `doc/data-model.md` clearly explains the PK/SK/GSI tradeoffs + sync cursor
- [ ] `template.yaml` passes `sam validate`, containing the query Lambda + sync Lambda + HTTP API + DynamoDB + EventBridge + CORS + Outputs
- [ ] The query Lambda covers normal / missing parameter / invalid parameter / empty result / tombstone filtering, with amount correctly output as String
- [ ] The Ingest Lambda covers incremental pull / raw archive / SQS delivery / cursor advancement
- [ ] The ProjectRaw Lambda covers idempotent upsert / tombstone / page PROJECTED or FAILED
- [ ] Sync run status is persisted (RUNNING/QUEUED/FAILED), page status is traceable, and the frontend can trace raw data via `raw_file_id`
- [ ] The file module encapsulates the S3 path, the business layer only uses `file_id`
- [ ] Structured logging, EMF metrics, Lambda tracing, log retention, and basic alarms are in place
- [ ] `npm run build` (tsc --noEmit) has no type errors, `npm test` is all green (47 tests)
- [ ] seed data can be written and queried; `erp_snapshot.json` can be read by MockErpFetcher
- [ ] The frontend's three states are complete and can connect to the real interface
- [ ] README deployment steps are reproducible, and the API URL is genuinely accessible
- [ ] IAM least privilege (query read-only / sync read-write), no credentials committed
- [ ] Temporary files cleaned up

---

## 6. Risk and tradeoff memo

| Item | Decision | Rationale |
|----|------|------|
| Internal business table modeling | Suppliers and invoices co-located in one partition | "Query all invoices of a supplier" becomes a single Query, no join, no GSI |
| Business / file / sync state | Three physical tables | Permissions, lifecycle, and access patterns differ; you can't cram all governance data into the FinanceTable |
| HTTP API vs REST API | HTTP API | Cheaper, faster, simpler to configure |
| Amount storage | String storage + String output | JS has no Decimal, avoiding IEEE-754 floating-point error, precision first |
| Not really connecting to the Campfire API | Abstract `ErpFetcher` + `MockErpFetcher` reading seed | Conforms to the task's "no real connection needed", the real `HttpErpFetcher` can be swapped in without intrusion |
| Sync cursor advancement timing | Advance after raw pages are archived and enqueued | Projection failures replay from S3 raw + SQS/DLQ, no longer re-hitting the ERP |
| Sync idempotency | ProjectRaw overwrites by primary key with `PutItem` | Supports SQS at-least-once delivery, repeated projections yield consistent results |
| Deletion handling | tombstone soft delete | Preserves audit traces, downstream won't suddenly lose data |
| Observability | JSON logs + EMF metrics + tracing + alarms | When something goes wrong, locate it by request_id, business metrics, and platform metrics |
| No authentication | Simplified within the exercise | The README notes that production should add API Key / IAM / Cognito, and the API key goes into SSM |
| Frontend positioning | A demo tool, not a product | Local `npm run dev` + screenshots, keeping the zero-cost tone |
