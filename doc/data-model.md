# DynamoDB 数据模型设计

> Campfire ERP 财务数据查询服务 —— 业务查询表、文件元数据表、同步状态表的分离设计。

---

## 1. 设计思路：访问模式驱动建模

DynamoDB 不是关系型数据库，建模的第一步不是「实体有哪些字段」，而是**先列清楚要支持哪些查询**，再让表结构去贴合查询。

本练习当前**唯一的访问模式**是：

> **按 `supplier_id` 查询该供应商的所有发票。**

围绕这一条，**业务查询表内部**采用共置分区设计：把供应商和它的发票放进同一张业务表、同一个分区，让核心查询退化成「一次 `Query`、无 join、无 GSI」。

但系统不是把所有东西都塞进业务表。物理表按职责拆成三张：

| 表 | 职责 |
|----|------|
| `CampfireFinance` | 供应商 / 发票查询摘要 |
| `FileMetadata` | `file_id` 到 S3 bucket/key/hash/size 的映射 |
| `SyncState` | 同步 cursor 与每次定时任务运行状态 |

> 「供应商 / 发票」这两个词与 Campfire 的真实数据语义并非一一对应，详见 [§2 与 Campfire 语义的对应](#2-与-campfire-语义的对应有意简化)。

---

## 2. 与 Campfire 语义的对应（有意简化）

题目用的是「供应商（suppliers）/ 发票（invoices）」这组词，但 Campfire ERP 实际上把这类数据分在**两条相互独立的业务线**上。建模前先把这层对应关系讲清楚，避免「supplier 查 invoice」被误解成对接了错误的接口。

### 2.1 Campfire 的两侧

| 业务侧 | 主体 | 单据 | 列表接口 | 过滤参数 | 含义 |
|--------|------|------|----------|----------|------|
| **AP 应付** | `vendor`（供应商） | `bill`（应付账单 / 供应商账单） | `GET /coa/api/v1/bill/` | `vendor` | 公司**欠供应商**的钱 |
| **AR 应收** | `customer`（客户） | `invoice`（客户发票） | `GET /coa/api/v1/invoice/` | `client` | **客户欠公司**的钱 |

关键区分：在 Campfire 里，`invoice` 是**开给客户**的应收发票，挂在 `customer` 下、用 `client` 过滤；而「**某个供应商的单据**」其实是 `bill`，挂在 `vendor` 下、用 `vendor` 过滤。

### 2.2 题目「按 supplier_id 查发票」对应哪一侧

按字面语义——**供应商**名下的**单据**——最贴近的是 **AP 应付侧的 `vendor → bill`**，而不是 `invoice`。也就是说，若要严格对齐 Campfire，本服务的实体更应命名为 `vendor` + `bill`，数据源接 `GET /coa/api/v1/bill/?vendor=<id>`。

### 2.3 为什么仍保留抽象的 `supplier` + `invoice` 命名

1. **贴合题面**：题目交付要求明确写「供应商（suppliers）/ 发票（invoices）」，保留这组词让交付物和题目直接对得上。
2. **不真接 Campfire**：本练习用 seed / mock 数据，聚焦的是**建模 + 部署链路 + 同步骨架**，而非真实字段对齐。实体名是 `supplier/invoice` 还是 `vendor/bill`，对业务表主键设计、查询方式、同步流程**毫无影响**。
3. **可无侵入替换**：真实接入时，差异完全被**同步层的 fetcher 吸收**（见 §6 与 `src/sync-erp/fetcher.ts`）——只需把 `GET /coa/api/v1/bill/` 的响应字段映射成业务表的 `INVOICE#` item，主键、查询、对外 DTO 一律不动。

### 2.4 真实接入时的字段映射（参考）

以 AP 应付侧为例，`bill` → 本表发票 item 的对应关系大致是：

| 本表字段 | Campfire `bill` 字段 | 说明 |
|----------|----------------------|------|
| `supplier_id` | `vendor` | 供应商 ID |
| `invoice_id` | `id` | 同时建议保留 `bill_number` |
| `amount` | `total_amount` | 多币种另存 `currency` / `exchange_rate` |
| `currency` | `currency` | |
| `issue_date` | `bill_date` | 用于 SK 的零填充日期前缀 |
| `status` | `status` / `payment_status` | 如 `partially_paid` |

> 完整字段清单见 `doc/compfire_erp_finance_api_mapping.md` §6（Bill）与 §5（Vendor）。

---

## 3. 表结构（实体与主键）

### 3.1 CampfireFinance：业务查询表

**表名**：`<stack>-CampfireFinance`

**主键**：复合主键 `PK`（分区键）+ `SK`（排序键），均为 `String`。

**计费模式**：`PAY_PER_REQUEST`（按需）—— 契合 Free Tier，零容量规划、零运维。

### 主键约定

| 实体 | PK | SK |
|------|----|----|
| 供应商 | `SUPPLIER#<supplier_id>` | `METADATA` |
| 发票 | `SUPPLIER#<supplier_id>` | `INVOICE#<issue_date>#<invoice_id>` |

**关键点**：供应商元数据和它的所有发票**共用同一个 PK**，因此天然聚合在同一个分区里，一次主键 `Query` 即可命中（查询接口对该 `Query` 做服务端分页，见 §4）。

### 供应商 item 示例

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

### 发票 item 示例

```
PK            = "SUPPLIER#SUP001"
SK            = "INVOICE#2026-06-08#INV001"
entity_type   = "INVOICE"
supplier_id   = "SUP001"
invoice_id    = "INV001"
amount        = "1234.56"        # 以 String 存储，保精度（详见 §5）
currency      = "USD"
issue_date    = "2026-06-08"
status        = "PAID"
last_modified_at = "2026-06-08T10:00:00Z"
raw_file_id   = "raw_20260609T055723495Z_invoices_0001"
```

> `entity_type` 字段不参与主键，但能让人和程序一眼区分 item 类型，也方便未来按类型做投影或过滤。

### 3.2 FileMetadata：文件元数据表

业务 item 不直接保存 S3 bucket/key，只保存 `raw_file_id`。真实路径、hash、大小、content-type
等归 file 模块统一管理：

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

访问原文时走 file service：

```
file_id → FileMetadata → S3 bucket/key → presigned URL
```

这样业务表、前端和 API 都只认 `file_id`，不会泄漏物理存储路径。

### 3.3 SyncState：同步状态表

同步状态表用 `sync_key` 作为分区键。三类记录：

| 用途 | sync_key |
|------|----------|
| 同步游标 | `CURSOR#<entity>` |
| 同步运行 | `RUN#<sync_run_id>` |
| page 投影状态 | `RUN#<sync_run_id>#PAGE#<entity>#<page_no>` |

游标 item：

```
sync_key                 = "CURSOR#INVOICE"
entity_type              = "SYNC_CURSOR"
entity                   = "INVOICE"
last_successful_sync_at  = "2026-06-09T00:00:00.000Z"
updated_at               = "2026-06-09T00:00:00.000Z"
```

每次 EventBridge 触发同步都会有一条运行状态记录，便于不进 CloudWatch 也能看任务结果：

```
sync_key            = "RUN#20260609T055723495Z"
entity_type         = "SYNC_RUN"
sync_run_id         = "20260609T055723495Z"
status              = "QUEUED"         # RUNNING / QUEUED / SUCCESS / PARTIAL_FAILED / FAILED
cursor_from         = "2026-06-08T10:00:00Z"
cursor_to           = "2026-06-09T05:57:23.495Z"
candidate_cursor    = "2026-06-09T05:57:23.495Z"  # 入队路径暂存的候选游标，待全部 PROJECTED 后才提升为 CURSOR#
cursor_promoted     = false            # 候选游标是否已提升为真正的 CURSOR#（保证只提升一次，幂等）
projected_pages     = 0                # 已投影成功的 page 数（由 ProjectRaw 累加）
failed_pages        = 0                # 投影失败的 page 数
raw_files_archived  = 6
pages_queued        = 6
started_at          = "2026-06-09T05:57:23.495Z"
finished_at         = "2026-06-09T05:57:23.500Z"
```

状态流转：`RUNNING`（开始）→ `QUEUED`（page 全部入队，候选游标待定）→ 随 ProjectRaw 投影进展，
全部 page `PROJECTED` 时升 `PROJECTED` 并提升候选游标为 `CURSOR#`；任一 page 耗尽重试进 DLQ
则停在 `PARTIAL_FAILED`，游标原地不动，下轮安全重拉。Ingest 自身异常则写 `status="FAILED"`，
并带 `error_type` / `error_message`。无 page 入队的内联路径直接 `SUCCESS` 并即时推进游标。

page 投影状态示例：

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

## 4. 核心查询如何落地

```ts
// 伪代码，实际见 src/get-invoices/repository.ts
new QueryCommand({
  TableName,
  KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
  ExpressionAttributeValues: {
    ":pk": `SUPPLIER#${supplierId}`,
    ":skPrefix": "INVOICE#",
  },
  Limit: limit,                       // 单页大小（API 的 limit，默认 25、上限 100）
  ExclusiveStartKey: exclusiveStartKey, // 续页起点（解码自 API 的不透明 cursor）
});
```

- `PK = "SUPPLIER#<supplier_id>"` 锁定该供应商的分区。
- `begins_with(SK, "INVOICE#")` 过滤掉 `METADATA` 行，只取发票。
- 整个查询走**主键**，是 DynamoDB 最高效的读取方式，**不触发 Scan、不需要 GSI**。

### 服务端分页（Limit + ExclusiveStartKey）

查询接口做的是**真正的服务端分页**，而非「取全后内存切片」：

- `begins_with(SK, "INVOICE#")` 是 **key condition**（不是 filter expression），所以 DynamoDB 的
  `Limit` 直接作用在发票行上——单页恰好返回 `limit` 条发票，不会出现「被 `METADATA` 行占额度、
  本页凑不满」的问题。
- `LastEvaluatedKey`（即下一页的 `ExclusiveStartKey`）由服务层用 **base64url 编码 JSON** 包成
  **不透明 cursor** 返回给调用方（响应字段 `next_cursor`）。调用方原样回传即可续页，无需也不应
  依赖其内部是 DynamoDB 主键这一形状。到末页时 `next_cursor=null`。
- 这样单供应商发票数到千级时，Lambda 也只把**一页**读进内存，不会一次性把整个分区拉回来。
  服务端不预先统计总数，响应里的 `count` 是**本页**条数。

### 为什么把 `issue_date` 放进 SK

SK 形如 `INVOICE#<issue_date>#<invoice_id>`，带来三个好处：

