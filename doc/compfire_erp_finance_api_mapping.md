# Campfire ERP 财务数据对接接口与字段说明

整理日期：2026-06-09

## 1. 结论

公司管理后台需要对接 Campfire ERP 的财务数据时，合同、发票、供应商、应付账单、收入确认、总账交易、银行账户等核心数据都可以通过 API 获取。

推荐优先对接这些读取接口：

| 业务数据 | 是否可获取 | 主要接口 | 用途 |
|---|---:|---|---|
| 合同 | 是 | `GET /rr/api/v1/contracts` | 获取合同列表、合同金额、MRR、客户、实体、部门、合同周期等 |
| 合同详情 | 是 | `GET /rr/api/v1/contracts/{id}` | 获取单个合同详情 |
| 合同里程碑 | 是 | `GET /rr/api/v1/contracts/{contract_id}/milestones` | 获取合同收入确认里程碑 |
| 合同订阅 | 是 | `GET /rr/api/v1/contracts/{contract_id}/subscriptions` | 获取合同订阅计划 |
| 合同用量收入 | 是 | `GET /rr/api/v1/contracts/{contract_id}/usage` | 获取用量计费/用量收入 |
| 收入交易 | 是 | `GET /rr/api/v1/revenue-transactions` | 获取收入确认交易明细 |
| 客户发票 | 是 | `GET /coa/api/v1/invoice/` | 获取应收发票列表、金额、状态、客户、合同、行项目 |
| 发票详情 | 是 | `GET /coa/api/v1/invoice/{id}/` | 获取单张发票详情 |
| 供应商/客户 | 是 | `GET /coa/api/vendor` | 获取 vendor/customer 主数据、联系人、地址、税务信息、付款条款 |
| 供应商详情 | 是 | `GET /coa/api/vendor/{id}` | 获取单个供应商/客户详情 |
| 应付账单 | 是 | `GET /coa/api/v1/bill/` | 获取 AP bill 列表，支持状态、供应商、实体、日期过滤 |
| 应付账单详情 | 是 | `GET /coa/api/v1/bill/{id}/` | 获取 bill 明细、行项目、付款记录、附件、会计分录引用 |
| 总账交易 | 是 | `GET /coa/api/transaction` | 获取 GL transaction log / chart transactions |
| 财务报表 | 是 | Balance Sheet / Income Statement / Cash Flow / Trial Balance / General Ledger | 获取标准财务报表 |
| 银行账户 | 是 | `GET /ca/api/account` | 获取银行账户、余额、银行识别信息 |

## 2. 通用规则

### 2.1 Base URL

```text
https://api.meetcampfire.com
```

### 2.2 认证方式

请求头使用 Token 认证：

```http
Authorization: Token <api-key>
```

### 2.3 分页

大多数列表接口返回分页结构：

| 字段 | 类型 | 中文含义 |
|---|---|---|
| `count` | integer | 总记录数 |
| `results` | array | 当前页数据列表 |
| `next` | string/null | 下一页 URL |
| `previous` | string/null | 上一页 URL |

常用查询参数：

| 参数 | 中文含义 |
|---|---|
| `limit` | 每页数量 |
| `offset` | 从第几条开始返回 |
| `sort` 或 `ordering` | 排序字段，部分接口使用 `sort`，部分接口可能使用 DRF 风格排序 |
| `q` | 搜索关键字 |

### 2.4 增量同步与删除数据

多个核心接口支持：

| 参数 | 中文含义 |
|---|---|
| `last_modified_at__gte` | 获取修改时间大于等于指定时间的记录 |
| `last_modified_at__lte` | 获取修改时间小于等于指定时间的记录 |
| `include_deleted=true` | 只返回已删除记录 |

注意：`include_deleted=true` 通常不是“包含已删除 + 未删除”，而是“只返回已删除”。已删除记录一般只包含 `id`、`is_deleted=true`、`deleted_at`、`last_modified_at` 等极少字段。

## 3. 合同 Contracts

### 3.1 列表接口

```http
GET /rr/api/v1/contracts
```

用途：获取合同列表，可用于后台展示客户合同、合同金额、合同周期、MRR、递延收入、自动续约、合同来源等。

文档链接：https://docs.campfire.ai/api-reference/revenue-recognition/list-contracts

