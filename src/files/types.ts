export interface FileMetadata {
  file_id: string;
  bucket: string;
  key: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  etag?: string;
  source: string;
  purpose: string;
  entity: string;
  sync_run_id: string;
  created_at: string;
}

export interface PutObjectResult {
  bucket: string;
  key: string;
  size_bytes: number;
  sha256: string;
  etag?: string;
}

export interface FileObjectStore {
  putJsonObject(input: {
    key: string;
    body: unknown;
  }): Promise<PutObjectResult>;

  getJsonObject(input: {
    bucket: string;
    key: string;
  }): Promise<unknown>;

  createPresignedGetUrl(input: {
    bucket: string;
    key: string;
    expiresInSeconds: number;
  }): Promise<string>;
}

export interface FileMetadataRepository {
  put(metadata: FileMetadata): Promise<void>;
  get(fileId: string): Promise<FileMetadata | undefined>;
}

export interface ArchiveRawJsonInput {
  entity: string;
  runId: string;
  pageNo: number;
  raw: unknown;
  createdAt?: string;
}