1. **结果天然按日期有序**：DynamoDB 在分区内按 SK 字典序存储，发票自动按开票日期排列。
2. **未来支持日期范围查询零改造**：`begins_with(SK, "INVOICE#2026-06")` 即可取某月发票，无需新建索引。
3. **排序方向可控**：`Query` 默认升序（最早在前）；演示「最新发票在前」时传 `ScanIndexForward=False` 即可。

> **格式约定（重要）**：`issue_date` 必须是**零填充的 ISO `YYYY-MM-DD`**。字典序排序依赖固定宽度——`2026-06-08` 能正确排在 `2026-12-01` 之前，而 `2026-6-8` 这种非零填充写法会破坏排序。seed 数据与写入路径都必须遵守这一格式。

---

## 5. 金额（amount）存储策略

财务金额对精度敏感，绝不能用二进制浮点近似。本项目（Node.js + TypeScript）的策略是：

```
DynamoDB 中以 String 存储  →  DocumentClient 原样读出为 string  →  对外原样输出 string
```

- **为什么用 String 而非 Number**：JavaScript 只有 IEEE-754 双精度 `number`，没有 Python `Decimal` 那样的精度安全类型。`@aws-sdk/lib-dynamodb` 的 DocumentClient 默认把 DynamoDB Number 解码成 JS `number`，大额或多位小数会丢精度（经典 `0.1 + 0.2`）。把 amount 以 **String 属性**存储，从入库到出库全程不经过 `number`，零精度损失。
- **存取一致**：seed 脚本与同步 Lambda 写入时 amount 都按字符串落表，查询 Lambda 读出即字符串，转换层（serializers）只做兜底——若历史数据混入 number 也转成 string，不把误差泄露给调用方。
- **代价（有意取舍）**：API 返回的 `amount` 是字符串（如 `"1234.56"`），调用方若要数值运算需自行 `parseFloat` 或用 decimal 库解析。这是「精度优先」的自觉选择。
- **若未来要在 DynamoDB 侧做金额聚合/比较**：String 无法直接参与数值条件。届时可改用 `wrapNumbers` 选项把 Number 读成可控的字符串包装类型，或在应用层用 decimal 库聚合——但当前唯一访问模式只是「取出展示」，String 最简且最安全。

