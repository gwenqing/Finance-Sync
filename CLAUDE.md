# Campfire ERP Finance Data Query Service

A minimal slice for integrating with Campfire ERP finance data: model suppliers and invoices with DynamoDB, expose a "query all invoices for a given supplier_id" endpoint via a query Lambda + API Gateway HTTP API, and perform incremental sync of ERP finance data through an EventBridge scheduled sync pipeline. All resources are defined and deployed in one shot by AWS SAM.

> This is a pre-onboarding exercise. The evaluation criteria are **engineering judgment and coding habits**, not feature stacking. The code should be clear, readable, and deployable.

---

## Document structure (this file = engineering baseline spec)

This file carries only the **cross-cutting, stable** engineering baseline spec: tech stack, coding habits, layering principles, security/IaC/Git baselines, verification requirements. **Business details (data modeling, ERP sync flow, directory structure, boundary trade-offs) evolve with requirements and are pushed down into the `doc/` subdirectory**, tied together by the references below. Before adding content to this file, first ask yourself: is this "project foundation" or "a specific business area"? Business content belongs in `doc/`.

Business specs (see subdirectory for details):

- @doc/design.md — Full system design: architecture, ERP sync pipeline, reliability and fault tolerance (rate limiting/retry/idempotency), bottlenecks and evolution, API contract, observability, key trade-offs
- @doc/project-structure.md — Full directory structure, runtime topology, boundaries and trade-offs
- @doc/data-model.md — DynamoDB table design (PK/SK/GSI, sync cursor, amount precision trade-off, sync write path)
- @doc/compfire_erp_finance_api_mapping.md — Campfire ERP endpoint and field mapping
- @doc/execution-plan.md — Implementation roadmap and deliverable mapping

> There are also two top-level directories that are not part of the main deliverable: `task/` holds the original problem statement and supplementary notes (`contractor-trial-campfire.md` / `update-information.md`), which are the requirement source; `demo/` is a set of standalone atomic AWS learning demos (one runnable example each for S3 / DynamoDB / SQS / Lambda / API Gateway / EventBridge / SAM), decoupled from the main project code, used only to get familiar with the building blocks and not part of the deployment pipeline.

---

## Tech stack

| Dimension | Choice | Version/notes |
|------|------|-----------|
| Language | Node.js + TypeScript | Node.js 20.x + TypeScript 5, ESM |
| Compute | AWS Lambda | arm64, split into multiple functions by responsibility (HTTP query / EventBridge sync / SQS projection / file download / ops query / download authentication) |
| Database | Amazon DynamoDB | tables split by responsibility, `PAY_PER_REQUEST`, within Free Tier |
| API gateway | API Gateway **HTTP API** (not REST API) | `GET /invoices?supplier_id=xxx` |
| IaC | AWS SAM | `template.yaml` defines all resources |
| SDK | AWS SDK v3 | `@aws-sdk/client-dynamodb` + `@aws-sdk/lib-dynamodb` (DocumentClient); separate clients for S3/SQS |
| Bundling | esbuild | SAM `BuildMethod: esbuild`, TS source (ESM) → single-file CJS bundle (`Format: cjs`), no manual bundling needed |
| Testing | vitest + aws-sdk-client-mock | aws-sdk-client-mock is used to mock AWS SDK calls |
| Frontend | React + Vite + TypeScript | standalone `web/` subproject, demonstrates the query endpoint |
| Frontend requests | fetch (native) | calls `GET /invoices?supplier_id=xxx`, no heavy dependencies |

> See @doc/project-structure.md for the full resource overview, directory structure, and runtime topology.

---

## Code conventions

### TypeScript / Node.js
- Follow ESLint / TS community conventions; uniform ESM (`import`/`export`, set `type: module` in `package.json`).
- Explicit type annotations: handlers, each layer's interfaces, and DTOs all get types (e.g. `export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {...}`); avoid `any`, prefer `unknown` + narrowing.
- Keep handlers thin: cleanly separate parsing inputs, calling the service, and assembling the response; avoid one big blob.
- All responses uniformly use `Content-Type: application/json`, the body uses `JSON.stringify`, assembled via the shared `jsonResponse` in `src/shared/http.ts`; do not hand-assemble headers in each handler.
- Use the `@aws-sdk/lib-dynamodb` DocumentClient to read/write JS objects directly, avoiding hand-written AttributeValue.

