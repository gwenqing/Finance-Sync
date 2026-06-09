# DynamoDB Data Model Design

> Campfire ERP financial data query service — separated design of the business query table, file metadata table, and sync state table.

---

## 1. Design Approach: Access-Pattern-Driven Modeling

DynamoDB is not a relational database. The first step in modeling is not "what fields does the entity have," but rather **first listing out exactly which queries need to be supported**, then making the table structure fit those queries.

The current **sole access pattern** of this exercise is:

> **Query all invoices of a supplier by `supplier_id`.**

Around this single pattern, **inside the business query table** a co-located partition design is used: place the supplier and its invoices into the same business table and the same partition, so the core query degenerates into "a single `Query`, no join, no GSI."

But the system does not cram everything into the business table. The physical tables are split into three by responsibility:

| Table | Responsibility |
|----|------|
| `CampfireFinance` | Supplier / invoice query summary |
| `FileMetadata` | Mapping from `file_id` to S3 bucket/key/hash/size |
| `SyncState` | Sync cursor and run status of each scheduled task |

> The two terms "supplier / invoice" do not map one-to-one to Campfire's real data semantics; see [§2 Correspondence with Campfire Semantics](#2-correspondence-with-campfire-semantics-intentional-simplification).

---

## 2. Correspondence with Campfire Semantics (Intentional Simplification)

The problem statement uses the pair of terms "supplier (suppliers) / invoice (invoices)," but Campfire ERP actually splits this kind of data across **two mutually independent business lines**. Before modeling, let's make this correspondence clear, to avoid "supplier querying invoice" being misunderstood as integrating with the wrong API.

### 2.1 Campfire's Two Sides

| Business side | Subject | Document | List API | Filter param | Meaning |
|--------|------|------|----------|----------|------|
| **AP (Accounts Payable)** | `vendor` (supplier) | `bill` (accounts payable bill / supplier bill) | `GET /coa/api/v1/bill/` | `vendor` | Money the company **owes the supplier** |
| **AR (Accounts Receivable)** | `customer` (customer) | `invoice` (customer invoice) | `GET /coa/api/v1/invoice/` | `client` | Money the **customer owes the company** |

Key distinction: in Campfire, `invoice` is a receivable invoice **issued to a customer**, hangs under `customer`, and is filtered by `client`; whereas "**the documents of a particular supplier**" are actually `bill`, hang under `vendor`, and are filtered by `vendor`.

### 2.2 Which Side Does the Problem's "Query Invoices by supplier_id" Correspond To

By literal semantics — the **documents** under a **supplier** — the closest match is **the AP-side `vendor → bill`**, not `invoice`. That is to say, if we were to strictly align with Campfire, this service's entities should rather be named `vendor` + `bill`, with the data source connecting to `GET /coa/api/v1/bill/?vendor=<id>`.

### 2.3 Why the Abstract `supplier` + `invoice` Naming Is Still Kept

1. **Matches the problem statement**: the delivery requirements explicitly write "supplier (suppliers) / invoice (invoices)," so keeping this pair of terms lets the deliverable map directly to the problem statement.
2. **Not really connecting to Campfire**: this exercise uses seed / mock data, focusing on **modeling + deployment pipeline + sync skeleton**, rather than real field alignment. Whether the entity names are `supplier/invoice` or `vendor/bill` has **no impact whatsoever** on the business table primary key design, query method, or sync flow.
3. **Non-invasive replacement possible**: in a real integration, the difference is fully **absorbed by the fetcher in the sync layer** (see §6 and `src/sync-erp/fetcher.ts`) — you only need to map the response fields of `GET /coa/api/v1/bill/` into the business table's `INVOICE#` item; the primary key, query, and outward DTO all stay unchanged.

### 2.4 Field Mapping for Real Integration (Reference)

Taking the AP side as an example, the correspondence of `bill` → this table's invoice item is roughly:

| This table's field | Campfire `bill` field | Notes |
|----------|----------------------|------|
| `supplier_id` | `vendor` | Supplier ID |
| `invoice_id` | `id` | Also recommend keeping `bill_number` |
| `amount` | `total_amount` | For multi-currency, also store `currency` / `exchange_rate` |
| `currency` | `currency` | |
| `issue_date` | `bill_date` | Used for the zero-padded date prefix of the SK |
| `status` | `status` / `payment_status` | e.g. `partially_paid` |