---

## 6. ERP 增量同步：游标建模与写入路径

seed 脚本只是「一次性灌底数据」。真实场景里，数据要**持续从 Campfire ERP 增量入库**——
这条路径拆成两段：Ingest Lambda 负责把 ERP 原文可靠落地并投递 SQS，ProjectRaw Lambda
负责从 S3 原文投影出查询模型。业务摘要写 `CampfireFinance`，文件元数据写 `FileMetadata`，
游标和运行状态写 `SyncState`。

### 同步写入路径（与查询共用 item 结构）

```
EventBridge(定时) → Ingest Lambda
  1. 从 SyncState 读游标 (sync_key=CURSOR#INVOICE)，首次为空表示全量
  2. 向 SyncState 写 RUN#<run_id> 状态为 RUNNING
  3. 按 last_modified_at__gte=<游标> 翻页拉取 ERP 活跃记录
  4. 每个 ERP page 原文先归档到 S3，并写 FileMetadata
  5. 投递 SQS 消息：{ sync_run_id, entity, page_no, raw_file_id }
  6. raw page 全部归档并入队后，把候选游标(cursor_to)记在 RUN#<run_id> 上、状态写 QUEUED
     —— 注意此刻【不】推进 CURSOR#，投影尚未发生

SQS → ProjectRaw Lambda
  7. 按 raw_file_id 读取 FileMetadata，再从 S3 读取原文 page
  8. 映射并幂等 upsert 到 CampfireFinance（带 last_modified_at 版本守卫），只带 raw_file_id
  9. include_deleted page 写 tombstone（is_deleted=true + deleted_at + last_modified_at）
 10. 为每个 page 写 PROJECTED / FAILED 状态，失败交给 SQS 重试 / DLQ
 11. 该 run 全部 page PROJECTED（零失败）后，才把候选游标提升为 CURSOR#INVOICE
```

