/**
 * 接口层（API / handler）：HTTP 边界。
 *
 * 职责边界：
 *   - 解析 HTTP API (payload v2) 事件，提取 query string。
 *   - 把请求交给服务层，把服务层的结果/异常映射成 HTTP 响应。
 *   - 只关心 HTTP（status code、header、JSON body），不含业务规则、不碰 DynamoDB SDK。
 *
 * 分层依赖方向：app → service → repository / serializers（单向，无环）。
 */

import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from "aws-lambda";

import { jsonResponse } from "../shared/http.js";
import { createLogger } from "../shared/logger.js";
import { emitMetrics } from "../shared/metrics.js";
import { InvoiceRepository } from "./repository.js";
import { InvoiceService, ValidationError } from "./service.js";

// 模块级装配（composition root）：跨调用复用，降低冷启动后的每次开销。
// Repository 不传 client/表名，内部用共享单例 + 环境变量 TABLE_NAME（由 SAM 注入）。
const service = new InvoiceService(new InvoiceRepository());

export async function handler(
  event: APIGatewayProxyEventV2,
  context?: Context,
): Promise<APIGatewayProxyStructuredResultV2> {
  const startedAt = Date.now();
  // HTTP API (payload v2) 把 query string 放在 queryStringParameters。
  const supplierId = event.queryStringParameters?.supplier_id;
  const limit = event.queryStringParameters?.limit;
  const cursor = event.queryStringParameters?.cursor;
  const requestId = event.requestContext?.requestId ?? context?.awsRequestId;
  const logger = createLogger({
    service: "get-invoices",
    request_id: requestId,
    trace_id: process.env._X_AMZN_TRACE_ID,
  });

  try {
    const result = await service.listInvoicesBySupplier({
      supplierId,
      limit,
      cursor,
    });
    const durationMs = Date.now() - startedAt;
    logger.info("request completed", {
      supplier_id: result.supplier_id,
      status_code: 200,
      invoice_count: result.count,
      has_next_page: result.next_cursor !== null,
      duration_ms: durationMs,
    });
    emitMetrics(
      { service: "get-invoices", operation: "ListInvoicesBySupplier" },
      [
        { name: "GetInvoicesSuccess", unit: "Count", value: 1 },
        {
          name: "GetInvoicesEmptyResult",
          unit: "Count",
          value: result.count === 0 ? 1 : 0,
        },
        { name: "InvoicesReturned", unit: "Count", value: result.count },
        { name: "GetInvoicesDurationMs", unit: "Milliseconds", value: durationMs },
      ],
    );
    // 成功（含空结果）→ 200
    return jsonResponse(200, result);
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (err instanceof ValidationError) {
      logger.warn("request validation failed", {
        supplier_id: supplierId,
        status_code: 400,
        error_type: err.name,
        error_message: err.message,
        duration_ms: durationMs,
      });
      emitMetrics(
        { service: "get-invoices", operation: "ListInvoicesBySupplier" },
        [
          { name: "GetInvoicesValidationError", unit: "Count", value: 1 },
          { name: "GetInvoicesDurationMs", unit: "Milliseconds", value: durationMs },
        ],
      );
      // 业务校验失败 → 400（入参问题，文案可直接回传）
      return jsonResponse(400, { error: err.message });
    }
    // 未预期异常进 CloudWatch，响应体保持笼统，不泄露内部细节。
    logger.error("request failed", {
      supplier_id: supplierId,
      status_code: 500,
      error_type: err instanceof Error ? err.name : "UnknownError",
      error_message: err instanceof Error ? err.message : String(err),
      duration_ms: durationMs,
    });
    emitMetrics(
      { service: "get-invoices", operation: "ListInvoicesBySupplier" },
      [
        { name: "GetInvoicesServerError", unit: "Count", value: 1 },
        { name: "GetInvoicesDurationMs", unit: "Milliseconds", value: durationMs },
      ],
    );
    return jsonResponse(500, { error: "internal server error" });
  }
}