> For the complete field list, see `doc/compfire_erp_finance_api_mapping.md` §6 (Bill) and §5 (Vendor).

---

## 3. Table Structure (Entities and Primary Keys)

### 3.1 CampfireFinance: Business Query Table

**Table name**: `<stack>-CampfireFinance`

**Primary key**: composite primary key `PK` (partition key) + `SK` (sort key), both `String`.

**Billing mode**: `PAY_PER_REQUEST` (on-demand) — fits the Free Tier, zero capacity planning, zero ops.

### Primary Key Conventions

| Entity | PK | SK |
|------|----|----|
| Supplier | `SUPPLIER#<supplier_id>` | `METADATA` |
| Invoice | `SUPPLIER#<supplier_id>` | `INVOICE#<issue_date>#<invoice_id>` |

**Key point**: the supplier metadata and all its invoices **share the same PK**, so they are naturally aggregated in the same partition, and a single primary-key `Query` can hit them all (the query API does server-side pagination on this `Query`, see §4).

### Supplier item example

```
PK            = "SUPPLIER#SUP001"
SK            = "METADATA"
entity_type   = "SUPPLIER"
supplier_id   = "SUP001"
name          = "Acme Supplies"
email         = "billing@acme.example"
phone         = "+1-555-0100"
tax_id        = "US-123456789"
```

### Invoice item example

```
PK            = "SUPPLIER#SUP001"
SK            = "INVOICE#2026-06-08#INV001"
entity_type   = "INVOICE"
supplier_id   = "SUP001"
invoice_id    = "INV001"
amount        = "1234.56"        # Stored as String, preserves precision (see §5)
currency      = "USD"
issue_date    = "2026-06-08"
status        = "PAID"
last_modified_at = "2026-06-08T10:00:00Z"
raw_file_id   = "raw_20260609T055723495Z_invoices_0001"
```

> The `entity_type` field does not participate in the primary key, but it lets humans and programs distinguish item types at a glance, and also makes it convenient to do projection or filtering by type in the future.

### 3.2 FileMetadata: File Metadata Table

The business item does not directly store the S3 bucket/key; it only stores `raw_file_id`. The real path, hash, size, content-type,
etc. are managed uniformly by the file module:

```
file_id        = "raw_20260609T055723495Z_invoices_0001"
entity_type    = "FILE"
bucket         = "campfire-finance-raw-dev"
key            = "raw/erp/invoices/dt=2026-06-09/run=20260609T055723495Z/page=0001.json"
content_type   = "application/json"
size_bytes     = 8242
sha256         = "..."
source         = "campfire_erp"
purpose        = "erp_raw_archive"
entity         = "invoices"
sync_run_id    = "20260609T055723495Z"
created_at     = "2026-06-09T05:57:23.495Z"
```

To access the raw content, go through the file service:

```
file_id → FileMetadata → S3 bucket/key → presigned URL
```

This way the business table, frontend, and API all only recognize `file_id`, and the physical storage path is not leaked.

### 3.3 SyncState: Sync State Table

The sync state table uses `sync_key` as the partition key. Three kinds of records:

| Purpose | sync_key |
|------|----------|
| Sync cursor | `CURSOR#<entity>` |
| Sync run | `RUN#<sync_run_id>` |
| Page projection status | `RUN#<sync_run_id>#PAGE#<entity>#<page_no>` |

Cursor item:

```
sync_key                 = "CURSOR#INVOICE"
entity_type              = "SYNC_CURSOR"
entity                   = "INVOICE"
last_successful_sync_at  = "2026-06-09T00:00:00.000Z"
updated_at               = "2026-06-09T00:00:00.000Z"
```

Every EventBridge-triggered sync has a run status record, making it easy to see task results without going into CloudWatch:

