# Campfire ERP Finance Data Integration Interfaces and Field Reference

Compiled date: 2026-06-09

## 1. Conclusion

When the company's admin backend needs to integrate Campfire ERP finance data, core data such as contracts, invoices, vendors, accounts payable bills, revenue recognition, general ledger transactions, and bank accounts can all be retrieved via the API.

The recommended read interfaces to integrate first:

| Business Data | Available | Main Interface | Purpose |
|---|---:|---|---|
| Contracts | Yes | `GET /rr/api/v1/contracts` | Retrieve contract list, contract amount, MRR, client, entity, department, contract period, etc. |
| Contract Details | Yes | `GET /rr/api/v1/contracts/{id}` | Retrieve a single contract's details |
| Contract Milestones | Yes | `GET /rr/api/v1/contracts/{contract_id}/milestones` | Retrieve contract revenue recognition milestones |
| Contract Subscriptions | Yes | `GET /rr/api/v1/contracts/{contract_id}/subscriptions` | Retrieve contract subscription plans |
| Contract Usage Revenue | Yes | `GET /rr/api/v1/contracts/{contract_id}/usage` | Retrieve usage-based billing / usage revenue |
| Revenue Transactions | Yes | `GET /rr/api/v1/revenue-transactions` | Retrieve revenue recognition transaction details |
| Customer Invoices | Yes | `GET /coa/api/v1/invoice/` | Retrieve AR invoice list, amount, status, client, contract, line items |
| Invoice Details | Yes | `GET /coa/api/v1/invoice/{id}/` | Retrieve a single invoice's details |
| Vendor/Customer | Yes | `GET /coa/api/vendor` | Retrieve vendor/customer master data, contacts, address, tax info, payment terms |
| Vendor Details | Yes | `GET /coa/api/vendor/{id}` | Retrieve a single vendor/customer's details |
| Accounts Payable Bills | Yes | `GET /coa/api/v1/bill/` | Retrieve AP bill list, supports filtering by status, vendor, entity, date |
| Bill Details | Yes | `GET /coa/api/v1/bill/{id}/` | Retrieve bill details, line items, payment records, attachments, journal entry references |
| General Ledger Transactions | Yes | `GET /coa/api/transaction` | Retrieve GL transaction log / chart transactions |
| Financial Statements | Yes | Balance Sheet / Income Statement / Cash Flow / Trial Balance / General Ledger | Retrieve standard financial statements |
| Bank Accounts | Yes | `GET /ca/api/account` | Retrieve bank accounts, balances, bank identification info |

## 2. General Rules

### 2.1 Base URL

```text
https://api.meetcampfire.com
```

### 2.2 Authentication

Use Token authentication in the request header:

```http
Authorization: Token <api-key>
```

### 2.3 Pagination

Most list interfaces return a paginated structure:

| Field | Type | Description |
|---|---|---|
| `count` | integer | Total record count |
| `results` | array | Current page data list |
| `next` | string/null | Next page URL |
| `previous` | string/null | Previous page URL |

Common query parameters:

| Parameter | Description |
|---|---|
| `limit` | Number per page |
| `offset` | Which record to start returning from |
| `sort` or `ordering` | Sort field; some interfaces use `sort`, others may use DRF-style ordering |
| `q` | Search keyword |

### 2.4 Incremental Sync and Deleted Data

Several core interfaces support:

| Parameter | Description |
|---|---|
| `last_modified_at__gte` | Retrieve records whose modification time is greater than or equal to the specified time |
| `last_modified_at__lte` | Retrieve records whose modification time is less than or equal to the specified time |
| `include_deleted=true` | Return only deleted records |

Note: `include_deleted=true` usually does not mean "include deleted + non-deleted", but rather "return only deleted". Deleted records generally contain only a few fields such as `id`, `is_deleted=true`, `deleted_at`, `last_modified_at`.

## 3. Contracts

### 3.1 List Interface

```http
GET /rr/api/v1/contracts
```

Purpose: Retrieve the contract list, usable in the backend to display client contracts, contract amounts, contract periods, MRR, deferred revenue, auto-renewal, contract source, etc.

