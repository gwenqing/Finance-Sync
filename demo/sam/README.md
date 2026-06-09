# AWS SAM —— 原子 Demo

一个端到端的无服务器应用，定义在**一个** `template.yaml` 里：一个 HTTP API 挡在一个 Lambda 前面，Lambda 读写一张 DynamoDB 表。这个 demo 展示 SAM 是*干什么用*的——把其他积木拼到一起。

```
client ──HTTP──▶ HTTP API ──▶ Lambda (notes) ──▶ DynamoDB (notes table)
                                   ▲
                          IAM + 环境变量装配，全部来自 template.yaml
```

---

## SAM 是什么

**AWS Serverless Application Model (SAM)** 是构建无服务器应用的开源框架。它是两样东西：

1. **一套模板规范** —— CloudFormation 的超集。`Transform: AWS::Serverless-2016-10-31` 这一行告诉 CloudFormation 去展开 SAM 的简写资源类型（`AWS::Serverless::Function`、`::HttpApi`、`::Api`、`::SimpleTable`），变成它们隐含的几十个原始 CloudFormation 资源（函数 + 角色 + 日志组 + API + 权限 + …）。
2. **一个 CLI**（`sam`）—— 封装构建、本地测试、打包和部署。

所以 SAM = *要写的 YAML 更少* + *一个工作流工具*，建在 CloudFormation 之上。你拿到 CloudFormation 的保证（单 stack、原子的创建/更新/回滚、漂移检测），又不必手写每一个资源。

- 官方文档：https://docs.aws.amazon.com/serverless-application-model/
- SAM CLI 参考：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-command-reference.html
- SAM 资源与属性参考：https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-specification.html

---

## 它干什么用

- 把整个无服务器 stack（计算、数据、API、权限、调度、队列）声明成**一个带版本的产物**，可评审、可部署。
- 借助 Parameters 在多环境（dev/staging/prod）做可复现部署。
- 本地迭代：`sam local invoke` / `sam local start-api` 在一个模拟 Lambda 运行时的 Docker 容器里跑函数。
- 内置最佳实践：`DynamoDBCrudPolicy` 之类是**策略模板**，会展开成限定到单个资源的最小权限 IAM。

*什么时候别用它*：对单个临时资源，AWS CLI 或控制台更快。SAM 的价值在你有一*组*相关资源、想把它们的生命周期一起管理时才体现。

---

## 这个 demo 部署了什么

`template.yaml` 在一个文件里声明了：

| 资源 | 类型 | 说明 |
|----------|------|-------|
| `NotesTable` | `AWS::DynamoDB::Table` | 按需、单表（`PK`/`SK`） |
| `NotesFunction` | `AWS::Serverless::Function` | Node 20、arm64、esbuild 打包 |
| HTTP API + 路由 | `HttpApi` 事件 | `POST /notes`、`GET /notes`（自动创建） |
| IAM 角色 + 策略 | 隐式 | `DynamoDBCrudPolicy` 仅限定到 `NotesTable` |
| 环境变量装配 | `Environment.Variables` | `TABLE_NAME` 经 `!Ref` 注入 |

模板里埋的几个教学要点：

- **Globals** —— 共享 `Runtime`/`Architectures`/`MemorySize`/`Timeout`，免得每个函数重复写。
- **Parameters** —— `TableNameSuffix` 让同一模板能部署多次。
- **`!Ref` / `!Sub`** —— 名字从 stack 名派生，所以两个 stack 永不冲突，函数也无需硬编码就能拿到表名。
- **最小权限** —— 函数只能对它自己那张表做 CRUD。

---

## 前置条件

- AWS CLI 配好凭证（`aws sts get-caller-identity` 能跑通）。
- 装好 SAM CLI（`sam --version`）。
- Docker 在运行 —— `sam build` 用 esbuild，`sam local` 需要 Docker。
- 从 demo 根目录装好依赖：`npm install`（上一级）。

---

## 怎么跑

所有命令都**在这个 `sam/` 目录下**运行。

```bash
# 1. 构建：esbuild 打包 src/handler.ts；SAM 暂存模板 + 产物。
sam build

# 2. 部署（首次：交互式，把答案存进 samconfig.toml）。
sam deploy --guided
#   Stack name:        sam-atomic-demo
#   Region:            <你的 region>
#   Confirm changeset: Y
#   Allow role creation: Y       (SAM 创建函数的 IAM 角色)

# 3. 从打印的 Outputs 里拿 API URL 和表名：
#   ApiBaseUrl  -> https://abc123.execute-api.<region>.amazonaws.com
#   TableName   -> sam-atomic-demo-notes
```

