/**
 * HTTP API Lambda authorizer（请求型，payload v2 simple response）。
 *
 * 职责边界：
 *   - 校验调用方请求头里的 x-api-key 是否等于存放在 SSM Parameter Store
 *     （SecureString）里的密钥。等于则放行（isAuthorized=true），否则拒绝。
 *   - 只做鉴权判定，不含业务逻辑、不碰 DynamoDB/S3。
 *
 * 为什么这样设计（对齐 CLAUDE.md 安全基线）：
 *   - 发票查询、运维接口和文件下载都会暴露业务或治理数据，不能无鉴权对公网开放。
 *     这里给所有 HTTP API 路由挂一个最小化的 API key 鉴权。
 *   - 密钥放 SSM SecureString，运行时按需读取，不进 Lambda 环境变量明文。
 *   - 进程级缓存密钥：Lambda 容器复用期间不必每次请求都打 SSM（降低延迟与调用量）。
 *   - 用定长（constant-time）比较，避免基于响应时间的旁路推断密钥。
 *
 * 练习范围说明：API key 是最朴素的访问收口。生产应换/叠加 IAM、Cognito
 * JWT、或带轮换的密钥管理；此处用单个 SSM 参数把「接口必须鉴权」这件事落地。
 */

import { timingSafeEqual } from "node:crypto";

import type {
  APIGatewayRequestAuthorizerEventV2,
  APIGatewaySimpleAuthorizerResult,
  Context,
} from "aws-lambda";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

import { createLogger } from "../shared/logger.js";

const ssm = new SSMClient({});

// 进程级缓存：容器复用期间共享同一份密钥，避免每次请求都读 SSM。
let cachedApiKey: string | undefined;

async function loadApiKey(): Promise<string> {
  if (cachedApiKey !== undefined) return cachedApiKey;

  const parameterName = process.env.API_KEY_PARAMETER_NAME;
  if (!parameterName) {
    throw new Error("API_KEY_PARAMETER_NAME is required");
  }

  const response = await ssm.send(
    new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
  );
  const value = response.Parameter?.Value;
  if (!value) {
    throw new Error(`SSM parameter has no value: ${parameterName}`);
  }
  cachedApiKey = value;
  return value;
}

/** 定长比较，避免按字节提前返回泄漏匹配进度（旁路）。 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** HTTP API header 名大小写不敏感；统一小写后取 x-api-key。 */
function extractApiKey(
  headers: APIGatewayRequestAuthorizerEventV2["headers"],
): string | undefined {
  if (!headers) return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "x-api-key") return value;
  }
  return undefined;
}

export async function handler(
  event: APIGatewayRequestAuthorizerEventV2,
  context?: Context,
): Promise<APIGatewaySimpleAuthorizerResult> {
  const logger = createLogger({
    service: "api-access-authorizer",
    request_id: context?.awsRequestId,
    trace_id: process.env._X_AMZN_TRACE_ID,
  });

  try {
    const provided = extractApiKey(event.headers);
    if (!provided) {
      logger.warn("missing api key", { authorized: false });
      return { isAuthorized: false };
    }

    const expected = await loadApiKey();
    const authorized = safeEqual(provided, expected);
    // 只记结果，绝不记密钥本身。
    logger[authorized ? "info" : "warn"]("authorization decision", {
      authorized,
    });
    return { isAuthorized: authorized };
  } catch (err) {
    // 鉴权器自身异常（如 SSM 不可达）→ 拒绝（fail-closed），不放行。
    logger.error("authorizer error", {
      authorized: false,
      error_type: err instanceof Error ? err.name : "UnknownError",
      error_message: err instanceof Error ? err.message : String(err),
    });
    return { isAuthorized: false };
  }
}
