// ProjectionEntity 的单一定义在 shared/keys.ts（fetcher/项目投影/SQS 消息三方共用），
// 这里 re-export 保持既有 import 路径不变。
export type { ProjectionEntity } from "../shared/keys.js";
import type { ProjectionEntity } from "../shared/keys.js";

export interface ProjectionMessage {
  sync_run_id: string;
  entity: ProjectionEntity;
  page_no: number;
  raw_file_id: string;
}

export interface ProjectionQueue {
  send(message: ProjectionMessage): Promise<void>;
}