```
sync_key            = "RUN#20260609T055723495Z"
entity_type         = "SYNC_RUN"
sync_run_id         = "20260609T055723495Z"
status              = "QUEUED"         # RUNNING / QUEUED / SUCCESS / PARTIAL_FAILED / FAILED
cursor_from         = "2026-06-08T10:00:00Z"
cursor_to           = "2026-06-09T05:57:23.495Z"
candidate_cursor    = "2026-06-09T05:57:23.495Z"  # Candidate cursor staged on the enqueue path, promoted to CURSOR# only after all are PROJECTED
cursor_promoted     = false            # Whether the candidate cursor has been promoted to the real CURSOR# (guarantees promotion happens exactly once, idempotent)
projected_pages     = 0                # Number of pages successfully projected (accumulated by ProjectRaw)
failed_pages        = 0                # Number of pages that failed projection
raw_files_archived  = 6
pages_queued        = 6
started_at          = "2026-06-09T05:57:23.495Z"
finished_at         = "2026-06-09T05:57:23.500Z"
```

Status transitions: `RUNNING` (start) → `QUEUED` (all pages enqueued, candidate cursor pending) → as ProjectRaw projection progresses,
when all pages are `PROJECTED` it rises to `PROJECTED` and promotes the candidate cursor to `CURSOR#`; if any page exhausts retries and goes to the DLQ
it stops at `PARTIAL_FAILED`, the cursor stays in place, and the next round safely re-pulls. If Ingest itself errors, it writes `status="FAILED"`,
along with `error_type` / `error_message`. The inline path with no pages enqueued goes directly to `SUCCESS` and immediately advances the cursor.

Page projection status example:

```
sync_key       = "RUN#20260609T055723495Z#PAGE#invoices#1"
entity_type    = "SYNC_PAGE"
status         = "PROJECTED"       # PROJECTED / FAILED
sync_run_id    = "20260609T055723495Z"
entity         = "invoices"
page_no        = 1
raw_file_id    = "raw_20260609T055723495Z_invoices_0001"
record_count   = 2
projected_at   = "2026-06-09T05:57:24.000Z"
```

---

## 4. How the Core Query Lands

```ts
// Pseudocode; for the actual implementation see src/get-invoices/repository.ts
new QueryCommand({
  TableName,
  KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
  ExpressionAttributeValues: {
    ":pk": `SUPPLIER#${supplierId}`,
    ":skPrefix": "INVOICE#",
  },
  Limit: limit,                       // Page size (the API's limit, default 25, max 100)
  ExclusiveStartKey: exclusiveStartKey, // Continuation start point (decoded from the API's opaque cursor)
});
```

- `PK = "SUPPLIER#<supplier_id>"` locks the supplier's partition.
- `begins_with(SK, "INVOICE#")` filters out the `METADATA` row, taking only invoices.
- The entire query goes through the **primary key**, which is DynamoDB's most efficient read method, **triggering no Scan and requiring no GSI**.

### Server-Side Pagination (Limit + ExclusiveStartKey)

The query API does **real server-side pagination**, not "fetch all then slice in memory":

- `begins_with(SK, "INVOICE#")` is a **key condition** (not a filter expression), so DynamoDB's
  `Limit` acts directly on the invoice rows — a single page returns exactly `limit` invoices, avoiding the issue of "the `METADATA` row eating into the quota,
  leaving the page short."
- `LastEvaluatedKey` (i.e. the next page's `ExclusiveStartKey`) is wrapped by the service layer into an
  **opaque cursor** using **base64url-encoded JSON** and returned to the caller (response field `next_cursor`). The caller simply passes it back as-is to continue; it need not, and should not,
  rely on its internal shape being a DynamoDB primary key. At the last page, `next_cursor=null`.
- This way, when a single supplier's invoice count reaches the thousands, Lambda only reads **one page** into memory, instead of pulling the whole partition back at once.
  The server does not pre-count the total; the `count` in the response is the count of **this page**.

### Why Put `issue_date` Into the SK

The SK is shaped like `INVOICE#<issue_date>#<invoice_id>`, which brings three benefits:

1. **Results are naturally ordered by date**: DynamoDB stores items within a partition in lexicographic SK order, so invoices are automatically arranged by issue date.
2. **Future date-range queries need zero changes**: `begins_with(SK, "INVOICE#2026-06")` retrieves a month's invoices, with no new index needed.
3. **Sort direction is controllable**: `Query` defaults to ascending (earliest first); to demonstrate "latest invoice first," just pass `ScanIndexForward=False`.

