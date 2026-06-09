# EventBridge Schedule Demo

EventBridge Schedule 是 AWS 托管的定时触发器。你不用自己跑 cron，也不用让某台机器常驻；规则到点后由 AWS 调用目标服务。最常见的目标就是 Lambda。

主项目里的定时同步就是这个模式：

```text
EventBridge Schedule -> SyncErpFunction -> S3 raw + FileMetadata + SyncState + SQS
```

这个 demo 把它缩到最小：一个 `rate(1 minute)` 规则触发一个 Lambda，Lambda 只打印一条结构化日志。

## 本 Demo 部署了什么

- 一个 Lambda：`ScheduledJobFunction`
- 一个 EventBridge schedule rule：SAM 里的 `Type: Schedule`
- 一个 CloudWatch LogGroup：保留 1 天，避免 demo 日志长期堆积

关键配置在 `template.yaml`：

```yaml
Events:
  EveryMinute:
    Type: Schedule
    Properties:
      Schedule: !Ref ScheduleExpression
      Enabled: true
```

`ScheduleExpression` 默认是 `rate(1 minute)`。主项目默认是 `rate(1 hour)`，只是频率不同。

## 怎么用

```bash
cd demo/eventbridge
npm install

sam build
sam deploy --guided
```

部署后等 1 到 2 分钟，然后看日志：

```bash
sam logs --stack-name <你的-stack-name> --tail
```

你会看到类似：

```json
{"level":"info","service":"eventbridge-demo","message":"scheduled event received","schedule_time":"2026-06-09T08:00:00Z"}
```

也可以部署时改频率：

```bash
sam deploy --parameter-overrides ScheduleExpression="rate(5 minutes)"
```

## 和本地 Demo 的关系

EventBridge 是 AWS 托管服务，本地没有真正的 EventBridge 调度器。所以主项目本地用：

```bash
npm run sync:local:watch -- --every 10
```

这只是用 `setInterval` 模拟“每隔一段时间触发一次”。线上部署后，真正触发 `SyncErpFunction` 的是 `template.yaml` 里的 EventBridge `Schedule`。

核心区别：

| 场景 | 谁负责定时 | 作用 |
|------|------------|------|
| 本地调试 | `sync-local.ts` 的 `setInterval` | 验证同步业务逻辑 |
| AWS 部署 | EventBridge Schedule | 生产级托管调度 |

## 清理

```bash
sam delete --stack-name <你的-stack-name>
```

`rate(1 minute)` 会频繁调用 Lambda，demo 完成后应及时删除 stack。
