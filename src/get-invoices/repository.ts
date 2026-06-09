/**
 * 持久层（Repository）：封装对 DynamoDB 的访问。
 *
 * 职责边界：
 *   - 只关心「怎么从表里取数据」，不关心 HTTP、不关心业务规则。
 *   - 对外暴露领域意义的方法（queryInvoicesPage），隐藏 Key 表达式、
 *     分页等 DynamoDB 细节。
 *   - 通过构造函数注入 client 与表名（测试传 mock / 任意表名），不依赖全局状态。
 */

import { QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { getDocClient } from "../shared/dynamo.js";
import { FinanceKeys } from "../shared/keys.js";

/** DynamoDB 主键，用作分页游标的内部表达（ExclusiveStartKey / LastEvaluatedKey）。 */
export type PageKey = Record<string, unknown>;

/** 单页查询结果：本页 item + 下一页起始 key（无则为 undefined，表示已到末页）。 */
export interface InvoicePage {
  items: Record<string, unknown>[];
  lastEvaluatedKey?: PageKey;
}

export class InvoiceRepository {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;

  /**
   * client / tableName 可注入（测试传 mock）；不传则用共享单例 client，
   * 表名按环境变量 TABLE_NAME（由 SAM 注入）解析。
   */
  constructor(client?: DynamoDBDocumentClient, tableName?: string) {
    this.client = client ?? getDocClient();
    this.tableName = tableName ?? process.env.TABLE_NAME ?? "";
  }

  /**
   * 查询某供应商的一页发票（原始 DynamoDB item）。
   *
   * 走主键 Query：PK 锁定供应商分区，begins_with(SK, "INVOICE#") 过滤掉
   * METADATA 行，只取发票。SK 内嵌零填充 issue_date，结果天然按日期升序。
   *
   * 这是真正的服务端分页：用 DynamoDB 原生 `Limit` 单页取数、用
   * `ExclusiveStartKey`/`LastEvaluatedKey` 续页，而非取全后在内存里切片。
   * 发票量上千时不会一次性把整个分区读进 Lambda 内存。
   */
  async queryInvoicesPage(
    supplierId: string,
    limit: number,
    exclusiveStartKey?: PageKey,
  ): Promise<InvoicePage> {
    const response = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":pk": FinanceKeys.supplierPk(supplierId),
          ":skPrefix": FinanceKeys.invoiceSkPrefix,
        },
        Limit: limit,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );

    return {
      items: (response.Items as Record<string, unknown>[]) ?? [],
      lastEvaluatedKey: response.LastEvaluatedKey as PageKey | undefined,
    };
  }
}
