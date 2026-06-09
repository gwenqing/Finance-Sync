# API Gateway（HTTP API）—— 原子 Demo

一个 Lambda 坐在 **HTTP API** 后面，带两条路由：

| 路由 | 干什么 |
|-------|--------------|
| `GET /hello?name=<x>` | 用查询串里的 name 打招呼（`name` 默认 `world`）。 |
| `POST /echo` | 解析 JSON 请求体并原样回显。 |

## 它是什么

**Amazon API Gateway** 是 HTTP 请求的全托管「前门」。它终结 TLS、解析请求、按需鉴权，然后把一个事件代理给你的后端（这里是 Lambda），再把结果映射回 HTTP 响应。你不运行也不扩展任何服务器。

API Gateway 有两种形态：

- **HTTP API**（这里用的）—— 较新，便宜约 70%，更低延迟，配置更简单。内置 JWT 鉴权、CORS 和 Lambda 代理集成。
- **REST API** —— 较老，功能更多（请求/响应转换、API key + 用量计划、WAF、边缘优化端点、细粒度限流）。

对大多数 Lambda 支撑的 JSON 服务，HTTP API 是正确的默认选择。

## 它干什么用

- 把 Lambda 函数（或其他后端）暴露成公网/私网 HTTP 端点。
- Webhook、移动端/Web 后端、内部微服务 API。
- 在不改代码的前提下加上横切关注点（CORS、鉴权、限流）。

## 怎么用（本 demo）

用 SAM 部署。函数上的 `HttpApi` 事件源让 SAM 自动创建 API、路由和调用权限。

```bash
cd api
sam build          # esbuild 打包 src/handler.ts
sam deploy --guided  # 首次：给 stack 命名、选 region、保存配置
```

部署后 SAM 会打印 `ApiBaseUrl`。调用这些路由：

```bash
# 带查询串的 GET
curl "https://<api-id>.execute-api.<region>.amazonaws.com/hello?name=Kiro"
# -> {"message":"Hello, Kiro!"}

# 带 JSON 体的 POST
curl -X POST "https://<api-id>.execute-api.<region>.amazonaws.com/echo" \
  -H "content-type: application/json" \
  -d '{"hello":"world"}'
# -> {"youSent":{"hello":"world"}}
```

测试时尾随日志：

```bash
sam logs --stack-name <stack-name> --tail
```

清理：

```bash
sam delete --stack-name <stack-name>
```

## 请求/响应契约（HTTP API v2）

你的 handler 收到一个 `APIGatewayProxyEventV2`，返回一个 `APIGatewayProxyResultV2`：

- **进：** `routeKey`（如 `"GET /hello"`）、`queryStringParameters`、`headers`、`body`（一个字符串，可能 base64 编码——检查 `isBase64Encoded`）。
- **出：** `{ statusCode, headers, body }`，其中 `body` 是**字符串**（用 `JSON.stringify`）。直接返回一个裸对象也行（代理简写），但显式的结构能让你掌控状态码和 header。

## 最佳实践

- **在边缘校验输入。** 坏的查询参数/请求体 → 返回 `400` 并给清晰信息，别让它变成 `500`。
- **绝不泄露内部细节。** 捕获未预期异常，把细节记到 CloudWatch，对调用方返回一个通用的 `500`（本 demo 两者都做了）。
- **谨慎设置 CORS。** `AllowOrigins: "*"` 对 demo 没问题；生产里要列出确切来源，且只放你需要的方法/头。
- **上线前加鉴权。** HTTP API 支持 JWT 授权方（Cognito/OIDC）和 Lambda 授权方。本 demo 刻意**开放**——不要把无鉴权的写端点投到生产。
- **真实流量用 stage + 限流**，并开启访问日志。
- **随着 API 变大,优先一路由一函数**,这样每个都有最小权限 IAM 和独立扩展。一个多路复用函数（像本 demo）在规模还小时没问题。
- **注意负载限制：** HTTP API 请求/响应体上限约 10 MB,且请求须在 30s 内完成；大对象改用 S3 流式传输。

## 文件

- `src/handler.ts` —— Lambda handler（路由分发、校验、JSON 收发）。
- `template.yaml` —— SAM 模板：HTTP API + 路由 + 函数 + CORS。

## 官方文档

- HTTP API：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api.html
- HTTP vs REST 怎么选：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html
- 负载格式 v2：https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html
- SAM HttpApi 事件：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-property-function-httpapi.html