调用这个 API：

```bash
API="<Outputs 里的 ApiBaseUrl>"

# 创建一条 note
curl -s -X POST "$API/notes" \
  -H 'content-type: application/json' \
  -d '{"text":"learn SAM"}'
# -> {"id":"...","text":"learn SAM","createdAt":"..."}

# 列出 notes
curl -s "$API/notes"
# -> {"count":1,"notes":[{"id":"...","text":"learn SAM","createdAt":"..."}]}
```

### 本地测试（不部署，需要 Docker）

```bash
# 用一个合成的 HTTP API 事件调用函数：
sam local invoke NotesFunction -e events/list.json   # 如果你加了事件文件

# 或者把整个 API 跑在本地 http://127.0.0.1:3000
sam local start-api
curl -s http://127.0.0.1:3000/notes
```

> 本地 DynamoDB 是另一套搭法（Docker 里的 DynamoDB Local + 一个 endpoint 覆盖）。本 demo 指向真实表，所以这里 `sam local` 主要用来检查请求/响应的装配。

### 检查与拆除

```bash
sam list stack-outputs --stack-name sam-atomic-demo   # 重新打印 outputs
sam logs --stack-name sam-atomic-demo --tail          # 流式查看函数日志
sam delete --stack-name sam-atomic-demo               # 删除整个 stack
```

`sam delete` 一步删掉函数、角色、API **以及 DynamoDB 表**（连同数据）——是一键部署的逆操作。

---

## 它一步步怎么工作

1. `sam build` 读 `template.yaml`，对函数跑 esbuild `BuildMethod`（TS → 一个打包好的 `.mjs`），把处理后的模板 + 产物写到 `.aws-sam/`。
2. `sam deploy` 把产物打包上传到 SAM 托管的一个 S3 桶，然后把展开后的模板作为一个**变更集（changeset）**提交给 CloudFormation。
3. CloudFormation 把每个资源作为一个原子 stack 创建/更新。任一资源失败，整个 stack 回滚——不留半部署状态。
4. `!Ref NotesTable` 在部署时解析成真实表名，落进函数的 `TABLE_NAME` 环境变量；`DynamoDBCrudPolicy` 解析成一个限定到那张表 ARN 的 IAM 策略。

---

## 最佳实践

- **一个可部署应用一个 stack。** 把相关资源放进一个模板，让它们的生命周期（和回滚）保持原子。只有当团队/生命周期真正分化时才拆。
- **用策略模板，别用 `dynamodb:*`。** `DynamoDBCrudPolicy`、`S3ReadPolicy` 等会展开成限定到单个资源的最小权限 IAM。只有没有合适模板时才用原始策略。
- **把按环境变化的值参数化**（表后缀、调度、日志级别），而不是为每个环境改模板。配合 `samconfig.toml` 里的命名配置（`sam deploy --config-env prod`）。
- **在 `Globals` 里钉死 runtime 和架构**，让每个函数保持一致，升级时只改一处。
- **密钥别进模板。** 引用 SSM Parameter Store 或 Secrets Manager 的 ARN；绝不在 `Environment.Variables` 里内联凭证。
- **提交 `template.yaml` 和 `samconfig.toml`；绝不提交 `.aws-sam/`。** 构建目录是可再生产物（已在 `.gitignore` 里）。
- **给 stack 打标签**（`sam deploy --tags project=... env=...`），便于成本归集和清理。
- **在共享/生产账号里先评审变更集再应用**（`--no-execute-changeset`，然后检查），别盲目 `--guided` 部署。

---

## 常见坑

- **没凭证 / region 错了** —— `sam deploy` 会快速失败。先查 `aws sts get-caller-identity` 和你的 region。
- **Docker 没运行** —— `sam build`（esbuild）和 `sam local` 都需要它。
- **`CAPABILITY_IAM` 提示** —— SAM 会创建 IAM 角色；你必须放行。用 `--guided` 时是个提示；CI 里加 `--capabilities CAPABILITY_IAM`。
- **在控制台手改资源**会造成漂移；CloudFormation 下次部署可能覆盖或失败。改模板，别改控制台。
- **忘了 `sam delete`** 会把表（连同数据/费用）留在那儿。