关键取舍：

- **原文先归档，异步投影**：S3 raw 是已摄入 ERP payload 的事实源；`CampfireFinance` 是查询投影。
- **按 page 重试**：映射失败只影响单个 raw page，SQS 可重试并最终进入 DLQ，不需要整轮重新拉 ERP。
- **幂等 + 版本守卫**：ProjectRaw 用 `PutItem` 按主键覆盖，且加 `ConditionExpression`——
  仅当传入记录的 `last_modified_at >= 表中已存值`（或该 item 尚不存在）才允许覆盖。
  这解决一个真实隐患：active 投影与 deleted 投影走【同一条 standard SQS 队列】，
  standard SQS 不保证投递顺序，一条「旧的活跃 upsert」可能晚于「tombstone」到达，
  无守卫时会把已删除发票覆盖**复活**。有了版本守卫，过期写入被
  `ConditionalCheckFailedException` 拒为 no-op，投影与 SQS 顺序无关、可任意重放。
- **游标推进边界（关键，避免丢数据）**：cursor【不】在「入队那一刻」推进。若入队即推进，
  而某个 page 投影耗尽 SQS 重试进了 DLQ，cursor 已越过这些记录、下轮又不回源 ERP，数据就永久漏了。
  正确做法：入队后只把候选游标记在 `RUN#` 上（状态 QUEUED），待该 run **全部 page 都 PROJECTED**
  才把候选游标提升为 `CURSOR#`；任一 page 进 DLQ → run 停在 `PARTIAL_FAILED`，cursor 原地不动，
  下轮从 ERP 安全重拉。重拉安全的前提正是上一条的版本守卫（重复/乱序投影结果一致）。
  `CURSOR#` 自身的写入也是前向单调的（`ConditionExpression` 拒绝回退），防并发 run 把游标改小。
