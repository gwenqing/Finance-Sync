# Directory Structure and Boundary Tradeoffs

> This file carries the business details of "what the project grows into" and "why these tradeoffs were made".
> The root `CLAUDE.md` only keeps the stable engineering baseline; the business structure iterates with requirements and lands here.
> Data modeling details are in `doc/data-model.md`; ERP interface fields are in `doc/compfire_erp_finance_api_mapping.md`.

---

## Complete directory structure

```
.
├── CLAUDE.md                  # Engineering baseline (tech stack, coding habits, security/IaC/Git baselines), references the business docs in this directory
├── README.md                  # Deployment steps + architecture diagram + table structure + key design choices
├── template.yaml              # SAM template: 6 Lambdas + HTTP API + EventBridge + SQS(+DLQ) + 3 DynamoDB tables + S3(raw archive + frontend hosting) + CloudFront(OAC) + SSM + SNS alarms
├── samconfig.toml             # sam deploy default parameters (stack name, region, etc.)
├── package.json               # Root-level Node project (type=module, scripts: build/test/seed/sync:local)
├── tsconfig.json              # TS compilation config (ESM)
├── src/
│   ├── shared/
│   │   ├── dynamo.ts          # Shared DocumentClient singleton factory
│   │   ├── http.ts            # Shared jsonResponse: unified JSON HTTP response assembly
│   │   ├── logger.ts          # Structured JSON logging
│   │   └── metrics.ts         # CloudWatch EMF business metrics
│   ├── get-invoices/          # Query Lambda: interface → service → persistence → transform
│   │   ├── app.ts             # Interface layer (handler): parse HTTP API v2 event → orchestrate → assemble HTTP response
│   │   ├── service.ts         # Service layer: business rules (validation, empty-result semantics, tombstone filtering), orchestration
│   │   ├── repository.ts      # Persistence layer: DynamoDB Query + pagination (client/table name injectable)
│   │   └── serializers.ts     # Transform layer: item → outbound DTO, amount fallback to string
│   ├── sync-erp/              # Sync Lambda (Ingest): interface → service → persistence → data source
│   │   ├── app.ts             # Interface layer (handler): EventBridge triggered, composition root
│   │   ├── service.ts         # Service layer: orchestrates "fetch → archive → enqueue SQS → advance cursor"
│   │   ├── repository.ts      # Persistence layer: cursor read/write + idempotent upsert + tombstone + run/page status
│   │   ├── fetcher.ts         # ErpFetcher interface + MockErpFetcher (reads erp_snapshot.json) + HttpErpFetcher skeleton (comments)
│   │   ├── random-fetcher.ts  # RandomErpFetcher: generates random suppliers/invoices/tombstones each round (used when ERP_SOURCE=random)
│   │   └── erp_snapshot.json  # Single source of truth for the ERP mock snapshot: imported by fetcher.ts into the Lambda bundle; local web/local-api.mjs also reads it
│   ├── project-raw/           # Projection Lambda (ProjectRaw): SQS triggered, projects from S3 raw into the business table
│   │   ├── app.ts             # Interface layer (handler): SQS event → project one by one → ReportBatchItemFailures
│   │   ├── service.ts         # Service layer: read FileMetadata → fetch S3 raw → idempotent upsert → write page status
│   │   ├── queue.ts           # SqsProjectionQueue: deliver projection messages
│   │   └── types.ts           # ProjectionMessage / ProjectionQueue contracts
│   ├── files/                 # File module: unified management of file_id ↔ S3 object + download signing
│   │   ├── app.ts             # Interface layer (handler): GET /files/{file_id}/download-url
│   │   ├── service.ts         # Service layer: archive raw JSON / generate presigned download URL
│   │   ├── repository.ts      # Persistence layer: FileMetadata table read/write
│   │   ├── object-store.ts    # S3FileObjectStore: put/get JSON + presigned URL
│   │   ├── ids.ts             # Generation rules for raw file_id and S3 key
│   │   └── types.ts           # FileMetadata / FileObjectStore / FileMetadataRepository contracts
│   ├── authorizer/            # Authorizer Lambda: HTTP API request-type authorizer, uniformly validates x-api-key
│   │   └── app.ts             # Compares request header x-api-key with SSM parameter (constant-time comparison, fail-closed)
│   └── ops/                   # Ops Lambda: read-only exposure of sync run/page status/raw files for the frontend ops console
│       └── app.ts             # Interface layer (handler): GET /sync-runs, /sync-runs/{id}/raw-files, /app-logs (live passthrough to CloudWatch Logs Insights)
├── seed/
│   └── seed_data.json         # Seed data for queries (suppliers + invoices)
├── scripts/
│   ├── seed.ts                # Batch-writes seed_data.json into DynamoDB (run with tsx, BatchWrite idempotent)
│   ├── sync-local.ts          # Locally debug the sync + projection chain, persistence layer swapped for local JSON, no AWS dependency
│   └── aws-init.sh            # AWS environment initialization helper script
├── doc/
│   ├── project-structure.md   # This file: directory structure + boundary tradeoffs
│   ├── data-model.md          # Table design (PK/SK/GSI + sync cursor + precision tradeoffs)
│   ├── compfire_erp_finance_api_mapping.md  # Campfire ERP interface and field mapping
│   ├── execution-plan.md      # Implementation roadmap mapped to deliverables
│   └── learning-guide.md      # Tech stack learning guide
├── tests/
│   ├── get-invoices.test.ts   # Query four-layer tests (vitest + aws-sdk-client-mock)
│   ├── sync-erp.test.ts       # Sync fetcher/repository/service tests
│   ├── authorizer.test.ts     # HTTP API authorizer tests (allow/deny/case-sensitivity/fail-closed)
│   └── ops.test.ts            # Ops read-only interface tests
├── web/                       # Frontend demo subproject (React + Vite + TS, independent of the backend)
│   ├── index.html
│   ├── package.json
│   ├── vite.config.ts
│   ├── .env.example           # VITE_API_BASE_URL example (real value not committed)
│   ├── local-api.mjs          # Local mock API (reads src/sync-erp/erp_snapshot.json, for frontend integration, no AWS dependency)
│   └── src/
│       ├── main.tsx
│       ├── App.tsx            # Input supplier_id → call API → render invoice list
│       └── api.ts             # Wraps the GET /invoices request
├── task/                      # Original problem statement and supplementary notes (requirement source, not a deliverable)
│   ├── contractor-trial-campfire.md  # Problem statement: delivery requirements and background
│   └── update-information.md          # Supplementary notes (language choice, etc.)
└── demo/                      # Standalone atomic AWS learning demos (one runnable example each for S3/DynamoDB/SQS/Lambda/API Gateway/EventBridge/SAM), decoupled from the main project, not part of the deployment chain
```