Documentation link: https://docs.campfire.ai/api-reference/revenue-recognition/list-contracts

### 3.2 Common Query Parameters

| Parameter | Description |
|---|---|
| `include_deleted` | Whether to query deleted contracts; when `true`, returns only deleted records |
| `last_modified_at__gte` | Incremental sync start time |
| `last_modified_at__lte` | Incremental sync end time |
| `limit` | Number per page |
| `offset` | Pagination offset |
| `download` | Trigger an async export, generating a contract CSV archive and sending it via email |

### 3.3 Contract Fields

| Field | Description |
|---|---|
| `id` | Contract ID |
| `entity_name` | Owning entity name |
| `entity` | Owning entity ID |
| `client_name` | Client name |
| `client` | Client ID |
| `client_terms` | Client payment terms |
| `department_name` | Department name |
| `department` | Department ID |
| `parent_department_name` | Parent department name |
| `parent_department` | Parent department ID |
| `total_revenue` | Total revenue |
| `total_mrr` | Total MRR |
| `total_deferred_revenue` | Total deferred revenue |
| `total_contract_value` | Total contract value |
| `currency` | Contract currency |
| `entity_currency` | Entity functional currency |
| `exchange_rate` | Exchange rate |
| `exchange_rate_book` | Book exchange rate |
| `contract_start_date` | Contract start date |
| `contract_end_date` | Contract end date |
| `effective_end_date` | Effective end date |
| `working_end_date` | Working end date |
| `is_evergreen` | Whether evergreen / no fixed termination contract |
| `evergreen_locked_date` | Evergreen locked date |
| `billing_frequency` | Billing frequency, e.g. monthly |
| `deal_name` | Deal/opportunity name |
| `deal_id` | Deal/opportunity ID |
| `consultant` | Consultant |
| `closed_date` | Closed date |
| `crm_link` | CRM link |
| `contract_link` | Contract link |
| `status` | Contract status, e.g. `ACTIVE` |
| `source` | Source, e.g. Salesforce |
| `source_deal_data` | Source system deal data |
| `auto_renew` | Whether auto-renew |
| `auto_renew_duration` | Auto-renewal duration |
| `auto_renew_invoice` | Whether to auto-generate an invoice on renewal |
| `auto_send_invoices` | Whether to auto-send invoices |
| `auto_apply_customer_stripe_config_to_invoices` | Whether to auto-apply customer Stripe config |
| `usage_tiers` | Usage tier configuration |
| `minimum_monthly_commitment_amount` | Minimum monthly commitment amount |
| `minimum_monthly_commitment_quantity` | Minimum monthly commitment quantity |
| `purchase_order_number` | PO purchase order number |
| `has_invoices` | Whether invoices already exist |
| `has_journal_entries` | Whether there are associated journal entries |
| `has_credit_memos` | Whether there are associated credit memos |
| `journal_entries` | List of associated journal entry IDs |
| `attachments` | Attachment list |
| `tag_ids` | List of tag IDs |
| `tag_group_ids` | List of tag group IDs |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |
| `is_deleted` | Whether deleted |
| `deleted_at` | Deletion time |

### 3.4 Contract Attachment Fields

| Field | Description |
|---|---|
| `attachments[].id` | Attachment ID |
| `attachments[].name` | Attachment name |
| `attachments[].url` | Attachment URL |
| `attachments[].s3_path` | S3 path |
| `attachments[].s3_content_type` | File MIME type |
| `attachments[].s3_content_length` | File size |
| `attachments[].created_by_name` | Creator name |
| `attachments[].created_by_email` | Creator email |
| `attachments[].created_at` | Creation time |

## 4. Customer Invoices

### 4.1 List Interface

```http
GET /coa/api/v1/invoice/
```

Purpose: Retrieve the AR invoice list, suitable for the admin backend to display customer invoices, payment status, AR balance, contract association, line items, and tax information.

Documentation link: https://docs.campfire.ai/api-reference/accounts-receivable/list-invoices