### 3.2 常用查询参数

| 参数 | 中文含义 |
|---|---|
| `include_deleted` | 是否查询已删除合同；为 `true` 时只返回已删除记录 |
| `last_modified_at__gte` | 增量同步起始时间 |
| `last_modified_at__lte` | 增量同步结束时间 |
| `limit` | 每页数量 |
| `offset` | 分页偏移量 |
| `download` | 触发异步导出，生成合同 CSV 压缩包并邮件发送 |

### 3.3 合同字段

| 字段 | 中文含义 |
|---|---|
| `id` | 合同 ID |
| `entity_name` | 所属实体名称 |
| `entity` | 所属实体 ID |
| `client_name` | 客户名称 |
| `client` | 客户 ID |
| `client_terms` | 客户付款条款 |
| `department_name` | 部门名称 |
| `department` | 部门 ID |
| `parent_department_name` | 上级部门名称 |
| `parent_department` | 上级部门 ID |
| `total_revenue` | 总收入 |
| `total_mrr` | 总 MRR |
| `total_deferred_revenue` | 总递延收入 |
| `total_contract_value` | 合同总价值 |
| `currency` | 合同币种 |
| `entity_currency` | 实体本位币 |
| `exchange_rate` | 汇率 |
| `exchange_rate_book` | 账簿汇率 |
| `contract_start_date` | 合同开始日期 |
| `contract_end_date` | 合同结束日期 |
| `effective_end_date` | 生效结束日期 |
| `working_end_date` | 工作结束日期 |
| `is_evergreen` | 是否 evergreen/无固定终止合同 |
| `evergreen_locked_date` | evergreen 锁定日期 |
| `billing_frequency` | 账单频率，例如 monthly |
| `deal_name` | 交易/商机名称 |
| `deal_id` | 交易/商机 ID |
| `consultant` | 顾问 |
| `closed_date` | 成交日期 |
| `crm_link` | CRM 链接 |
| `contract_link` | 合同链接 |
| `status` | 合同状态，例如 `ACTIVE` |
| `source` | 来源，例如 Salesforce |
| `source_deal_data` | 来源系统交易数据 |
| `auto_renew` | 是否自动续约 |
| `auto_renew_duration` | 自动续约周期 |
| `auto_renew_invoice` | 续约时是否自动生成发票 |
| `auto_send_invoices` | 是否自动发送发票 |
| `auto_apply_customer_stripe_config_to_invoices` | 是否自动应用客户 Stripe 配置 |
| `usage_tiers` | 用量阶梯配置 |
| `minimum_monthly_commitment_amount` | 最低月承诺金额 |
| `minimum_monthly_commitment_quantity` | 最低月承诺数量 |
| `purchase_order_number` | PO 采购订单号 |
| `has_invoices` | 是否已有发票 |
| `has_journal_entries` | 是否有关联 journal entries |
| `has_credit_memos` | 是否有关联 credit memos |
| `journal_entries` | 关联会计分录 ID 列表 |
| `attachments` | 附件列表 |
| `tag_ids` | 标签 ID 列表 |
| `tag_group_ids` | 标签组 ID 列表 |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |
| `is_deleted` | 是否删除 |
| `deleted_at` | 删除时间 |

### 3.4 合同附件字段

| 字段 | 中文含义 |
|---|---|
| `attachments[].id` | 附件 ID |
| `attachments[].name` | 附件名称 |
| `attachments[].url` | 附件 URL |
| `attachments[].s3_path` | S3 路径 |
| `attachments[].s3_content_type` | 文件 MIME 类型 |
| `attachments[].s3_content_length` | 文件大小 |
| `attachments[].created_by_name` | 创建人姓名 |
| `attachments[].created_by_email` | 创建人邮箱 |
| `attachments[].created_at` | 创建时间 |

## 4. 客户发票 Invoices

### 4.1 列表接口

```http
GET /coa/api/v1/invoice/
```

用途：获取应收发票列表，适合管理后台展示客户发票、付款状态、应收余额、合同关联、行项目和税费信息。

文档链接：https://docs.campfire.ai/api-reference/accounts-receivable/list-invoices

### 4.2 常用查询参数

