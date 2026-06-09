/**
 * 共享的 HTTP 响应组装。
 *
 * 所有走 HTTP API 的 Lambda（get-invoices / files / ops）都返回统一形状的
 * JSON 响应：固定 `Content-Type: application/json`，body 用 JSON.stringify。
 * 提取到这里，避免每个 handler 各自复制一份相同的 response()。
 */

import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";

/** 组装统一的 JSON HTTP 响应。 */
export function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}