### 4.2 Common Query Parameters

| Parameter | Description |
|---|---|
| `client` | Filter by client ID; can be passed multiple times |
| `parent_client` | Filter by parent client ID, including its sub-clients |
| `contract` | Filter by contract ID |
| `entity` | Filter by entity ID; can be passed multiple times |
| `currency` | Filter by currency |
| `invoice_number` | Filter by exact invoice number |
| `ref_number` | Filter by exact reference number |
| `start_date` | Invoice date start |
| `end_date` | Invoice date end |
| `paid_date_from` | Payment date start |
| `paid_date_to` | Payment date end |
| `status` | Payment status / aging status |
| `sentStatus` | Sent status, `not_sent` or `sent` |
| `line_tag_id` | Filter by invoice line tag |
| `line_tag_group_id` | Filter by invoice line tag group |
| `q` | Search invoice number, address, invoice message, client name |
| `sort` | Sort, default `-invoice_date`, supports `client_name`, `amount_due`, etc. |
| `download` | Trigger an async CSV export and send via email |
| `limit` / `offset` | Pagination |

### 4.3 Invoice Main Fields

| Field | Description |
|---|---|
| `id` | Invoice ID |
| `invoice_number` | Invoice number |
| `status` | Invoice / payment status |
| `past_due_days` | Days past due |
| `client` | Client ID |
| `client_name` | Client name |
| `client_email` | Client email |
| `client_invoice_message` | Client invoice message |
| `entity` | Entity ID |
| `entity_name` | Entity name |
| `entity_currency` | Entity currency |
| `entity_invoice_message` | Entity invoice message |
| `contract` | Associated contract ID |
| `contract_name` | Associated contract name |
| `contract_custom_fields` | Contract custom fields |
| `invoice_date` | Invoice date |
| `due_date` | Due date |
| `sent_date` | Sent date |
| `last_sent_at` | Most recent sent time |
| `auto_sent_at` | Auto-sent time |
| `paid_date` | Payment completion date |
| `uncollectible_date` | Bad debt / uncollectible date |
| `voided_date` | Voided date |
| `period_start` | Service / billing period start |
| `period_end` | Service / billing period end |
| `item_date` | Item date |
| `total_amount` | Invoice total amount |
| `amount_paid` | Amount paid |
| `amount_due` | AR balance |
| `discount` | Discount |
| `payment_term_applied_discount` | Discount applied by payment term |
| `currency` | Currency |
| `exchange_rate` | Exchange rate |
| `exchange_rate_book` | Book exchange rate |
| `billing_address` | Billing address |
| `billing_addressee` | Billing addressee |
| `shipping_address` | Shipping address |
| `shipping_addressee` | Shipping addressee |
| `shipping_date` | Shipping date |
| `ref_number` | Reference number |
| `purchase_order_number` | PO purchase order number |
| `message_on_invoice` | Invoice note / display message |
| `location_of_sale` | Location of sale |
| `vat_number` | VAT number |
| `tax_rate` | Tax rate ID |
| `tax_rate_name` | Tax rate name |
| `tax_rate_value` | Tax rate value |
| `payment_term` | Payment term ID |
| `payment_term_name` | Payment term name |
| `revenue_transactions` | List of associated revenue transaction IDs |
| `journal_entry` | Associated journal entry |
| `ar_account` | AR account ID |
| `bad_debt_journal_entry` | Bad debt journal entry |
| `voided_journal_entry` | Voided journal entry |
| `entity_transfer_journal_entry` | Entity transfer journal entry |
| `source` | Source system |
| `source_id` | Source system ID |
| `source_file` | Source file ID |
| `integration_id` | Integration ID |
| `integration_context` | Integration context |
| `invoice_language` | Invoice language |
| `invoice_labels` | Invoice labels |
| `warning_message` | Warning message |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |
| `is_deleted` | Whether deleted |
| `deleted_at` | Deletion time |

### 4.4 Stripe / Tax Integration Fields