| 参数 | 中文含义 |
|---|---|
| `client` | 按客户 ID 过滤，可重复传多个 |
| `parent_client` | 按父客户 ID 过滤，包含其子客户 |
| `contract` | 按合同 ID 过滤 |
| `entity` | 按实体 ID 过滤，可重复传多个 |
| `currency` | 按币种过滤 |
| `invoice_number` | 按发票号精确过滤 |
| `ref_number` | 按引用号精确过滤 |
| `start_date` | 发票日期起始 |
| `end_date` | 发票日期结束 |
| `paid_date_from` | 付款日期起始 |
| `paid_date_to` | 付款日期结束 |
| `status` | 付款状态/账龄状态 |
| `sentStatus` | 发送状态，`not_sent` 或 `sent` |
| `line_tag_id` | 按发票行标签过滤 |
| `line_tag_group_id` | 按发票行标签组过滤 |
| `q` | 搜索发票号、地址、发票消息、客户名称 |
| `sort` | 排序，默认 `-invoice_date`，支持 `client_name`、`amount_due` 等 |
| `download` | 触发异步 CSV 导出并邮件发送 |
| `limit` / `offset` | 分页 |

### 4.3 发票主字段

| 字段 | 中文含义 |
|---|---|
| `id` | 发票 ID |
| `invoice_number` | 发票号 |
| `status` | 发票/付款状态 |
| `past_due_days` | 逾期天数 |
| `client` | 客户 ID |
| `client_name` | 客户名称 |
| `client_email` | 客户邮箱 |
| `client_invoice_message` | 客户发票消息 |
| `entity` | 实体 ID |
| `entity_name` | 实体名称 |
| `entity_currency` | 实体币种 |
| `entity_invoice_message` | 实体发票消息 |
| `contract` | 关联合同 ID |
| `contract_name` | 关联合同名称 |
| `contract_custom_fields` | 合同自定义字段 |
| `invoice_date` | 发票日期 |
| `due_date` | 到期日期 |
| `sent_date` | 发送日期 |
| `last_sent_at` | 最近发送时间 |
| `auto_sent_at` | 自动发送时间 |
| `paid_date` | 付款完成日期 |
| `uncollectible_date` | 坏账/不可收回日期 |
| `voided_date` | 作废日期 |
| `period_start` | 服务/账单周期开始 |
| `period_end` | 服务/账单周期结束 |
| `item_date` | 项目日期 |
| `total_amount` | 发票总金额 |
| `amount_paid` | 已付金额 |
| `amount_due` | 应收余额 |
| `discount` | 折扣 |
| `payment_term_applied_discount` | 付款条款应用折扣 |
| `currency` | 币种 |
| `exchange_rate` | 汇率 |
| `exchange_rate_book` | 账簿汇率 |
| `billing_address` | 账单地址 |
| `billing_addressee` | 账单收件人 |
| `shipping_address` | 收货地址 |
| `shipping_addressee` | 收货收件人 |
| `shipping_date` | 发货日期 |
| `ref_number` | 引用号 |
| `purchase_order_number` | PO 采购订单号 |
| `message_on_invoice` | 发票备注/展示消息 |
| `location_of_sale` | 销售地点 |
| `vat_number` | VAT 税号 |
| `tax_rate` | 税率 ID |
| `tax_rate_name` | 税率名称 |
| `tax_rate_value` | 税率值 |
| `payment_term` | 付款条款 ID |
| `payment_term_name` | 付款条款名称 |
| `revenue_transactions` | 关联收入交易 ID 列表 |
| `journal_entry` | 关联 journal entry |
| `ar_account` | 应收科目 ID |
| `bad_debt_journal_entry` | 坏账 journal entry |
| `voided_journal_entry` | 作废 journal entry |
| `entity_transfer_journal_entry` | 实体转移 journal entry |
| `source` | 来源系统 |
| `source_id` | 来源系统 ID |
| `source_file` | 来源文件 ID |
| `integration_id` | 集成 ID |
| `integration_context` | 集成上下文 |
| `invoice_language` | 发票语言 |
| `invoice_labels` | 发票标签 |
| `warning_message` | 警告信息 |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |
| `is_deleted` | 是否删除 |
| `deleted_at` | 删除时间 |

### 4.4 Stripe / 税务集成字段

