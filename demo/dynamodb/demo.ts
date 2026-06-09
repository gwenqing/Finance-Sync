/**
 * DynamoDB atomic demo — single-table CRUD + query against a real AWS account.
 *
 * Models a tiny "orders" domain with a composite key so you can see the two
 * core access patterns: get one item by full key, and query all items under
 * one partition key.
 *
 *   PK = CUSTOMER#<id>   SK = ORDER#<id>
 *
 * Flow:
 *   1. Create an on-demand table (PAY_PER_REQUEST) and wait until ACTIVE.
 *   2. Put a few orders for one customer (DocumentClient = plain JS objects).
 *   3. GetItem one order by its full primary key.
 *   4. Query all orders for the customer (Query, not Scan).
 *   5. UpdateItem to change one order's status.
 *   6. Delete the table to clean up.
 *
 * Run:  npm run dynamodb
 *
 * Note on money: amounts are stored as STRING, not Number. JS has no decimal
 * type, and DynamoDB Numbers decode to IEEE-754 floats which lose cents. Keep
 * currency as strings end-to-end.
 */
import {
  DynamoDBClient,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { REGION, resourceName, step } from "../shared/env.ts";

const base = new DynamoDBClient({ region: REGION });
// DocumentClient marshals/unmarshals JS <-> DynamoDB attribute values for us.
const doc = DynamoDBDocumentClient.from(base, {
  marshallOptions: { removeUndefinedValues: true },
});

const table = resourceName("orders");
const customer = "CUSTOMER#alice";

async function main(): Promise<void> {
  step(`Create table: ${table}`);
  await base.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" },
        { AttributeName: "SK", AttributeType: "S" },
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" },
        { AttributeName: "SK", KeyType: "RANGE" },
      ],
    }),
  );
  await waitUntilTableExists(
    { client: base, maxWaitTime: 60 },
    { TableName: table },
  );
  console.log("table ACTIVE");

  step("Put 3 orders for one customer");
  const orders = [
    { id: "ORDER#2026-01", amount: "19.99", status: "PAID" },
    { id: "ORDER#2026-02", amount: "5.00", status: "PENDING" },
    { id: "ORDER#2026-03", amount: "120.50", status: "PAID" },
  ];
  for (const o of orders) {
    await doc.send(
      new PutCommand({
        TableName: table,
        Item: {
          PK: customer,
          SK: o.id,
          amount: o.amount, // string on purpose — see header note
          currency: "USD",
          status: o.status,
        },
      }),
    );
  }
  console.log(`wrote ${orders.length} orders`);

  step("GetItem one order by full key");
  const one = await doc.send(
    new GetCommand({ TableName: table, Key: { PK: customer, SK: "ORDER#2026-02" } }),
  );
  console.log(one.Item);

  step("Query all orders for the customer (begins_with on SK)");
  const all = await doc.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": customer, ":sk": "ORDER#" },
    }),
  );
  for (const item of all.Items ?? []) {
    console.log(`- ${item.SK}: ${item.amount} ${item.currency} [${item.status}]`);
  }

  step("UpdateItem: mark ORDER#2026-02 as PAID");
  const updated = await doc.send(
    new UpdateCommand({
      TableName: table,
      Key: { PK: customer, SK: "ORDER#2026-02" },
      UpdateExpression: "SET #s = :paid",
      // status is a reserved word, so alias it.
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":paid": "PAID" },
      ReturnValues: "ALL_NEW",
    }),
  );
  console.log(updated.Attributes);

  step(`Cleanup: delete table ${table}`);
  await base.send(new DeleteTableCommand({ TableName: table }));
  console.log("table deleted");
}

main().catch(async (err) => {
  console.error("\nDemo failed:", err);
  // Best-effort: tell the user how to clean up if the table was left behind.
  try {
    await base.send(new DescribeTableCommand({ TableName: table }));
    console.error(
      `\nTable "${table}" may still exist. Delete it with:\n` +
        `  aws dynamodb delete-table --table-name ${table} --region ${REGION}`,
    );
  } catch {
    /* table not created or already gone — nothing to clean up */
  }
  process.exit(1);
});