- **删除是软删**：写 tombstone 而非物理删，保留审计痕迹。注意 Campfire 的 `include_deleted=true`
  通常只回极少字段（`id`/`deleted_at`/...），不含 `supplier_id`/`issue_date`，而定位本表
  `INVOICE#` 的 SK 又恰需这两者——这是真实缺口，生产实现需靠 GSI（按 `invoice_id` 反查，见 §7）
  或维护 `id→SK` 映射补齐。本练习的 mock 在快照里直接带上这两个字段，把缺口讲清而非掩盖。

---

## 7. GSI 决策

### 当前：不需要 GSI

当前唯一访问模式是「按 `supplier_id` 列出发票」。由于发票 item 与供应商**共置在同一分区**，该查询直接由**表主键**服务，**无需任何 GSI**。

加 GSI 会带来额外的写放大与成本，在没有第二种访问模式之前，加它是过度设计。**「不加 GSI」是有意的决策，不是遗漏。**

### 未来扩展：何时加、怎么加

| 新访问模式 | 方案 | 注意事项 |
|-----------|------|---------|
| 按 `invoice_id` 全局反查发票 | 加 GSI1：`GSI1PK = INVOICE#<invoice_id>`，投影所需属性 | 发票号需全局唯一；写入时多维护一组索引键 |
| 按 `sync_run_id` 列出全部 raw files | FileMetadata 加 GSI：`sync_run_id` | 当前只需按 file_id GetItem，暂不加 |
| 按日期范围做全局查询（跨供应商） | 加 GSI2：`GSI2PK = <分桶键>`，`GSI2SK = <issue_date>#<invoice_id>` | **热分区风险，见下** |

#### 全局日期查询的热分区警告

最朴素的做法是 `GSI2PK = "INVOICE"`（单一常量），把所有发票塞进**同一个逻辑分区**。规模小没问题，但发票量上去后，这个分区会成为读写热点（经典 hot partition）。

更稳的做法是**按时间分桶**，把负载摊开：

```
GSI2PK = "INVOICE#<YYYY-MM>"     # 按月分桶
GSI2SK = "<issue_date>#<invoice_id>"
```

查某月发票直接命中对应分区；跨月范围查询在应用层并发查多个桶再合并。分桶粒度（按月/按天/按供应商）取决于实际写入速率，这是上线前需要压测确认的点。

---

## 8. 小结

- **业务表共置分区**：核心查询是一次主键 `Query`，无 join、无 GSI。
- **SK 带零填充日期**：发票天然有序，且为未来的日期范围查询预留了零改造空间。
- **amount 全程 String**：精度优先（JS 无 Decimal），存/出都用 string，消费方按需解析。
- **同步状态独立**：`SyncState` 表记录 cursor 与每次定时任务的 RUNNING/SUCCESS/FAILED 状态。
- **原文归档解耦**：业务 item 只存 `raw_file_id`，`FileMetadata` 表管理 S3 path、hash 与加签入口。
- **GSI 留白**：当前不加是有意为之；未来扩展的索引方案与热分区取舍已在上面写清。