> **Format convention (important)**: `issue_date` must be **zero-padded ISO `YYYY-MM-DD`**. Lexicographic ordering depends on fixed width — `2026-06-08` correctly sorts before `2026-12-01`, whereas a non-zero-padded form like `2026-6-8` breaks the ordering. Both the seed data and the write path must follow this format.

---

## 5. Amount Storage Strategy

Financial amounts are precision-sensitive and must never be approximated with binary floating point. This project's (Node.js + TypeScript) strategy is:

```
Stored as String in DynamoDB  →  DocumentClient reads it back as-is as a string  →  output as-is as a string
```

- **Why String instead of Number**: JavaScript only has IEEE-754 double-precision `number`, with no precision-safe type like Python's `Decimal`. The DocumentClient of `@aws-sdk/lib-dynamodb` by default decodes DynamoDB Number into JS `number`, and large amounts or many decimal places lose precision (the classic `0.1 + 0.2`). Storing amount as a **String attribute** means it never passes through `number` from ingestion to output, with zero precision loss.
- **Consistent read/write**: when the seed script and the sync Lambda write, amount is stored as a string in the table; the query Lambda reads it back as a string, and the transformation layer (serializers) only does fallback — if historical data mixed in a number, it is also converted to string, so errors are not leaked to the caller.
- **Cost (intentional tradeoff)**: the `amount` returned by the API is a string (e.g. `"1234.56"`); if the caller needs numeric computation, it must parse with `parseFloat` or a decimal library itself. This is a conscious "precision-first" choice.
- **If in the future you want to do amount aggregation/comparison on the DynamoDB side**: String cannot directly participate in numeric conditions. At that point you could switch to the `wrapNumbers` option to read Number as a controllable string-wrapper type, or aggregate with a decimal library at the application layer — but the current sole access pattern is just "retrieve and display," for which String is simplest and safest.

---

## 6. ERP Incremental Sync: Cursor Modeling and Write Path

The seed script just "loads base data once." In a real scenario, data must be **continuously ingested incrementally from Campfire ERP** —
this path is split into two segments: the Ingest Lambda is responsible for reliably landing the ERP raw content and delivering to SQS, and the ProjectRaw Lambda
is responsible for projecting the query model from the S3 raw content. The business summary is written to `CampfireFinance`, the file metadata to `FileMetadata`,
and the cursor and run status to `SyncState`.

### Sync Write Path (Shares Item Structure with the Query)

```
EventBridge(scheduled) → Ingest Lambda
  1. Read the cursor from SyncState (sync_key=CURSOR#INVOICE); empty on first run means full pull
  2. Write RUN#<run_id> to SyncState with status RUNNING
  3. Paginate-pull ERP active records by last_modified_at__gte=<cursor>
  4. Archive each ERP page's raw content to S3 first, and write FileMetadata
  5. Deliver SQS message: { sync_run_id, entity, page_no, raw_file_id }
  6. After all raw pages are archived and enqueued, record the candidate cursor (cursor_to) on RUN#<run_id> and write status QUEUED
     —— note that at this moment CURSOR# is [NOT] advanced, projection has not happened yet

SQS → ProjectRaw Lambda
  7. Read FileMetadata by raw_file_id, then read the raw page from S3
  8. Map and idempotently upsert into CampfireFinance (with last_modified_at version guard), carrying only raw_file_id
  9. include_deleted pages write tombstones (is_deleted=true + deleted_at + last_modified_at)
 10. Write PROJECTED / FAILED status for each page; on failure hand it to SQS retry / DLQ
 11. Only after all pages of the run are PROJECTED (zero failures) is the candidate cursor promoted to CURSOR#INVOICE
```

Key tradeoffs:

- **Archive raw first, project asynchronously**: S3 raw is the source of truth for the already-ingested ERP payload; `CampfireFinance` is the query projection.
- **Retry per page**: a mapping failure only affects a single raw page; SQS can retry and eventually move it to the DLQ, with no need to re-pull the whole round from ERP.
- **Idempotency + version guard**: ProjectRaw uses `PutItem` to overwrite by primary key, plus a `ConditionExpression` —
  overwrite is only allowed when the incoming record's `last_modified_at >= the existing value in the table` (or the item does not yet exist).
  This resolves a real hazard: active projection and deleted projection go through 【the same standard SQS queue】,
  standard SQS does not guarantee delivery order, and an "old active upsert" may arrive later than a "tombstone";
  without a guard it would overwrite the already-deleted invoice and **resurrect** it. With the version guard, a stale write is rejected as a no-op by
  `ConditionalCheckFailedException`, so projection is order-independent of SQS and can be replayed arbitrarily.