| 字段 | 中文含义 |
|---|---|
| `use_stripe_auto_bill` | 是否使用 Stripe 自动扣款 |
| `client_use_stripe_auto_bill` | 客户是否启用 Stripe 自动扣款 |
| `stripe_connection` | Stripe 连接 ID |
| `stripe_connection_name` | Stripe 连接名称 |
| `stripe_connection_entity` | Stripe 连接实体 |
| `stripe_connection_billing_portal_enabled` | Stripe billing portal 是否启用 |
| `stripe_payment_link_id` | Stripe Payment Link ID |
| `stripe_payment_intent_id` | Stripe Payment Intent ID |
| `stripe_invoice_id` | Stripe Invoice ID |
| `stripe_pdf_url` | Stripe 发票 PDF URL |
| `stripe_payment_link` | Stripe 支付链接 |
| `avalara_connection` | Avalara 连接 ID |
| `avalara_connection_name` | Avalara 连接名称 |
| `avalara_connection_company` | Avalara 公司 |
| `anrok_connection` | Anrok 连接 ID |
| `anrok_transaction_id` | Anrok transaction ID |
| `sphere_connection` | Sphere 连接 ID |

### 4.5 发票行项目字段

| 字段 | 中文含义 |
|---|---|
| `lines[].id` | 发票行 ID |
| `lines[].product` | 产品 ID |
| `lines[].product_name` | 产品名称 |
| `lines[].product_bundle` | 产品包 ID |
| `lines[].product_bundle_name` | 产品包名称 |
| `lines[].stripe_product_id` | Stripe 产品 ID |
| `lines[].product_is_taxable` | 产品是否应税 |
| `lines[].service_date` | 服务日期 |
| `lines[].description` | 行项目描述 |
| `lines[].quantity` | 数量 |
| `lines[].rate` | 单价 |
| `lines[].amount` | 金额 |
| `lines[].tax` | 税额 |
| `lines[].tax_description` | 税费描述 |
| `lines[].discount` | 折扣 |
| `lines[].discount_percentage` | 折扣百分比 |
| `lines[].discount_amount` | 折扣金额 |
| `lines[].currency` | 币种 |
| `lines[].department` | 部门 ID |
| `lines[].department_name` | 部门名称 |
| `lines[].department_code` | 部门编码 |
| `lines[].tags` | 标签对象列表 |
| `lines[].tag_ids` | 标签 ID 列表 |
| `lines[].tag_group_ids` | 标签组 ID 列表 |
| `lines[].anrok_item_id` | Anrok item ID |
| `lines[].sphere_item_id` | Sphere item ID |
| `lines[].created_at` | 创建时间 |
| `lines[].last_modified_at` | 最后修改时间 |

## 5. 供应商/客户 Vendors

### 5.1 列表接口

```http
GET /coa/api/vendor
```

用途：获取供应商和客户主数据。Campfire 的该接口通过 `vendor_type` 区分 `vendor` 和 `customer`。

文档链接：https://docs.campfire.ai/api-reference/company-objects/list-vendors

### 5.2 常用查询参数

| 参数 | 中文含义 |
|---|---|
| `vendor_type` | 类型过滤：`vendor` 或 `customer`，可重复传多个 |
| `external_id` | 按外部 ID 过滤 |
| `include_inactive` | 是否包含 inactive vendors |
| `include_deleted` | 是否查询已删除记录 |
| `last_modified_at__gte` | 增量同步起始时间 |
| `last_modified_at__lte` | 增量同步结束时间 |
| `q` | 搜索名称、DBA、邮箱、公司名；如果是数字也搜索 ID |
| `sort` | 排序，默认 `name`，支持多字段逗号分隔 |
| `limit` / `offset` | 分页 |

### 5.3 Vendor 字段