| Field | Description |
|---|---|
| `use_stripe_auto_bill` | Whether to use Stripe auto-billing |
| `client_use_stripe_auto_bill` | Whether the client has Stripe auto-billing enabled |
| `stripe_connection` | Stripe connection ID |
| `stripe_connection_name` | Stripe connection name |
| `stripe_connection_entity` | Stripe connection entity |
| `stripe_connection_billing_portal_enabled` | Whether Stripe billing portal is enabled |
| `stripe_payment_link_id` | Stripe Payment Link ID |
| `stripe_payment_intent_id` | Stripe Payment Intent ID |
| `stripe_invoice_id` | Stripe Invoice ID |
| `stripe_pdf_url` | Stripe invoice PDF URL |
| `stripe_payment_link` | Stripe payment link |
| `avalara_connection` | Avalara connection ID |
| `avalara_connection_name` | Avalara connection name |
| `avalara_connection_company` | Avalara company |
| `anrok_connection` | Anrok connection ID |
| `anrok_transaction_id` | Anrok transaction ID |
| `sphere_connection` | Sphere connection ID |

### 4.5 Invoice Line Item Fields

| Field | Description |
|---|---|
| `lines[].id` | Invoice line ID |
| `lines[].product` | Product ID |
| `lines[].product_name` | Product name |
| `lines[].product_bundle` | Product bundle ID |
| `lines[].product_bundle_name` | Product bundle name |
| `lines[].stripe_product_id` | Stripe product ID |
| `lines[].product_is_taxable` | Whether the product is taxable |
| `lines[].service_date` | Service date |
| `lines[].description` | Line item description |
| `lines[].quantity` | Quantity |
| `lines[].rate` | Unit price |
| `lines[].amount` | Amount |
| `lines[].tax` | Tax amount |
| `lines[].tax_description` | Tax description |
| `lines[].discount` | Discount |
| `lines[].discount_percentage` | Discount percentage |
| `lines[].discount_amount` | Discount amount |
| `lines[].currency` | Currency |
| `lines[].department` | Department ID |
| `lines[].department_name` | Department name |
| `lines[].department_code` | Department code |
| `lines[].tags` | Tag object list |
| `lines[].tag_ids` | List of tag IDs |
| `lines[].tag_group_ids` | List of tag group IDs |
| `lines[].anrok_item_id` | Anrok item ID |
| `lines[].sphere_item_id` | Sphere item ID |
| `lines[].created_at` | Creation time |
| `lines[].last_modified_at` | Last modified time |

## 5. Vendors / Customers

### 5.1 List Interface

```http
GET /coa/api/vendor
```

Purpose: Retrieve vendor and customer master data. Campfire's interface distinguishes `vendor` and `customer` via `vendor_type`.

Documentation link: https://docs.campfire.ai/api-reference/company-objects/list-vendors

### 5.2 Common Query Parameters

| Parameter | Description |
|---|---|
| `vendor_type` | Type filter: `vendor` or `customer`; can be passed multiple times |
| `external_id` | Filter by external ID |
| `include_inactive` | Whether to include inactive vendors |
| `include_deleted` | Whether to query deleted records |
| `last_modified_at__gte` | Incremental sync start time |
| `last_modified_at__lte` | Incremental sync end time |
| `q` | Search by name, DBA, email, company name; also searches ID if numeric |
| `sort` | Sort, default `name`, supports multiple comma-separated fields |
| `limit` / `offset` | Pagination |

### 5.3 Vendor Fields

