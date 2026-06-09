/**
 * 共享的 DynamoDB DocumentClient 工厂。
 *
 * 查询、同步、文件 Lambda 都访问 DynamoDB，复用同一份 client 构造逻辑，
 * 避免在多处重复 marshalling 配置。
 *
 * DocumentClient 自动在 JS 对象 ↔ DynamoDB AttributeValue 之间编解码，
 * 让上层只跟普通 JS 对象打交道。金额以 String 属性存储（见 doc/data-model.md），
 * 因此不依赖 number 的解码行为。
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

let cached: DynamoDBDocumentClient | undefined;

/** 进程级单例：Lambda 容器复用期间共享同一个连接池，降低每次调用开销。 */
export function getDocClient(): DynamoDBDocumentClient {
  if (!cached) {
    cached = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: {
        // 不把空字符串当成错误；显式去掉 undefined，保持写入 item 干净。
        removeUndefinedValues: true,
      },
    });
  }
  return cached;
}