| 字段 | 中文含义 |
|---|---|
| `id` | 供应商/客户 ID |
| `vendor_type` | 类型，`vendor` 或 `customer` |
| `name` | 名称 |
| `dba` | DBA 名称 |
| `company_name` | 公司名称 |
| `website` | 官网 |
| `first_name` | 联系人名 |
| `last_name` | 联系人姓 |
| `email` | 邮箱 |
| `phone_number` | 电话 |
| `mobile_number` | 手机 |
| `address_street_1` | 地址 1 |
| `address_street_2` | 地址 2 |
| `city` | 城市 |
| `state` | 州/省 |
| `zip_code` | 邮编 |
| `country` | 国家 |
| `billing_address_street_1` | 账单地址 1 |
| `billing_address_street_2` | 账单地址 2 |
| `billing_city` | 账单城市 |
| `billing_state` | 账单州/省 |
| `billing_zip_code` | 账单邮编 |
| `billing_country` | 账单国家 |
| `shipping_addressee` | 收货收件人 |
| `billing_addressee` | 账单收件人 |
| `notes` | 备注 |
| `business_id_ssn` | 企业税号/SSN |
| `is_1099` | 是否 1099 供应商 |
| `vat_number` | VAT 税号 |
| `business_type` | 业务类型 |
| `business_category` | 业务分类 |
| `entity_use_code` | 实体使用代码/税务用途代码 |
| `external_id` | 外部系统 ID |
| `bill_vendor_id` | bill vendor ID |
| `abbreviation` | 简称 |
| `invoice_message` | 发票消息 |
| `invoice_labels` | 发票标签 |
| `invoice_language` | 发票语言 |
| `payment_term` | 付款条款 ID |
| `payment_term_name_display` | 付款条款展示名称 |
| `default_expense_category` | 默认费用科目 |
| `parent` | 父级供应商/客户 ID |
| `parent_name` | 父级名称 |
| `lineage_array` | 层级路径 |
| `vendor_custom_field_1` | 自定义字段 1 ID |
| `vendor_custom_field_1_name` | 自定义字段 1 名称 |
| `customer` | Campfire customer ID |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |
| `is_deleted` | 是否删除 |
| `deleted_at` | 删除时间 |

### 5.4 联系人字段

| 字段 | 中文含义 |
|---|---|
| `contacts[].id` | 联系人 ID |
| `contacts[].name` | 联系人姓名 |
| `contacts[].first_name` | 名 |
| `contacts[].last_name` | 姓 |
| `contacts[].email` | 邮箱 |
| `contacts[].phone_number` | 电话 |
| `contacts[].mobile_number` | 手机 |
| `contacts[].last_modified_at` | 最后修改时间 |
| `contacts[].is_deleted` | 是否删除 |
| `contacts[].deleted_at` | 删除时间 |

### 5.5 Stripe / 税务字段

| 字段 | 中文含义 |
|---|---|
| `stripe_customer_id` | Stripe Customer ID |
| `stripe_connection` | Stripe 连接 ID |
| `stripe_connection_name` | Stripe 连接名称 |
| `stripe_connection_entity` | Stripe 连接实体 |
| `stripe_connection_portal_url` | Stripe Portal URL |
| `stripe_connection_portal_enabled` | Portal 是否启用 |
| `stripe_connection_invoicing_enabled` | Stripe invoicing 是否启用 |
| `use_stripe_auto_bill` | 是否自动扣款 |
| `anrok_customer_id` | Anrok customer ID |

## 6. 应付账单 Accounting Bills

### 6.1 列表接口

```http
GET /coa/api/v1/bill/
```

用途：获取应付账款账单列表，也就是供应商账单/供应商发票。列表页文档说明支持日期、付款状态、供应商、实体、币种、全文搜索、分页、排序和异步导出。

文档链接：https://docs.campfire.ai/api-reference/accounts-payable/list-accounting-bills

注意：该列表接口文档页的 Response 标注为 `No response body`，但详情接口提供了完整字段结构。实际对接时建议先调用列表获取 ID，再用详情接口补齐字段。

### 6.2 常用查询参数

| 参数 | 中文含义 |
|---|---|
| `vendor` | 按供应商 ID 过滤，可重复传多个 |
| `entity` | 按实体 ID 过滤，可重复传多个 |
| `currency` | 按币种过滤 |
| `start_date` | bill_date 起始日期 |
| `end_date` | bill_date 结束日期 |
| `status` | 付款状态/账龄状态 |
| `q` | 搜索邮寄地址、bill number、bill 消息、供应商名称 |
| `sort` | 排序，默认 `-bill_date`，支持 `vendor_name`、`total_amount`、`amount_paid`、`amount_due`、`payment` |
| `download` | 触发异步下载并邮件发送 |
| `include_deleted` | 是否查询已删除记录 |
| `last_modified_at__gte` | 增量同步起始时间 |
| `last_modified_at__lte` | 增量同步结束时间 |
| `limit` / `offset` | 分页，默认 `limit=50`，最大 `1000` |