| Field | Description |
|---|---|
| `id` | Vendor/customer ID |
| `vendor_type` | Type, `vendor` or `customer` |
| `name` | Name |
| `dba` | DBA name |
| `company_name` | Company name |
| `website` | Website |
| `first_name` | Contact first name |
| `last_name` | Contact last name |
| `email` | Email |
| `phone_number` | Phone |
| `mobile_number` | Mobile |
| `address_street_1` | Address line 1 |
| `address_street_2` | Address line 2 |
| `city` | City |
| `state` | State/province |
| `zip_code` | Zip code |
| `country` | Country |
| `billing_address_street_1` | Billing address line 1 |
| `billing_address_street_2` | Billing address line 2 |
| `billing_city` | Billing city |
| `billing_state` | Billing state/province |
| `billing_zip_code` | Billing zip code |
| `billing_country` | Billing country |
| `shipping_addressee` | Shipping addressee |
| `billing_addressee` | Billing addressee |
| `notes` | Notes |
| `business_id_ssn` | Business tax ID / SSN |
| `is_1099` | Whether a 1099 vendor |
| `vat_number` | VAT number |
| `business_type` | Business type |
| `business_category` | Business category |
| `entity_use_code` | Entity use code / tax usage code |
| `external_id` | External system ID |
| `bill_vendor_id` | bill vendor ID |
| `abbreviation` | Abbreviation |
| `invoice_message` | Invoice message |
| `invoice_labels` | Invoice labels |
| `invoice_language` | Invoice language |
| `payment_term` | Payment term ID |
| `payment_term_name_display` | Payment term display name |
| `default_expense_category` | Default expense account |
| `parent` | Parent vendor/customer ID |
| `parent_name` | Parent name |
| `lineage_array` | Hierarchy path |
| `vendor_custom_field_1` | Custom field 1 ID |
| `vendor_custom_field_1_name` | Custom field 1 name |
| `customer` | Campfire customer ID |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |
| `is_deleted` | Whether deleted |
| `deleted_at` | Deletion time |

### 5.4 Contact Fields

| Field | Description |
|---|---|
| `contacts[].id` | Contact ID |
| `contacts[].name` | Contact name |
| `contacts[].first_name` | First name |
| `contacts[].last_name` | Last name |
| `contacts[].email` | Email |
| `contacts[].phone_number` | Phone |
| `contacts[].mobile_number` | Mobile |
| `contacts[].last_modified_at` | Last modified time |
| `contacts[].is_deleted` | Whether deleted |
| `contacts[].deleted_at` | Deletion time |

### 5.5 Stripe / Tax Fields

| Field | Description |
|---|---|
| `stripe_customer_id` | Stripe Customer ID |
| `stripe_connection` | Stripe connection ID |
| `stripe_connection_name` | Stripe connection name |
| `stripe_connection_entity` | Stripe connection entity |
| `stripe_connection_portal_url` | Stripe Portal URL |
| `stripe_connection_portal_enabled` | Whether Portal is enabled |
| `stripe_connection_invoicing_enabled` | Whether Stripe invoicing is enabled |
| `use_stripe_auto_bill` | Whether auto-billing |
| `anrok_customer_id` | Anrok customer ID |

## 6. Accounting Bills

### 6.1 List Interface

```http
GET /coa/api/v1/bill/
```

Purpose: Retrieve the accounts payable bill list, i.e. vendor bills / vendor invoices. The list page documentation states it supports filtering by date, payment status, vendor, entity, currency, full-text search, pagination, sorting, and async export.

Documentation link: https://docs.campfire.ai/api-reference/accounts-payable/list-accounting-bills

Note: The Response on this list interface's documentation page is marked as `No response body`, but the detail interface provides the full field structure. For actual integration, it is recommended to first call the list to get IDs, then use the detail interface to fill in fields.

### 6.2 Common Query Parameters

| Parameter | Description |
|---|---|
| `vendor` | Filter by vendor ID; can be passed multiple times |
| `entity` | Filter by entity ID; can be passed multiple times |
| `currency` | Filter by currency |
| `start_date` | bill_date start date |
| `end_date` | bill_date end date |
| `status` | Payment status / aging status |
| `q` | Search mailing address, bill number, bill message, vendor name |
| `sort` | Sort, default `-bill_date`, supports `vendor_name`, `total_amount`, `amount_paid`, `amount_due`, `payment` |
| `download` | Trigger async download and send via email |
| `include_deleted` | Whether to query deleted records |
| `last_modified_at__gte` | Incremental sync start time |
| `last_modified_at__lte` | Incremental sync end time |
| `limit` / `offset` | Pagination, default `limit=50`, max `1000` |

