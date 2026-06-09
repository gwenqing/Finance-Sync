/**
 * 把 seed/seed_data.json 写入 DynamoDB 表。
 *
 * 用法：
 *   # 表名优先从 --table 取，其次从环境变量 TABLE_NAME
 *   npm run seed -- --table my-stack-CampfireFinance
 *   TABLE_NAME=my-stack-CampfireFinance npm run seed
 *
 * 设计要点：
 *   - 幂等：用 PutRequest，同一 PK/SK 重复跑会覆盖而非重复堆积。
 *   - 用 BatchWrite 批量写（每批 25 条上限），减少请求次数。
 *   - amount 以 String 存储 —— 财务金额精度优先，避开 JS number 的 IEEE-754 误差
 *     （与 doc/data-model.md 的取舍一致）。
 *
 * 与同步 Lambda 的关系：seed 脚本是「一次性灌底数据」的开发便利；同步 Lambda 才是
 * 「持续从 ERP 增量入库」的运行时路径。两者写的是同一张表、同样的 item 结构。
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { EntityType, FinanceKeys } from "../src/shared/keys.js";

const SEED_FILE = fileURLToPath(
  new URL("../seed/seed_data.json", import.meta.url),
);
const BATCH_SIZE = 25; // DynamoDB BatchWrite 单批上限

interface SeedInvoice {
  invoice_id: string;
  amount: string;
  currency: string;
  issue_date: string;
  status: string;
}

interface SeedSupplier {
  supplier_id: string;
  name: string;
  email: string;
  phone: string;
  tax_id: string;
  invoices?: SeedInvoice[];
}

interface SeedData {
  suppliers: SeedSupplier[];
}

function resolveTableName(cliTable: string | undefined): string {
  const table = cliTable ?? process.env.TABLE_NAME ?? "";
  if (!table) {
    console.error(
      "error: table name required. pass --table <name> or set TABLE_NAME.\n" +
        "       部署后可用 `sam list stack-outputs` 查看表名。",
    );
    process.exit(1);
  }
  return table;
}

function supplierItem(s: SeedSupplier): Record<string, unknown> {
  return {
    PK: FinanceKeys.supplierPk(s.supplier_id),
    SK: FinanceKeys.metadataSk,
    entity_type: EntityType.SUPPLIER,
    supplier_id: s.supplier_id,
    name: s.name,
    email: s.email,
    phone: s.phone,
    tax_id: s.tax_id,
  };
}

function invoiceItem(
  supplierId: string,
  inv: SeedInvoice,
): Record<string, unknown> {
  return {
    PK: FinanceKeys.supplierPk(supplierId),
    // SK = INVOICE#<issue_date>#<invoice_id>，让发票按日期天然有序（见 data-model §3）。
    SK: FinanceKeys.invoiceSk(inv.issue_date, inv.invoice_id),
    entity_type: EntityType.INVOICE,
    supplier_id: supplierId,
    invoice_id: inv.invoice_id,
    amount: inv.amount, // String 存储，保精度
    currency: inv.currency,
    issue_date: inv.issue_date,
    status: inv.status,
  };
}

/** 把扁平 item 列表按 BATCH_SIZE 切片，逐批 BatchWrite。 */
async function batchWrite(
  client: DynamoDBDocumentClient,
  tableName: string,
  items: Record<string, unknown>[],
): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const chunk = items.slice(i, i + BATCH_SIZE);
    await client.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: chunk.map((Item) => ({ PutRequest: { Item } })),
        },
      }),
    );
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { table: { type: "string" } },
  });

  const tableName = resolveTableName(values.table);
  const data = JSON.parse(await readFile(SEED_FILE, "utf-8")) as SeedData;

  const items: Record<string, unknown>[] = [];
  let supplierCount = 0;
  let invoiceCount = 0;

  for (const supplier of data.suppliers) {
    items.push(supplierItem(supplier));
    supplierCount += 1;
    for (const invoice of supplier.invoices ?? []) {
      items.push(invoiceItem(supplier.supplier_id, invoice));
      invoiceCount += 1;
    }
  }

  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  await batchWrite(client, tableName, items);

  console.log(
    `seeded ${supplierCount} suppliers and ${invoiceCount} invoices ` +
      `into table '${tableName}'.`,
  );
}

main().catch((err) => {
  console.error("seed failed:", err);
  process.exit(1);
});