### 6.3 详情接口

```http
GET /coa/api/v1/bill/{id}/
```

文档链接：https://docs.campfire.ai/api-reference/accounts-payable/retrieve-accounting-bill

### 6.4 Bill 主字段

| 字段 | 中文含义 |
|---|---|
| `id` | Bill ID |
| `bill_number` | Bill 编号 |
| `bill_date` | Bill 日期 |
| `due_date` | 到期日期 |
| `paid_date` | 付款日期 |
| `item_date` | 项目日期 |
| `status` | 状态，例如 `partially_paid` |
| `payment_status` | 付款状态 |
| `past_due_days` | 逾期天数 |
| `vendor` | 供应商 ID |
| `vendor_name` | 供应商名称 |
| `entity` | 实体 ID |
| `entity_name` | 实体名称 |
| `entity_currency` | 实体币种 |
| `mailing_address` | 邮寄地址 |
| `terms` | 条款 |
| `payment_term` | 付款条款 ID |
| `payment_term_name` | 付款条款名称 |
| `message_on_bill` | Bill 备注/消息 |
| `total_amount` | 总金额 |
| `amount_paid` | 已付金额 |
| `amount_due` | 应付余额 |
| `currency` | 币种 |
| `exchange_rate` | 汇率 |
| `exchange_rate_book` | 账簿汇率 |
| `source` | 来源 |
| `source_id` | 来源 ID |
| `source_file` | 来源文件 ID |
| `journal_entry` | 关联 journal entry |
| `payment_journal_entries` | 付款 journal entries |
| `tax_rate` | 税率 ID |
| `custom_fields` | 自定义字段对象 |
| `attachments` | 附件列表 |
| `voided_date` | 作废日期 |
| `voided_journal_entry_order` | 作废 journal entry 编号 |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |

### 6.5 Bill 行项目字段

| 字段 | 中文含义 |
|---|---|
| `lines[].id` | 行项目 ID |
| `lines[].account` | 费用科目 ID |
| `lines[].account_number` | 科目编号 |
| `lines[].account_name` | 科目名称 |
| `lines[].department` | 部门 ID |
| `lines[].department_name` | 部门名称 |
| `lines[].bill_customer` | Bill customer ID |
| `lines[].bill_customer_name` | Bill customer 名称 |
| `lines[].description` | 描述 |
| `lines[].amount` | 金额 |
| `lines[].tax` | 税额 |
| `lines[].tax_description` | 税费描述 |
| `lines[].currency` | 币种 |
| `lines[].source` | 来源 |
| `lines[].source_id` | 来源 ID |
| `lines[].tags` | 标签列表 |
| `lines[].amortization_schedule` | 摊销计划 |
| `lines[].created_at` | 创建时间 |
| `lines[].last_modified_at` | 最后修改时间 |

### 6.6 Bill 付款字段

| 字段 | 中文含义 |
|---|---|
| `payments[].id` | 付款 ID |
| `payments[].amount` | 付款金额 |
| `payments[].payment_date` | 付款日期 |
| `payments[].currency` | 币种 |
| `payments[].payment_transaction_bank_description` | 银行交易描述 |
| `payments[].payment_transaction` | 付款交易 ID |
| `payments[].payment_journal_entry` | 付款 journal entry ID |
| `payments[].payment_journal_entry_order` | 付款 journal entry 编号 |
| `payments[].voided_journal_entry` | 作废 journal entry ID |
| `payments[].voided_journal_entry_order` | 作废 journal entry 编号 |
| `payments[].source` | 付款来源 |
| `payments[].created_at` | 创建时间 |

### 6.7 附件字段

| 字段 | 中文含义 |
|---|---|
| `attachments[].id` | 附件 ID |
| `attachments[].name` | 文件名 |
| `attachments[].file_size` | 文件大小 |
| `attachments[].content_type` | 文件 MIME 类型 |
| `attachments[].url` | 文件 URL |
| `attachments[].created_at` | 创建时间 |

## 7. 收入确认 Revenue Recognition

### 7.1 相关接口