- **Cursor advancement boundary (critical, avoids data loss)**: the cursor is 【NOT】 advanced "at the moment of enqueue." If it advanced upon enqueue,
  and some page exhausts SQS retries and goes to the DLQ, the cursor would have moved past those records, and the next round would not go back to the ERP source — the data would be permanently lost.
  Correct approach: after enqueue, only record the candidate cursor on `RUN#` (status QUEUED); only after **all pages of the run are PROJECTED**
  is the candidate cursor promoted to `CURSOR#`; if any page goes to the DLQ → the run stops at `PARTIAL_FAILED`, the cursor stays in place,
  and the next round safely re-pulls from ERP. The premise that re-pulling is safe is exactly the version guard above (duplicate/out-of-order projections yield consistent results).
  The write to `CURSOR#` itself is also forward-monotonic (the `ConditionExpression` rejects regression), preventing a concurrent run from shrinking the cursor.
- **Deletion is soft delete**: write a tombstone rather than physically deleting, to retain an audit trail. Note that Campfire's `include_deleted=true`
  typically returns only very few fields (`id`/`deleted_at`/...), without `supplier_id`/`issue_date`, while locating this table's
  `INVOICE#` SK requires exactly those two — this is a real gap; a production implementation must rely on a GSI (reverse-lookup by `invoice_id`, see §7)
  or maintain an `id→SK` mapping to fill it. This exercise's mock carries these two fields directly in the snapshot, making the gap clear rather than hiding it.

---

## 7. GSI Decision

### Currently: No GSI Needed

The current sole access pattern is "list invoices by `supplier_id`." Since the invoice items are **co-located in the same partition** as the supplier, this query is served directly by the **table's primary key**, **requiring no GSI**.

Adding a GSI brings extra write amplification and cost; before a second access pattern appears, adding it is over-design. **"No GSI" is an intentional decision, not an omission.**

### Future Extension: When to Add, How to Add

| New access pattern | Approach | Considerations |
|-----------|------|---------|
| Global reverse-lookup of invoices by `invoice_id` | Add GSI1: `GSI1PK = INVOICE#<invoice_id>`, project the needed attributes | Invoice numbers must be globally unique; maintain an extra set of index keys on write |
| List all raw files by `sync_run_id` | Add a GSI on FileMetadata: `sync_run_id` | Currently only GetItem by file_id is needed, so not added for now |
| Global date-range query (across suppliers) | Add GSI2: `GSI2PK = <bucketing key>`, `GSI2SK = <issue_date>#<invoice_id>` | **Hot-partition risk, see below** |

#### Hot-Partition Warning for Global Date Queries

The most naive approach is `GSI2PK = "INVOICE"` (a single constant), cramming all invoices into **one logical partition**. Fine at small scale, but as invoice volume grows this partition becomes a read/write hotspot (classic hot partition).

A more robust approach is **time-bucketing** to spread the load:

```
GSI2PK = "INVOICE#<YYYY-MM>"     # Bucket by month
GSI2SK = "<issue_date>#<invoice_id>"
```

Querying a month's invoices hits the corresponding partition directly; cross-month range queries query multiple buckets concurrently at the application layer and merge. The bucketing granularity (by month/day/supplier) depends on the actual write rate, which is a point to confirm via load testing before going live.

---

## 8. Summary

- **Business-table co-located partition**: the core query is a single primary-key `Query`, no join, no GSI.
- **SK with zero-padded date**: invoices are naturally ordered, and zero-change room is reserved for future date-range queries.
- **amount as String throughout**: precision-first (JS has no Decimal), store/output both as string, consumers parse as needed.
- **Sync state is independent**: the `SyncState` table records the cursor and the RUNNING/SUCCESS/FAILED status of each scheduled task.
- **Raw archival decoupled**: the business item only stores `raw_file_id`, and the `FileMetadata` table manages the S3 path, hash, and signing entry point.
- **GSI left blank**: not adding one currently is intentional; the index scheme and hot-partition tradeoffs for future extension are written out above.
