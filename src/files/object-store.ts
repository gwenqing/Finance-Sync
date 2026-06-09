import { createHash } from "node:crypto";

import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import type { FileObjectStore, PutObjectResult } from "./types.js";

export class S3FileObjectStore implements FileObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(bucket = process.env.RAW_ARCHIVE_BUCKET ?? "", client?: S3Client) {
    this.bucket = bucket;
    this.client = client ?? new S3Client({});
  }

  async putJsonObject(input: {
    key: string;
    body: unknown;
  }): Promise<PutObjectResult> {
    if (!this.bucket) {
      throw new Error("RAW_ARCHIVE_BUCKET is required");
    }

    const body = `${JSON.stringify(input.body, null, 2)}\n`;
    const sha256 = createHash("sha256").update(body).digest("hex");
    const response = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: body,
        ContentType: "application/json",
        ChecksumSHA256: createHash("sha256").update(body).digest("base64"),
      }),
    );

    return {
      bucket: this.bucket,
      key: input.key,
      size_bytes: Buffer.byteLength(body),
      sha256,
      etag: response.ETag,
    };
  }

  async createPresignedGetUrl(input: {
    bucket: string;
    key: string;
    expiresInSeconds: number;
  }): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: input.bucket, Key: input.key }),
      { expiresIn: input.expiresInSeconds },
    );
  }

  async getJsonObject(input: {
    bucket: string;
    key: string;
  }): Promise<unknown> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: input.bucket, Key: input.key }),
    );
    const body = await response.Body?.transformToString();
    if (!body) {
      throw new Error(`empty S3 object: ${input.bucket}/${input.key}`);
    }
    return JSON.parse(body) as unknown;
  }
}
