import { mockClient } from "aws-sdk-client-mock";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getDocClient } from "../src/shared/dynamo.js";
import { handler } from "../src/ops/app.js";

const docMock = mockClient(getDocClient());

function event(rawPath: string, routeKey: string, pathParameters?: Record<string, string>) {
  return { rawPath, routeKey, pathParameters } as never;
}

describe("ops handler", () => {
  beforeEach(() => {
    docMock.reset();
    process.env.SYNC_STATE_TABLE = "sync-table";
    process.env.FILE_METADATA_TABLE = "files-table";
  });

  afterEach(() => {
    delete process.env.SYNC_STATE_TABLE;
    delete process.env.FILE_METADATA_TABLE;
  });

  it("GET /sync-runs queries the run GSI instead of scanning the table", async () => {
    docMock.on(QueryCommand).resolves({ Items: [] });

    const resp = await handler(event("/sync-runs", "GET /sync-runs"));

    expect(resp.statusCode).toBe(200);
    const call = docMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(call?.TableName).toBe("sync-table");
    expect(call?.IndexName).toBe("EntityStartedAtIndex");
    expect(call?.KeyConditionExpression).toBe("entity_type = :entityType");
    expect(call?.ExpressionAttributeValues?.[":entityType"]).toBe("SYNC_RUN");
  });

  it("GET /sync-runs/{id}/raw-files queries the file metadata run GSI", async () => {
    docMock.on(QueryCommand).resolves({ Items: [] });

    const resp = await handler(
      event("/sync-runs/RUN1/raw-files", "GET /sync-runs/{sync_run_id}/raw-files", {
        sync_run_id: "RUN1",
      }),
    );

    expect(resp.statusCode).toBe(200);
    const call = docMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(call?.TableName).toBe("files-table");
    expect(call?.IndexName).toBe("SyncRunCreatedAtIndex");
    expect(call?.KeyConditionExpression).toBe("sync_run_id = :syncRunId");
    expect(call?.ExpressionAttributeValues?.[":syncRunId"]).toBe("RUN1");
  });
});
