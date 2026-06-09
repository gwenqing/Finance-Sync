# Amazon SQS（Simple Queue Service）

## 它是什么

Amazon SQS 是 AWS 的**全托管消息队列**服务。生产者把消息发进队列，消费者按自己的节奏拉取处理——两端解耦，互不阻塞，也不需要同时在线。AWS 负责存储、冗余和扩展，你不用维护任何消息中间件（不用自己搭 RabbitMQ / Kafka）。

- 官方文档：https://docs.aws.amazon.com/sqs/
- API 参考：https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/Welcome.html
- JS SDK v3 客户端：https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-sqs/

## 用来干嘛

- **削峰填谷**：流量突增时先进队列，消费者按能力慢慢消化，不会被打垮。
- **解耦**：上游只管发，下游只管收，两边可独立部署、独立扩缩、独立失败重试。
- **异步任务**：把耗时活儿（发邮件、生成报表、数据投影）丢进队列，请求侧立刻返回。
- **可靠投递**：消息持久化，消费者拿到并处理成功后才删除；中途崩了消息会重新可见，不丢。

本项目（CampfireFinance）就用它做 **raw page 投影**：sync 函数把从 ERP 拉到的原始页投进 `ProjectionQueue`，一个投影 Lambda 由队列事件源触发去消费，失败多次的消息进死信队列（DLQ）。本 demo 正是这套模式的原子化版本。

## 两种队列类型

| 类型 | 顺序 | 去重 | 吞吐 | 适用 |
|---|---|---|---|---|
| **标准队列（Standard）** | 尽力而为，**不保证** | 至少一次投递（可能重复） | 近乎无限 | 绝大多数场景（本 demo + 本项目用这个） |
| **FIFO 队列** | 严格先进先出 | 恰好一次（去重） | 有限（默认 300 TPS，批量 3000） | 强顺序/强去重场景 |

## 核心概念

| 概念 | 含义 |
|---|---|
| **Message** | 一条消息，body 是字符串（通常放 JSON）。最大 256 KB。 |
| **Visibility Timeout（可见性超时）** | 消息被某个消费者收到后，会暂时「隐身」一段时间，避免被别人重复处理。处理完要主动删除；超时还没删，消息重新可见、会被再投递。 |
| **Long Polling（长轮询）** | `ReceiveMessage` 等待最长 N 秒直到有消息，而不是空手立即返回。省钱、省空请求。 |
| **DLQ（死信队列）** | 一条消息被接收并失败 `maxReceiveCount` 次后，SQS 把它挪进 DLQ，不再无限重试。用来隔离「毒消息」、事后排查。 |
| **Redrive Policy** | 主队列上的配置，指明 DLQ 的 ARN 和最大重试次数。 |
| **ReceiptHandle** | 每次接收返回的临时句柄，删除消息时要用它（不是 MessageId）。 |

## 这个 demo 干了什么

`demo.ts` 跑了一条完整的消息生命周期：

1. 建死信队列（DLQ）。
2. 建主队列，挂上 redrive policy 指向 DLQ（`maxReceiveCount = 3`：失败 3 次进 DLQ），可见性超时设 30 秒。
3. 发消息：先单条 `SendMessage`，再批量 `SendMessageBatch`（一次最多 10 条，更省）。
4. 长轮询接收（`WaitTimeSeconds`），循环直到队列排空。
5. 处理成功后 `DeleteMessage`（即 ack），避免重复投递。
6. 清理：删主队列 + DLQ。

### 跑起来

```bash
# 在 demo/ 目录下
npm install          # 首次，装上 @aws-sdk/client-sqs
export AWS_REGION=us-east-1   # 凭证走 SDK 默认链
npm run sqs
```

预期输出（注意收到的顺序可能不是 1/2/3）：

```
=== Receive (long poll) and process ===
- processing: {"page":2,"kind":"raw-page"}
- processing: {"page":3,"kind":"raw-page"}
- processing: {"page":1,"kind":"raw-page"}
processed + deleted 3 messages
=== Cleanup ===
deleted main queue + DLQ
```

> **乱序是正常的。** 上面收到的是 2、3、1——标准队列只做尽力而为的顺序，不保证 FIFO。需要严格顺序就用 FIFO 队列。

### 崩了之后怎么清理

脚本会自己删队列；万一中途挂了，错误处理里会打印清理命令，大意是：

```bash
aws sqs delete-queue --queue-url \
  $(aws sqs get-queue-url --queue-name atomic-demo-projection --query QueueUrl --output text --region us-east-1) \
  --region us-east-1
# DLQ 同理
```

## 最佳实践

- **务必配 DLQ。** 没有 DLQ，一条处理不了的「毒消息」会被无限重投，拖垮消费者。给主队列配 redrive policy，把失败消息隔离出来事后查。
- **用长轮询，别用短轮询。** `WaitTimeSeconds` 设 10～20 秒，能大幅减少空请求和费用，也降延迟。短轮询（默认 0）会疯狂空转。
- **可见性超时 ≥ 处理耗时。** 设太短，消息会在你还没处理完时就重新可见、被重复消费；设太长，失败的消息要等很久才重试。按 P99 处理时间留余量。
- **消费要幂等。** 标准队列是**至少一次**投递，同一条消息可能收到多次。用业务幂等键（如本项目的主键 upsert）保证重复处理无副作用。
- **批量收发更省。** `SendMessageBatch` / 接收时 `MaxNumberOfMessages: 10`，一次 API 调用处理多条，省钱省时。
- **处理成功才删除。** 先处理、确认无误，再 `DeleteMessage`。处理中崩溃就不删，消息会自动重新可见——这正是「不丢」的保证。
- **Lambda 消费用事件源映射。** 像本项目那样让 SQS 直接触发 Lambda（`SQSPollerPolicy`），由 Lambda 服务负责轮询、批量、并发，比自己写轮询循环省心。
- **大消息走 S3。** 256 KB 上限。超大 payload 把数据存 S3，队列里只放 S3 指针（或用 Extended Client Library）。
- **最小权限。** 生产者只给 `SQSSendMessagePolicy`，消费者只给 `SQSPollerPolicy`，按队列名授权，别用 `sqs:*`。

## 常见坑

- **删消息要用 `ReceiptHandle`，不是 `MessageId`。** 而且每次接收拿到的 ReceiptHandle 都不同。
- **顺序不保证（标准队列）。** 依赖顺序的逻辑会出错，要顺序就上 FIFO。
- **可见性超时设太短** → 消息处理中被重复投递，看起来像「消息变多了」。
- **忘记删消息** → 可见性超时后无限重投，最终进 DLQ（如果配了）或一直循环。
- **空轮询费用** → 短轮询在空队列上高频调用也按请求计费；长轮询基本消除这笔开销。

## 与本项目的关系

`src/project-raw/queue.ts` 里的 `SqsProjectionQueue` 就是本 demo「发消息」那段的生产版封装：用 `SendMessageCommand` 把 `ProjectionMessage` 发进 `PROJECTION_QUEUE_URL`。`template.yaml` 里 `ProjectionQueue` + `ProjectionDeadLetterQueue` 就是本 demo 第 1、2 步建的那两个队列，只不过用 SAM 声明式定义、并把消费 Lambda 用 `Type: SQS` 事件源接了上去。
