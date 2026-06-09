# AWS 原子化 Demo

针对 AWS 核心构件的小而独立、**可运行**的 demo，每个都配一份完整的中文文档，讲清楚这个服务是什么、用来干嘛、怎么用，以及在生产中真正要紧的最佳实践。

刻意做成「原子化」：一个服务一个文件夹，零件最少，让你一次只学一样东西，并且真能跑在真实 AWS 账号上。

## 涵盖的服务

| 文件夹       | 服务             | 你会跑到的东西                                               |
|--------------|------------------|--------------------------------------------------------------|
| `s3/`        | Amazon S3        | 建桶，上传/下载/列举/删除对象（SDK）。                       |
| `dynamodb/`  | Amazon DynamoDB  | 建表，put/get/query/delete 条目（SDK）。                      |
| `sqs/`       | Amazon SQS       | 建队列 + 死信队列，发/收/删消息（SDK）。                     |
| `lambda/`    | AWS Lambda       | 用 SAM 部署一个函数，调用它，读日志。                        |
| `api/`       | API Gateway      | 用 HTTP API 把 Lambda 暴露出去，用 `curl` 调用。             |
| `eventbridge/` | EventBridge Schedule | 用托管定时规则触发 Lambda，观察 CloudWatch 日志。       |
| `sam/`       | AWS SAM          | 把 Lambda + API Gateway 串起来的 IaC 工具。                  |

三个 **SDK** demo（`s3`、`dynamodb`、`sqs`）直接用 `tsx` 跑，会自己创建并清理资源。四个**基础设施**demo（`lambda`、`api`、`eventbridge`、`sam`）用 SAM CLI 部署——`eventbridge/` 单独演示主项目定时同步使用的托管调度模式。

## 前置条件

- **Node.js 20+** —— SDK demo 跑在 `tsx` 上（无需构建步骤）。
- **AWS 凭证** —— 由 SDK 的默认凭证链解析。可通过 `aws configure`、环境变量或 SSO 配置。demo 从不读取或打印密钥。
- **AWS CLI + SAM CLI** —— 仅 `lambda`/`api`/`eventbridge`/`sam` 这几个 demo 需要。
  macOS 上用 `brew install awscli aws-sam-cli` 安装。
- **Docker** —— 可选，`sam local` 离线调用时会用到。

## 准备

```bash
cd demo
npm install

# 让每个 demo 指向同一个 region。凭证来自你的 AWS 配置。
export AWS_REGION=us-east-1
# 可选：在共享账号上隔离资源名。
export DEMO_PREFIX=atomic-demo
```

## 运行 SDK demo

```bash
npm run s3          # S3：桶 + 对象生命周期
npm run dynamodb    # DynamoDB：表 + 条目 CRUD/query
npm run sqs         # SQS：主队列 + DLQ，收发消息生命周期
```

每个脚本都会创建资源、操作它们、打印正在做什么，然后在退出前删掉一切（传 `--keep` 可保留资源）。

## 运行基础设施 demo

先看 `sam/README.md` 了解总体部署，再看 `lambda/README.md`、`api/README.md` 和 `eventbridge/README.md` 里针对各服务的逐步讲解。

EventBridge 定时触发 demo：

```bash
cd eventbridge
npm install
sam build
sam deploy --guided
sam logs --stack-name <你的-stack-name> --tail
```

这个 demo 证明线上定时任务不是本地 `setInterval`，而是 AWS 托管的 EventBridge Schedule；主项目本地的 `npm run sync:local:watch -- --every 10` 只是模拟调度行为。

## 成本与安全

这里所有东西都能轻松落在 AWS Free Tier 内，并且设计上会自我清理。资源名都带前缀（`DEMO_PREFIX`），方便辨认和删除。但话说回来，你是在真实账号里创建真实资源——跑完后想确认没有残留，去控制台看一眼。
