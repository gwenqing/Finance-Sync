export function makeRawFileId(input: {
  runId: string;
  entity: string;
  pageNo: number;
}): string {
  return `raw_${sanitize(input.runId)}_${sanitize(input.entity)}_${padPage(input.pageNo)}`;
}

export function makeRawS3Key(input: {
  runId: string;
  entity: string;
  pageNo: number;
  createdAt: string;
}): string {
  const dt = input.createdAt.slice(0, 10);
  return [
    "raw",
    "erp",
    sanitize(input.entity),
    `dt=${dt}`,
    `run=${sanitize(input.runId)}`,
    `page=${padPage(input.pageNo)}.json`,
  ].join("/");
}

export function padPage(pageNo: number): string {
  return String(pageNo).padStart(4, "0");
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}