### 6.3 Detail Interface

```http
GET /coa/api/v1/bill/{id}/
```

Documentation link: https://docs.campfire.ai/api-reference/accounts-payable/retrieve-accounting-bill

### 6.4 Bill Main Fields

| Field | Description |
|---|---|
| `id` | Bill ID |
| `bill_number` | Bill number |
| `bill_date` | Bill date |
| `due_date` | Due date |
| `paid_date` | Payment date |
| `item_date` | Item date |
| `status` | Status, e.g. `partially_paid` |
| `payment_status` | Payment status |
| `past_due_days` | Days past due |
| `vendor` | Vendor ID |
| `vendor_name` | Vendor name |
| `entity` | Entity ID |
| `entity_name` | Entity name |
| `entity_currency` | Entity currency |
| `mailing_address` | Mailing address |
| `terms` | Terms |
| `payment_term` | Payment term ID |
| `payment_term_name` | Payment term name |
| `message_on_bill` | Bill note / message |
| `total_amount` | Total amount |
| `amount_paid` | Amount paid |
| `amount_due` | AP balance |
| `currency` | Currency |
| `exchange_rate` | Exchange rate |
| `exchange_rate_book` | Book exchange rate |
| `source` | Source |
| `source_id` | Source ID |
| `source_file` | Source file ID |
| `journal_entry` | Associated journal entry |
| `payment_journal_entries` | Payment journal entries |
| `tax_rate` | Tax rate ID |
| `custom_fields` | Custom fields object |
| `attachments` | Attachment list |
| `voided_date` | Voided date |
| `voided_journal_entry_order` | Voided journal entry number |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |

### 6.5 Bill Line Item Fields

| Field | Description |
|---|---|
| `lines[].id` | Line item ID |
| `lines[].account` | Expense account ID |
| `lines[].account_number` | Account number |
| `lines[].account_name` | Account name |
| `lines[].department` | Department ID |
| `lines[].department_name` | Department name |
| `lines[].bill_customer` | Bill customer ID |
| `lines[].bill_customer_name` | Bill customer name |
| `lines[].description` | Description |
| `lines[].amount` | Amount |
| `lines[].tax` | Tax amount |
| `lines[].tax_description` | Tax description |
| `lines[].currency` | Currency |
| `lines[].source` | Source |
| `lines[].source_id` | Source ID |
| `lines[].tags` | Tag list |
| `lines[].amortization_schedule` | Amortization schedule |
| `lines[].created_at` | Creation time |
| `lines[].last_modified_at` | Last modified time |

### 6.6 Bill Payment Fields

| Field | Description |
|---|---|
| `payments[].id` | Payment ID |
| `payments[].amount` | Payment amount |
| `payments[].payment_date` | Payment date |
| `payments[].currency` | Currency |
| `payments[].payment_transaction_bank_description` | Bank transaction description |
| `payments[].payment_transaction` | Payment transaction ID |
| `payments[].payment_journal_entry` | Payment journal entry ID |
| `payments[].payment_journal_entry_order` | Payment journal entry number |
| `payments[].voided_journal_entry` | Voided journal entry ID |
| `payments[].voided_journal_entry_order` | Voided journal entry number |
| `payments[].source` | Payment source |
| `payments[].created_at` | Creation time |

### 6.7 Attachment Fields

| Field | Description |
|---|---|
| `attachments[].id` | Attachment ID |
| `attachments[].name` | File name |
| `attachments[].file_size` | File size |
| `attachments[].content_type` | File MIME type |
| `attachments[].url` | File URL |
| `attachments[].created_at` | Creation time |

## 7. Revenue Recognition

### 7.1 Related Interfaces