#### Centralize domain constants (single source of truth, no scattered hardcoding)
- **Constants that are "shared across modules and determine data correctness"—DynamoDB key schema, `entity_type`, state-machine values, entity names, etc.—are consolidated into `src/shared/keys.ts`, not written as separate string literals in each file.** Scattering these literals is the most dangerous: they are all valid strings, the compiler does not complain, and missing one spot when changing a format only silently fails to find data at runtime (a classic case: the query side's `begins_with(SK, "INVOICE#")` not matching the write side's SK construction).
  - Build keys with functions: `FinanceKeys.supplierPk(id)` / `invoiceSk(date, id)` / `invoiceSkPrefix` (the query prefix and the write SK must come from the same source), `SyncKeys.cursor(entity)` / `run(id)` / `runPage(...)`.
  - Use `as const` objects + derived types for enum values: `EntityType`, `SyncRunStatus`, `SyncPageStatus`, `CursorEntity`, `ProjectionEntities`. When runtime validation of unknown input is needed, derive an array from the same constant (e.g. `SYNC_RUN_STATUSES`); do not write the type and the validation separately.
  - Production code and `scripts/` (seed, local debugging) share the same set of constants; local debugging scripts should reuse the production repository rather than copying its key/state logic (see `scripts/sync-local.ts`, which injects a real `SyncRepository` with a fake DocumentClient).
- **Do not hardcode table names / bucket / queue URL**; read them from environment variables (injected by SAM).
- Purely presentational magic numbers (pagination `DEFAULT_LIMIT` / `MAX_LIMIT`, `PAGE_SIZE`, presigned URL expiry, etc.) can simply be declared as named constants nearby; they do not need to be hoisted into `keys.ts`.

#### HTTP status code conventions (semantics fixed, no need to abstract into constants)
- Standard status codes (`200/400/404/500`) are global common knowledge, so use the raw numbers directly; **do not abstract them into `HttpStatus.*` constants**—that only adds indirection, reduces readability, and carries no drift risk. What must be fixed is the semantic consistency of "scenario → code":
  - **Empty results from a list / collection query → `200 + empty list`**, not 404 (an empty result is a normal business state, e.g. "supplier has no invoices").
  - **A specific resource located by id that does not exist → `404`** (e.g. `file_id` / `sync_run_id` not found).
  - Missing / invalid input → `400` (the domain layer throws `ValidationError`, the interface layer converts it to 400, and the message can be returned).
  - Unexpected exception → `500`, **keep the response body generic and do not leak internal details** (details go to CloudWatch).
- Do not swallow exceptions: domain errors and unexpected exceptions map to the codes above respectively, mapped uniformly by the interface layer.

### Layered architecture (common to all Lambdas)
Every Lambda is split by responsibility into several unidirectional, acyclic layers, with the dependency direction `app → service → persistence / data source / serialization`:

- **Interface layer (`app.ts`)**: the event boundary. Parses the trigger-source event (HTTP API v2 / EventBridge / SQS), assembles the layers (composition root), and maps results/exceptions into responses. Thin, contains no business rules, does not touch SDK details.
- **Service layer (`service.ts`)**: business rules and orchestration. Input validation, domain semantics, flow orchestration across persistence layers/data sources. On validation failure throws a domain error (e.g. `ValidationError`), which the interface layer converts to the corresponding status code. Does not care about HTTP/event source, does not touch the SDK directly.
- **Persistence layer (`repository.ts` / `object-store.ts` / `queue.ts`)**: encapsulates access to external resources (DynamoDB / S3 / SQS). Exposes domain-meaningful methods externally and hides details such as key expressions and pagination. The `client` and resource names are injected via constructor/parameters (tests pass mocks); if not passed, the shared factory + environment variables are used.
- **Data source / serialization layer (`fetcher.ts` / `serializers.ts`)**: an abstraction of the external data source (interface + mock + real implementation skeleton) or pure data-shape transformation.

> See @doc/project-structure.md for each Lambda's specific layer breakdown.

### Security
- Lambda IAM permissions follow **least privilege**, split per function, granting only the actions and resources that function actually needs, never `*`:
  - Read-only functions use read policies (e.g. `DynamoDBReadPolicy`), read-write functions use CRUD policies (e.g. `DynamoDBCrudPolicy`).
  - S3 / SQS permissions use inline `Statement` scoped to specific Actions and Resource prefixes, not opening up the whole bucket/whole service.
- Validate and sanitize input, avoiding splicing raw input directly into any expression or resource path.
- API keys / secrets for external systems should be placed in **SSM Parameter Store (SecureString)**, read on demand at runtime, **not stored in environment variables in plaintext**.
- If an externally exposed endpoint has **no authentication**, this must be explicitly noted in the README as a deliberate simplification within the exercise scope, with productionization recommendations (API Key / IAM / Cognito). When adding a new external endpoint, evaluate authentication and the data exposure surface at the same time.

