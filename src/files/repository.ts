import {
  GetCommand,
  PutCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";

import { getDocClient } from "../shared/dynamo.js";
import { EntityType } from "../shared/keys.js";
import type { FileMetadata, FileMetadataRepository } from "./types.js";

export class DynamoFileMetadataRepository implements FileMetadataRepository {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;

  constructor(client?: DynamoDBDocumentClient, tableName?: string) {
    this.client = client ?? getDocClient();
    this.tableName = tableName ?? process.env.FILE_METADATA_TABLE ?? "";
  }

  async put(metadata: FileMetadata): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          entity_type: EntityType.FILE,
          ...metadata,
        },
      }),
    );
  }

  async get(fileId: string): Promise<FileMetadata | undefined> {
    const response = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { file_id: fileId },
      }),
    );
    if (!response.Item) return undefined;
    return response.Item as unknown as FileMetadata;
  }
}