| Data | Interface | Description |
|---|---|---|
| Revenue Transaction List | `GET /rr/api/v1/revenue-transactions` | Retrieve revenue recognition transaction details |
| Revenue Transaction Details | `GET /rr/api/v1/revenue-transactions/{id}` | Retrieve a single revenue transaction |
| Contract Products | `GET /rr/api/v1/products` or the Contract Products related interfaces in the catalog | Retrieve contract products / product bundles |
| Contract Bundles | `GET /rr/api/v1/contract-bundles` | Retrieve contract bundle |
| Contract Milestones | `GET /rr/api/v1/contracts/{contract_id}/milestones` | Retrieve milestone revenue recognition points |
| Contract Subscriptions | `GET /rr/api/v1/contracts/{contract_id}/subscriptions` | Retrieve subscription schedule |
| Contract Usage Revenue | `GET /rr/api/v1/contracts/{contract_id}/usage` | Retrieve usage revenue |

### 7.2 Common Fields

Revenue recognition fields vary by specific sub-interface. The admin backend generally focuses on:

| Field | Description |
|---|---|
| `id` | Record ID |
| `contract` | Contract ID |
| `contract_name` | Contract name |
| `client` / `client_name` | Client |
| `entity` / `entity_name` | Entity |
| `product` / `product_name` | Product |
| `revenue_amount` or similar amount field | Recognized revenue amount |
| `deferred_revenue` or similar field | Deferred revenue |
| `recognition_date` or date field | Revenue recognition date |
| `currency` | Currency |
| `journal_entry` | Associated journal entry |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |
| `is_deleted` | Whether deleted |
| `deleted_at` | Deletion time |

## 8. Bank Accounts

### 8.1 List Interface

```http
GET /ca/api/account
```

Purpose: Retrieve the bank account list, balances, account status, and bank identification info.

Documentation link: https://docs.campfire.ai/api-reference/cash-management/list-bank-accounts

### 8.2 Common Query Parameters

| Parameter | Description |
|---|---|
| `chart_of_accounts_account` | Filter by associated chart of accounts account |
| `include_deleted` | Whether to query deleted records |
| `last_modified_at__gte` | Incremental sync start time |
| `last_modified_at__lte` | Incremental sync end time |
| `limit` / `offset` | Pagination |

### 8.3 Bank Account Fields

| Field | Description |
|---|---|
| `id` | Bank account record ID |
| `account_id` | Bank account UUID |
| `name` | Account name |
| `nickname` | Account nickname |
| `status` | Account status |
| `currency` | Currency |
| `available_balance` | Available balance |
| `current_balance` | Current balance |
| `institution_id` | Financial institution ID |
| `source` | Source |
| `external_account_id` | External account ID |
| `aba_routing_number` | ABA routing number |
| `swift_bic` | SWIFT/BIC |
| `entity` | Entity ID |
| `entity_name` | Entity name |
| `department` | Department ID |
| `department_name` | Department name |
| `chart_of_accounts_account` | Associated chart of accounts account ID |
| `chart_of_accounts_account_name` | Associated chart of accounts account name |
| `account_type` | Account type |
| `account_subtype` | Account subtype |
| `account_cashflow_classification` | Cash flow classification |
| `type_name` | Type name |
| `subtype_name` | Subtype name |
| `cashflow_classification_name` | Cash flow classification name |
| `tag_ids` | List of tag IDs |
| `tag_group_ids` | List of tag group IDs |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |
| `is_deleted` | Whether deleted |
| `deleted_at` | Deletion time |

## 9. General Ledger Transactions and Financial Statements

### 9.1 General Ledger Transactions

```http
GET /coa/api/transaction
```

Purpose: Retrieve chart transactions / GL transaction log. Suitable for the backend to handle financial flows, vouchers, account balances, and transaction tracking.

Commonly tracked fields:

| Field | Description |
|---|---|
| `id` | Transaction ID |
| `date` / `transaction_date` | Transaction date |
| `account` / `account_name` / `account_number` | Account |
| `debit` | Debit amount |
| `credit` | Credit amount |
| `amount` | Amount |
| `currency` | Currency |
| `entity` / `entity_name` | Entity |
| `department` / `department_name` | Department |
| `vendor` / `vendor_name` | Vendor/customer |
| `journal_entry` | Journal entry |
| `description` | Description |
| `source` / `source_id` | Source system |
| `created_at` | Creation time |
| `last_modified_at` | Last modified time |

