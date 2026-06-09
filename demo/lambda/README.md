# AWS Lambda

## 它是什么

AWS Lambda 让你运行代码而无需管理服务器。你上传一个函数；Lambda 在*事件*（一个 HTTP 请求、一条队列消息、一个定时器、一次直接 API 调用等）触发时按需运行它，自动从零扩展到数千并发执行，且你只为实际用掉的计算时间付费——按毫秒计费。

核心契约极简：**事件进，结果出**。你的 handler 收到一个 JSON 事件，返回一个值（或抛异常）。其余的一切——预置、扩展、打补丁、可用性——都是 AWS 的事。

- 官方文档：https://docs.aws.amazon.com/lambda/latest/dg/welcome.html
- Node.js 运行时：https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html
- 定价：https://aws.amazon.com/lambda/pricing/

## 本 demo 有什么

| 文件 | 用途 |
|------|---------|
| `src/handler.ts` | 函数本体。对一组数字求和；展示类型化事件、校验、日志，以及成功/错误的返回结构。 |
| `template.yaml` | 部署该函数的 SAM 模板（Node 20、arm64、esbuild 打包）。 |
| `invoke.ts` | 通过 AWS SDK 同步调用已部署的函数，打印结果 + 尾部日志。 |

业务逻辑刻意做得很简单，好让重点落在 Lambda 机制上，而不是算法。

## 怎么跑

这个 demo 会部署一个真实函数，所以用 SAM（不是裸 `tsx`）。

```bash
# 在 demo/ 下
npm install

# 1. 构建 + 部署函数
cd lambda
sam build                 # esbuild 把 handler.ts 打包成单个 .mjs 文件
sam deploy --guided       # 首次：选 stack 名 + region，保存配置
                          # 之后：直接 `sam deploy`

# sam 会打印 Outputs 段。复制其中的 FunctionName 值。

# 2. 从 SDK 调用它（在 demo/ 根目录跑）
cd ..
FUNCTION_NAME=<output里的名字> npm run lambda:invoke
```

预期输出：一个像 `{"ok":true,"count":4,"sum":10}` 的 JSON 负载，外加最后 4 KB 的 CloudWatch 日志。

你也可以不部署、用 Docker 在本地调用：

```bash
cd lambda
sam build
echo '{"numbers":[1,2,3]}' | sam local invoke SumFunction --event -
```

## 清理

```bash
cd lambda
sam delete            # 删除函数、角色和日志组
```

## 关键概念

- **Handler 签名。** `export const handler = async (event) => result`。异步 handler 返回一个值或抛异常；不需要老式的 `callback(err, data)` 写法。对于同步调用，返回值会被序列化回调用方。
- **调用类型。** *同步*（`RequestResponse`）等待结果——本 demo 里 API Gateway 和 SDK 调用就是这种。*异步*（`Event`）把事件入队后立即返回，带自动重试。*流/轮询*源（SQS、Kinesis、DynamoDB Streams）批量拉取。
- **冷启动。** 空闲后的首次调用要付初始化时间（下载代码、启动运行时、跑顶层模块代码）。保持依赖精简，把昂贵的初始化放在模块作用域只做一次，好让热调用复用。
- **日志。** 任何写到 stdout/stderr 的内容都会进 CloudWatch Logs。结构化 JSON 日志便于之后用 CloudWatch Logs Insights 查询。
- **用环境变量配置。** 别硬编码资源名；从 `process.env` 读，由你的 IaC（SAM/CloudFormation）注入。

## 最佳实践

- **最小权限 IAM。** 只给每个函数它需要的动作（`DynamoDBReadPolicy`，而非 `dynamodb:*`）。一个函数一个角色。
- **保持 handler 瘦。** 解析事件、调你的逻辑、组装响应。把业务规则放进独立模块,这样不用 Lambda 运行时也能单测。
- **只初始化一次。** 在模块作用域创建 SDK 客户端、读取配置，而不是在 handler 内部,好让热调用复用。
- **设合理的超时和内存。** 内存同时按比例放大 CPU,所以更多内存若能让任务按比例更快完成,反而可能*更便宜*。要测。
- **让 handler 幂等**,当来源可能重试时（异步调用、SQS、EventBridge 都是至少一次）。
- **别把密钥明文放环境变量。** 运行时从 SSM Parameter Store（SecureString）或 Secrets Manager 读取。
- **打包,别上传 node_modules。** esbuild（`BuildMethod: esbuild`）产出单个小文件 → 更快的冷启动、更小的部署。
- **优先 arm64（Graviton）。** 对 Node 负载更便宜、通常也更快。

## 坑

- **ESM + `require`。** 打包后的 ESM 没有 `require`。模板注入了一段 `createRequire` banner,好让任何传递依赖里的 CommonJS 仍能工作。
- **异步陷阱。** 你没 `await` 的悬空 promise,可能在 handler 返回时被冻结。永远 `await` 你的工作。
- **负载限制。** 同步请求/响应 6 MB,异步 256 KB。更大的数据请传 S3 指针,而非字节本身。
- **15 分钟上限。** Lambda 单次调用上限 15 分钟。长任务该交给 Step Functions、Fargate 或 Batch。