### SAM / IaC
- All resources are declared in `template.yaml`, not created manually in the console.
- Lambda runtime uses `nodejs20.x`, architecture arm64; build uses `BuildMethod: esbuild` (TS source → single-file bundle), packaged by SAM, no manual bundling needed. Source is uniformly ESM, but the esbuild artifact outputs `Format: cjs`—Lambda's `nodejs20.x` has extra constraints on ESM entry points (requires `.mjs` or `package.json type:module` in the bundle), so landing on CJS is the most worry-free and stable, and the source's ESM style is unaffected.
- Use `!Sub` with the stack name for table names, function names, queue names, etc., to avoid multi-environment conflicts.
- Use SAM `Parameters` for tunable parameters (CORS origin, sync frequency, log retention period, etc.), for easy per-environment override.
- Use `PAY_PER_REQUEST` (on-demand) for the DynamoDB billing mode, which fits the Free Tier and is zero-ops.
- Use `Outputs` to export key values such as the API endpoint URL, so they are directly visible after deployment and can be pasted into the README.

### Observability
- Structured JSON logs (`src/shared/logger.ts`), with `service` / `request_id` / `trace_id`, supporting `LOG_LEVEL` control.
- CloudWatch EMF business metrics (`src/shared/metrics.ts`), complementing Lambda platform metric alarms.
- Enable X-Ray tracing on Lambdas; the CloudWatch Logs retention period and basic alarms are explicitly defined by the SAM template.

### Frontend (web/)
- It is positioned as a **demo tool**, not a product: it only handles the single scenario "enter supplier_id → display that supplier's invoice list", without over-engineering.
- Tech stack React 18 + Vite + TypeScript, function components + Hooks, a single `<App />` component is enough; split out complex logic as needed.
- The API address is read from the environment variable `VITE_API_BASE_URL` (`.env.local`, not committed), not hardcoding the real endpoint; provide `.env.example` as a sample.
- Requests use native `fetch`, centrally wrapped in `api.ts`, not pulling in heavy dependencies like axios for a single endpoint.
- The UI must handle three states: loading, success (render the table), failure/empty result (friendly message), and display HTTP errors.
- By default demo locally with `npm run dev` + README screenshots, keeping the "zero cost" tone.
- The backend must enable **CORS** for the frontend (the HTTP API's `CorsConfiguration`, allowing GET and the local dev origin), otherwise browser requests will be blocked.

---

## Common commands

```bash
# Install dependencies
npm install

# Type check (tsc --noEmit)
npm run build

# Test
npm test                        # vitest run

# Locally debug the sync + projection pipeline (no AWS dependency)
npm run sync:local
npm run sync:local:watch -- --every 10

# Deploy (first time use --guided to generate samconfig.toml)
sam build                       # esbuild bundles TS
sam deploy --guided
sam deploy                      # subsequent runs use the saved config

# View deployment outputs (including API URL)
sam list stack-outputs --stack-name <stack-name>

# Load seed data (run once after deployment, executed with tsx)
npm run seed -- --table <stack-name>-CampfireFinance

# Verify the endpoint
curl "<API_URL>/invoices?supplier_id=SUP001"

# Clean up (delete the whole resource set)
sam delete

# ===== Frontend (run inside the web/ directory) =====
cd web
npm install
cp .env.example .env.local      # fill in the API URL after deployment
npm run dev                     # start the frontend locally, access the demo in the browser
npm run build                   # produce static files into web/dist
```

---

## Verification requirements

After finishing code changes, confirm in order:
1. `npm run build` type check passes, `sam build` (esbuild) passes.
2. `npm test` (vitest) is all green (the query handler's normal/missing-param/empty-result/exception paths and the sync pipeline must all be covered).
3. After deployment, `curl` against the real endpoint returns the seed supplier's invoice list, and the JSON structure matches expectations (amount is a string).
4. The API URL in the README is currently accessible.

Clean up temporary files produced during verification.

---

## Git conventions

- Do not commit directly to main/master; branch as needed.
- **Never** commit AWS credentials, `.env`, `*.pem`, `.aws-sam/` build artifacts, `node_modules/`, `dist/`, or `.local/` debug artifacts (all already covered by `.gitignore`).
- `samconfig.toml` **is committed**, but may only hold non-sensitive config (stack name, region, confirmation toggles); sensitive `parameter-overrides` (such as `ApiAccessKey`) must never be written into that file—pass them on the command line with `--parameter-overrides` at deploy time.
- Commit messages use the imperative mood and focus on the "why", e.g. `Add single-table model for suppliers and invoices`.
- Only create a commit when the user explicitly requests it.