| 数据 | 接口 | 中文说明 |
|---|---|---|
| 收入交易列表 | `GET /rr/api/v1/revenue-transactions` | 获取收入确认交易明细 |
| 收入交易详情 | `GET /rr/api/v1/revenue-transactions/{id}` | 获取单条收入交易 |
| 合同产品 | `GET /rr/api/v1/products` 或目录中的 Contract Products 相关接口 | 获取合同产品/产品包 |
| 合同包 | `GET /rr/api/v1/contract-bundles` | 获取 contract bundle |
| 合同里程碑 | `GET /rr/api/v1/contracts/{contract_id}/milestones` | 获取 milestone 收入确认节点 |
| 合同订阅 | `GET /rr/api/v1/contracts/{contract_id}/subscriptions` | 获取 subscription schedule |
| 合同用量收入 | `GET /rr/api/v1/contracts/{contract_id}/usage` | 获取 usage revenue |

### 7.2 常见字段

收入确认字段会根据具体子接口变化。管理后台一般重点取：

| 字段 | 中文含义 |
|---|---|
| `id` | 记录 ID |
| `contract` | 合同 ID |
| `contract_name` | 合同名称 |
| `client` / `client_name` | 客户 |
| `entity` / `entity_name` | 实体 |
| `product` / `product_name` | 产品 |
| `revenue_amount` 或类似金额字段 | 确认收入金额 |
| `deferred_revenue` 或类似字段 | 递延收入 |
| `recognition_date` 或日期字段 | 收入确认日期 |
| `currency` | 币种 |
| `journal_entry` | 关联会计分录 |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |
| `is_deleted` | 是否删除 |
| `deleted_at` | 删除时间 |

## 8. 银行账户 Bank Accounts

### 8.1 列表接口

```http
GET /ca/api/account
```

用途：获取银行账户列表、余额、账户状态和银行识别信息。

文档链接：https://docs.campfire.ai/api-reference/cash-management/list-bank-accounts

### 8.2 常用查询参数

| 参数 | 中文含义 |
|---|---|
| `chart_of_accounts_account` | 按关联会计科目过滤 |
| `include_deleted` | 是否查询已删除记录 |
| `last_modified_at__gte` | 增量同步起始时间 |
| `last_modified_at__lte` | 增量同步结束时间 |
| `limit` / `offset` | 分页 |

### 8.3 银行账户字段

| 字段 | 中文含义 |
|---|---|
| `id` | 银行账户记录 ID |
| `account_id` | 银行账户 UUID |
| `name` | 账户名称 |
| `nickname` | 账户昵称 |
| `status` | 账户状态 |
| `currency` | 币种 |
| `available_balance` | 可用余额 |
| `current_balance` | 当前余额 |
| `institution_id` | 金融机构 ID |
| `source` | 来源 |
| `external_account_id` | 外部账户 ID |
| `aba_routing_number` | ABA routing number |
| `swift_bic` | SWIFT/BIC |
| `entity` | 实体 ID |
| `entity_name` | 实体名称 |
| `department` | 部门 ID |
| `department_name` | 部门名称 |
| `chart_of_accounts_account` | 关联会计科目 ID |
| `chart_of_accounts_account_name` | 关联会计科目名称 |
| `account_type` | 账户类型 |
| `account_subtype` | 账户子类型 |
| `account_cashflow_classification` | 现金流分类 |
| `type_name` | 类型名称 |
| `subtype_name` | 子类型名称 |
| `cashflow_classification_name` | 现金流分类名称 |
| `tag_ids` | 标签 ID 列表 |
| `tag_group_ids` | 标签组 ID 列表 |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |
| `is_deleted` | 是否删除 |
| `deleted_at` | 删除时间 |

## 9. 总账交易与财务报表

### 9.1 总账交易

```http
GET /coa/api/transaction
```

用途：获取 chart transactions / GL transaction log。适合后台做财务流水、凭证、科目余额、交易追踪。

常见关注字段：