### 9.2 Financial Statements

The API Reference catalog includes these statement interfaces:

| Statement | Description |
|---|---|
| `GET Get Balance Sheet` | Balance Sheet |
| `GET Get Comparative Balance Sheet` | Comparative Balance Sheet |
| `GET Get Income Statement` | Income Statement |
| `GET Get Comparative Income Statement` | Comparative Income Statement |
| `GET Get Cash Flow` | Cash Flow Statement |
| `GET Get Cash Flow Activity` | Cash Flow Activity |
| `GET Get Trial Balance` | Trial Balance |
| `GET Get General Ledger` | General Ledger |
| `GET Get Cash Basis Income Statement` | Cash Basis Income Statement |
| `GET Get Cash Basis Operating Statement` | Cash Basis Operating Statement |

## 10. Backend Integration Recommendations

### 10.1 Recommended Sync Order

1. Sync base data: `entity`, `department`, `chart of accounts`, `vendor/customer`.
2. Sync contracts: `contracts`, `milestones`, `subscriptions`, `usage revenue`.
3. Sync invoices: `invoice` list and details.
4. Sync accounts payable bills: `bill` list and details.
5. Sync revenue transactions and general ledger transactions: `revenue-transactions`, `transaction`.
6. Sync bank accounts and bank transactions, for cash management and reconciliation.

### 10.2 Recommended Primary Keys for Storage

| Data | Primary Key Recommendation |
|---|---|
| Contracts | `contract.id` |
| Invoices | `invoice.id`, also retain `invoice_number` |
| Invoice Lines | `invoice.lines[].id` |
| Vendor/Customer | `vendor.id`, also retain `external_id` |
| Accounts Payable Bills | `bill.id`, also retain `bill_number` |
| Accounts Payable Bill Lines | `bill.lines[].id` |
| Accounts Payable Bill Payments | `bill.payments[].id` |
| Bank Accounts | `account.id`, also retain `account_id` UUID |
| General Ledger Transactions | `transaction.id` |

### 10.3 Incremental Sync Strategy

It is recommended to maintain a sync cursor for each data type:

```text
last_successful_sync_at
```

When syncing:

```text
?last_modified_at__gte=<last_successful_sync_at>&limit=100&offset=0
```

When handling deleted data:

```text
?include_deleted=true&last_modified_at__gte=<last_successful_sync_at>&limit=100&offset=0
```

### 10.4 Notes

| Note | Description |
|---|---|
| Deleted data | `include_deleted=true` usually returns only deleted records, not active records |
| Empty fields | Dates, amounts, external system fields, and Stripe fields may all be empty |
| Currency | In multi-currency scenarios, save `currency`, `exchange_rate`, `exchange_rate_book` together |
| Invoice-contract relationship | The invoice fields include `contract`, `contract_name`, which can be linked to a contract |
| Invoice-revenue relationship | The invoice fields include `revenue_transactions`, which can be linked to revenue recognition details |
| Bill-vendor relationship | The Bill fields include `vendor`, `vendor_name` |
| Journal entries | Invoices, Bills, revenue transactions, and general ledger transactions all associate with `journal_entry` |
| List vs detail differences | List fields may be fewer than detail fields; for important business objects, it is recommended to additionally call the detail interface |

## 11. References

- API Reference main catalog: https://docs.campfire.ai/api-reference
- Documentation index: https://docs.campfire.ai/llms.txt
- List Contracts: https://docs.campfire.ai/api-reference/revenue-recognition/list-contracts
- List Invoices: https://docs.campfire.ai/api-reference/accounts-receivable/list-invoices
- List Vendors: https://docs.campfire.ai/api-reference/company-objects/list-vendors
- List Accounting Bills: https://docs.campfire.ai/api-reference/accounts-payable/list-accounting-bills
- Retrieve Accounting Bill: https://docs.campfire.ai/api-reference/accounts-payable/retrieve-accounting-bill
- List Bank Accounts: https://docs.campfire.ai/api-reference/cash-management/list-bank-accounts
