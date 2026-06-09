import type { FileMetadataRepository, FileObjectStore } from "../files/types.js";
import type {
  ErpDeletedInvoice,
  ErpInvoice,
  ErpSupplier,
} from "../sync-erp/fetcher.js";
import type { SyncStore } from "../sync-erp/service.js";
import { ProjectionEntities } from "../shared/keys.js";
import type { ProjectionMessage } from "./types.js";

interface RawPage<T> {
  results: T[];
}

export interface ProjectionResult {
  sync_run_id: string;
  entity: string;
  page_no: number;
  raw_file_id: string;
  record_count: number;
}

export class RawProjectionService {
  constructor(
    private readonly files: FileMetadataRepository,
    private readonly objects: FileObjectStore,
    private readonly store: SyncStore,
  ) {}

  async project(message: ProjectionMessage): Promise<ProjectionResult> {
    try {
      const metadata = await this.files.get(message.raw_file_id);
      if (!metadata) {
        throw new Error(`file metadata not found: ${message.raw_file_id}`);
      }
      const raw = (await this.objects.getJsonObject({
        bucket: metadata.bucket,
        key: metadata.key,
      })) as RawPage<unknown>;
      const records = Array.isArray(raw.results) ? raw.results : [];

      if (message.entity === ProjectionEntities.SUPPLIERS) {
        for (const record of records as ErpSupplier[]) {
          await this.store.upsertSupplier(record, message.raw_file_id);
        }
      } else if (message.entity === ProjectionEntities.INVOICES) {
        for (const record of records as ErpInvoice[]) {
          await this.store.upsertInvoice(record, message.raw_file_id);
        }
      } else {
        for (const record of records as ErpDeletedInvoice[]) {
          await this.store.tombstoneInvoice(
            record.supplier_id,
            record.issue_date,
            record.id,
            record.deleted_at,
            record.last_modified_at,
            message.raw_file_id,
          );
        }
      }

      await this.store.markPageProjected({
        ...message,
        record_count: records.length,
        projected_at: new Date().toISOString(),
      });

      return {
        ...message,
        record_count: records.length,
      };
    } catch (err) {
      await this.store.markPageFailed({
        ...message,
        error_type: err instanceof Error ? err.name : "UnknownError",
        error_message: err instanceof Error ? err.message : String(err),
        failed_at: new Date().toISOString(),
      });
      throw err;
    }
  }
}
