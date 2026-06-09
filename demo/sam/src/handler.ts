/**
 * SAM atomic demo — an end-to-end app defined entirely in one template.
 *
 * This is the "SAM ties it all together" demo: a single HTTP API Lambda that
 * reads and writes a DynamoDB table. The point is NOT the business logic (a
 * trivial notes store) but seeing how one `template.yaml` declares the
 * function, the table, the HTTP routes, the IAM permissions, and wires them
 * together with `sam build && sam deploy`.
 *
 * Routes (wired in template.yaml):
 *   POST /notes        -> create a note  { "text": "..." }
 *   GET  /notes        -> list all notes
 *
 * The table name is injected by SAM via the TABLE_NAME environment variable —
 * never hardcoded — so the same code works across stacks/environments.
 */
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

const TABLE_NAME = process.env.TABLE_NAME;
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

// All notes share one partition so "list all" is a single Query, not a Scan.
const PARTITION = "NOTE";

function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> => {
  if (!TABLE_NAME) {
    console.error("TABLE_NAME env var is not set");
    return json(500, { error: "server misconfigured" });
  }

  const route = event.routeKey;
  console.log("request", JSON.stringify({ route }));

  try {
    if (route === "POST /notes") {
      const raw = event.isBase64Encoded
        ? Buffer.from(event.body ?? "", "base64").toString()
        : event.body ?? "";
      let parsed: { text?: unknown };
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        return json(400, { error: "body must be valid JSON" });
      }
      if (typeof parsed.text !== "string" || parsed.text.trim() === "") {
        return json(400, { error: "field 'text' (non-empty string) is required" });
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      await doc.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: { PK: PARTITION, SK: `NOTE#${createdAt}#${id}`, id, text: parsed.text, createdAt },
        }),
      );
      return json(201, { id, text: parsed.text, createdAt });
    }

    if (route === "GET /notes") {
      const res = await doc.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: "PK = :pk",
          ExpressionAttributeValues: { ":pk": PARTITION },
        }),
      );
      const notes = (res.Items ?? []).map((i) => ({
        id: i.id,
        text: i.text,
        createdAt: i.createdAt,
      }));
      return json(200, { count: notes.length, notes });
    }

    return json(404, { error: `no route for ${route}` });
  } catch (err) {
    console.error("unhandled error", err);
    return json(500, { error: "internal server error" });
  }
};