---

## Runtime topology

```
Browser / curl
     │  GET /invoices?supplier_id=xxx
     ▼
API Gateway HTTP API ──► get-invoices Lambda ──────────► CampfireFinance (query projection)
        │                                                     ▲
        │ GET /files/{file_id}/download-url                   │ raw_file_id
        │   (x-api-key ──► authorizer Lambda ──► SSM)         │
        ▼                                                     │
    files Lambda ───────► FileMetadata ───────► S3 raw archive ◄─┘
        │                                                       ▲
        │ GET /sync-runs, /sync-runs/{id}/raw-files, /app-logs  │
        ▼                                                       │
    ops Lambda (read-only SyncState / FileMetadata + Logs Insights) │
                                                                ▲
EventBridge ──► sync-erp Lambda ──► ErpFetcher ──► S3 + FileMetadata + SyncState
                                   │
                                   ▼
                            SQS Projection Queue ──► project-raw Lambda ──► CampfireFinance
                              │ (+ DLQ)                  └──► SyncState page status
```

The responsibilities of the six Lambdas (query / sync / projection / file download / authorizer / ops) and the three tables are in the Architecture section of `README.md`; data modeling is in `doc/data-model.md`.
Among them, the authorizer acts as the HTTP API default authorizer and gates all business/ops/file-download routes; ops read-only exposes sync run status. Neither participates in the sync write chain.

---

## Boundaries and tradeoffs

- **Single table vs multiple tables**: The business query table `CampfireFinance` internally uses single-table colocated partitions, turning "query all invoices of a supplier" into a single Query, with no join and no GSI. File metadata and sync state are each their own separate table (`FileMetadata` / `SyncState`), physically isolated by responsibility. See `doc/data-model.md` for details.
- **Not actually integrating the Campfire API**: Data is hardcoded using `seed/seed_data.json` and `src/sync-erp/erp_snapshot.json`, focusing on modeling and the deployment chain. Real integration is absorbed by `HttpErpFetcher` with no intrusion on upper layers.
- **HTTP API vs REST API**: HTTP API is chosen — cheaper, faster, simpler to configure; this scenario does not need REST API's advanced features.
- **Amount as String**: JS has no `Decimal`, and Number decoding loses precision, so amount is stored, retrieved, and output as a string throughout, with serializers as a fallback. See `doc/data-model.md` §5 for details.
- **Sync abstracts the fetcher**: The ERP source is abstracted into `ErpFetcher`; by default `MockErpFetcher` reads the local seed; real integration only needs to implement `HttpErpFetcher` and inject it at the composition root, with no intrusion on the other layers.
- **Raw archive + async projection**: The sync Lambda first archives the ERP raw page to S3 and writes FileMetadata, then delivers to SQS; the projection Lambda maps the query model from the S3 raw. S3 raw is the source of truth, the business table is the query projection, retried per page, failures go to DLQ. See `doc/data-model.md` §6 for details.
- **seed one-off vs sync continuous**: `scripts/seed.ts` is a one-off load of initial demo data; `sync-erp` is scheduled incremental catch-up. The two have separate responsibilities and do not replace each other.
- **Unified authorization**: The HTTP API attaches a default Lambda authorizer; all business/ops/file-download routes validate `x-api-key` (the key is stored in SSM). Production recommendations (IAM / Cognito / JWT, per-user and per-role authorization) are in the README.
- **ops read-only**: `/sync-runs` and `/sync-runs/{id}/raw-files` read two governance tables to expose sync run/page status/raw files; `/app-logs` live-passes through CloudWatch Logs Insights to query structured application logs across each function's log group, without any secondary storage. All three are exposed by an independent ops Lambda for the frontend ops console to troubleshoot, decoupled from the main invoice query chain; permissions are read-only on the two governance tables + `logs:StartQuery`/`GetQueryResults` scoped to specific log groups.