| 字段 | 中文含义 |
|---|---|
| `id` | 交易 ID |
| `date` / `transaction_date` | 交易日期 |
| `account` / `account_name` / `account_number` | 科目 |
| `debit` | 借方金额 |
| `credit` | 贷方金额 |
| `amount` | 金额 |
| `currency` | 币种 |
| `entity` / `entity_name` | 实体 |
| `department` / `department_name` | 部门 |
| `vendor` / `vendor_name` | 供应商/客户 |
| `journal_entry` | 会计分录 |
| `description` | 描述 |
| `source` / `source_id` | 来源系统 |
| `created_at` | 创建时间 |
| `last_modified_at` | 最后修改时间 |

### 9.2 财务报表

API Reference 目录中包含这些报表接口：

| 报表 | 中文说明 |
|---|---|
| `GET Get Balance Sheet` | 资产负债表 |
| `GET Get Comparative Balance Sheet` | 对比资产负债表 |
| `GET Get Income Statement` | 利润表 |
| `GET Get Comparative Income Statement` | 对比利润表 |
| `GET Get Cash Flow` | 现金流量表 |
| `GET Get Cash Flow Activity` | 现金流活动 |
| `GET Get Trial Balance` | 试算平衡表 |
| `GET Get General Ledger` | 总账 |
| `GET Get Cash Basis Income Statement` | 现金制利润表 |
| `GET Get Cash Basis Operating Statement` | 现金制经营报表 |

## 10. 后台对接建议

### 10.1 建议同步顺序

1. 同步基础资料：`entity`、`department`、`chart of accounts`、`vendor/customer`。
2. 同步合同：`contracts`、`milestones`、`subscriptions`、`usage revenue`。
3. 同步发票：`invoice` 列表和详情。
4. 同步应付账单：`bill` 列表和详情。
5. 同步收入交易与总账交易：`revenue-transactions`、`transaction`。
6. 同步银行账户和银行交易，用于现金管理和对账。

### 10.2 建议入库主键

| 数据 | 主键建议 |
|---|---|
| 合同 | `contract.id` |
| 发票 | `invoice.id`，同时保留 `invoice_number` |
| 发票行 | `invoice.lines[].id` |
| 供应商/客户 | `vendor.id`，同时保留 `external_id` |
| 应付账单 | `bill.id`，同时保留 `bill_number` |
| 应付账单行 | `bill.lines[].id` |
| 应付账单付款 | `bill.payments[].id` |
| 银行账户 | `account.id`，同时保留 `account_id` UUID |
| 总账交易 | `transaction.id` |

### 10.3 增量同步策略

推荐每类数据维护一个同步游标：

```text
last_successful_sync_at
```

同步时：

```text
?last_modified_at__gte=<last_successful_sync_at>&limit=100&offset=0
```

处理删除数据时：

```text
?include_deleted=true&last_modified_at__gte=<last_successful_sync_at>&limit=100&offset=0
```

### 10.4 注意事项

| 注意点 | 说明 |
|---|---|
| 删除数据 | `include_deleted=true` 通常只返回删除记录，不返回 active 记录 |
| 字段为空 | 日期、金额、外部系统字段、Stripe 字段都可能为空 |
| 币种 | 多币种场景要同时保存 `currency`、`exchange_rate`、`exchange_rate_book` |
| 发票和合同关系 | 发票字段里有 `contract`、`contract_name`，可关联合同 |
| 发票和收入关系 | 发票字段里有 `revenue_transactions`，可关联收入确认明细 |
| 账单和供应商关系 | Bill 字段里有 `vendor`、`vendor_name` |
| 会计分录 | 发票、Bill、收入交易、总账交易都会关联 `journal_entry` |
| 列表与详情差异 | 列表字段可能少于详情字段；重要业务对象建议补调详情接口 |

## 11. 资料来源

- API Reference 总目录：https://docs.campfire.ai/api-reference
- 文档索引：https://docs.campfire.ai/llms.txt
- List Contracts：https://docs.campfire.ai/api-reference/revenue-recognition/list-contracts
- List Invoices：https://docs.campfire.ai/api-reference/accounts-receivable/list-invoices
- List Vendors：https://docs.campfire.ai/api-reference/company-objects/list-vendors
- List Accounting Bills：https://docs.campfire.ai/api-reference/accounts-payable/list-accounting-bills
- Retrieve Accounting Bill：https://docs.campfire.ai/api-reference/accounts-payable/retrieve-accounting-bill
- List Bank Accounts：https://docs.campfire.ai/api-reference/cash-management/list-bank-accounts

