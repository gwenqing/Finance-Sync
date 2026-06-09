# DynamoDB

## 它是什么

Amazon DynamoDB 是一个全托管、无服务器的**键值与文档型 NoSQL 数据库**。你不用预置服务器或存储；只需创建*表*，AWS 负责分区、复制和扩展。任意规模下都是个位数毫秒的读写，无需连接池，无需打补丁。

官方文档：https://docs.aws.amazon.com/dynamodb/

## 用来干嘛

- 访问模式已知的高流量应用数据（用户档案、会话、购物车、IoT 事件、订单历史）。
- 需要在扩展到每秒数百万请求时仍保持可预测延迟的负载。
- 无服务器技术栈——它天然契合 Lambda（没有连接数限制）。

它**不是**关系型数据库：没有 join，不能在任意列上做即席 `WHERE`，不能在非键属性上 `ORDER BY`。你要*预先*围绕需要的查询来设计表。

## 核心概念

| 概念 | 含义 |
|---|---|
| **Item（项）** | 一行。一组属性。最大 400 KB。 |
| **分区键（PK / HASH）** | 决定项存在哪个物理分区。查询总是针对一个 PK。 |
| **排序键（SK / RANGE）** | 可选。在分区内排序，并支持范围查询（`begins_with`、`between`、`<`、`>`）。 |
| **主键** | 单独 PK，或 PK + SK 组合。必须唯一。 |
| **Query** | 读取**一个** PK 下的项，可按 SK 过滤。快，走索引。 |
| **Scan** | 读取**整张表**并在内存里过滤。慢且贵——避免使用。 |
| **GSI** | 全局二级索引：在同一份数据上建第二套键模式，支持额外的访问模式。 |
| **按需（PAY_PER_REQUEST）** | 按请求付费，零容量规划。本 demo 的默认。 |
| **预置（Provisioned）** | 你设定读/写容量单位。在稳定、可预测的负载下更便宜。 |

## 本 demo 做什么

`demo.ts` 对你的真实账号跑一遍完整生命周期：

1. 创建一张带组合键（`PK` + `SK`）的按需表，并等到它变成 `ACTIVE`。
2. 用 **DocumentClient**（纯 JS 对象，不用手写 `AttributeValue`）为一个客户写三笔订单。
3. `GetItem` —— 用完整主键取一笔订单。
4. `Query` —— 通过 `PK = :pk AND begins_with(SK, "ORDER#")` 取该客户的*所有*订单。这就是单表设计的模式。
5. `UpdateItem` —— 改一笔订单的状态（用 `#s` 给保留字 `status` 起别名）。
6. 删表清理。

### 跑起来

```bash
# 在 demo/ 下
npm install        # 一次性
npm run dynamodb
```

需要 SDK 默认链上的 AWS 凭证，并设好 `AWS_REGION`（见根目录 `demo/README.md`）。

## demo 里的关键设计选择

- **单表设计。** 客户和它的订单共用一个 PK（`CUSTOMER#alice`），所以「取该客户的全部数据」就是一次 `Query`。这是 DynamoDB 的惯用模式，也是父项目 `CampfireFinance` 用的同一套。
- **金额用 String。** `amount` 存成 `"19.99"`，绝不用 Number。JavaScript 没有 decimal 类型，DynamoDB 的 Number 会解码成 IEEE-754 浮点数，悄悄丢掉分。货币要全程用字符串。
- **排序键上的 `begins_with`** 让你无需单独索引就能拿到「该分区下某一类型的所有项」。

## 最佳实践

- **先建模访问模式。** 列出你的应用会做的每个查询，再设计 PK/SK（和 GSI）去满足它们。数据模型跟着查询走，而不是反过来。
- **用 Query，绝不用 Scan**（在应用路径里）。`Scan` 会读取（并按整张表计费）。如果你发现需要 Scan，那多半是需要一个 GSI。
- **用 DocumentClient**（`@aws-sdk/lib-dynamodb`），这样你操作的是 JS 对象，而不是原始的 `{ S: "..." }` 属性值。
- **慎重选计费模式。** 尖峰/未知流量用按需；稳定、可预测的负载用预置（配自动伸缩）以省钱。
- **设计分区键以均匀分布。** 「热」PK（比如所有数据挤在一个租户下）会被限流。如果某个键承担了不成比例的流量，加个后缀/分片方案。
- **分页。** `Query`/`Scan` 每次最多返回 1 MB。循环读 `LastEvaluatedKey` 直到它消失。
- **用条件写**（`ConditionExpression`）实现幂等，并避免覆盖并发更新（乐观锁）。
- **对任何你不愿丢的数据开启时间点恢复（PITR）**；它是一键式的连续备份。
- **盯住项大小。** 400 KB 硬上限。大 blob 存 S3，把 S3 键存进 DynamoDB。
- **临时数据用 TTL。** 设一个 `ttl` 属性，DynamoDB 会免费自动删除过期项（会话、缓存）。

## 清理

demo 会删除自己建的表。如果中途崩溃：

```bash
aws dynamodb delete-table --table-name atomic-demo-orders --region "$AWS_REGION"
```
