import { makeRawFileId, makeRawS3Key } from "./ids.js";
import type {
  ArchiveRawJsonInput,
  FileMetadata,
  FileMetadataRepository,
  FileObjectStore,
} from "./types.js";

export class FileService {
  constructor(
    private readonly objectStore: FileObjectStore,
    private readonly metadataRepository: FileMetadataRepository,
  ) {}

  async archiveRawJson(input: ArchiveRawJsonInput): Promise<FileMetadata> {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const fileId = makeRawFileId({
      runId: input.runId,
      entity: input.entity,
      pageNo: input.pageNo,
    });
    const key = makeRawS3Key({
      runId: input.runId,
      entity: input.entity,
      pageNo: input.pageNo,
      createdAt,
    });

    const stored = await this.objectStore.putJsonObject({
      key,
      body: input.raw,
    });
    const metadata: FileMetadata = {
      file_id: fileId,
      bucket: stored.bucket,
      key: stored.key,
      content_type: "application/json",
      size_bytes: stored.size_bytes,
      sha256: stored.sha256,
      etag: stored.etag,
      source: "campfire_erp",
      purpose: "erp_raw_archive",
      entity: input.entity,
      sync_run_id: input.runId,
      created_at: createdAt,
    };

    await this.metadataRepository.put(metadata);
    return metadata;
  }

  async createDownloadUrl(
    fileId: string,
    expiresInSeconds = 300,
  ): Promise<string> {
    const metadata = await this.metadataRepository.get(fileId);
    if (!metadata) {
      throw new Error(`file metadata not found: ${fileId}`);
    }
    return this.objectStore.createPresignedGetUrl({
      bucket: metadata.bucket,
      key: metadata.key,
      expiresInSeconds,
    });
  }
}
