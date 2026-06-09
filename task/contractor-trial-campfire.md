# 入职前小练习

> 不要求完美，主要看工程思路和代码习惯。2 天内完成。

---

## 背景

公司管理后台需要对接 Campfire ERP 的财务数据（合同、发票、供应商等）。这个练习只取其中一小块：建数据模型、写一个查询接口、部署到 AWS。

可参考 [Campfire API 文档](https://docs.campfire.co/docs/api-1) 了解数据模型，但**不需要真的接入**，用几条写死的 seed 数据即可。

---

## 交付内容

### 1. 数据建模

设计 DynamoDB 表结构，覆盖两个实体：

- **供应商**（suppliers）：名称、联系方式、税号等
- **发票**（invoices）：金额、币种、日期、关联供应商

要求：想清楚 PK/SK 怎么设计、是否需要 GSI、怎么支持"按 supplier_id 查所有发票"这个查询。

**输出：** 表设计说明文档（PK/SK/GSI 的含义和理由）+ 一小段文字解释你的设计思路。

### 2. Lambda 查询函数

用 Python 写一个 Lambda 函数：

- 接收 `supplier_id` 参数
- 查 DynamoDB，返回该供应商的所有发票
- 返回 JSON

Seed 数据手动插入几条即可，不需要写自动化脚本。

### 3. API Gateway + 部署

- API Gateway HTTP API，一个端点：`GET /invoices?supplier_id=xxx`，指向 Lambda
- 用 **AWS SAM**（template.yaml）定义全部资源：Lambda + API Gateway + DynamoDB
- `sam deploy` 一键部署
- 部署后在 README 里贴上可访问的 API URL

### 4. README

写一份简短的 README，至少覆盖：

- 怎么部署（`sam deploy` 命令）
- 表结构说明
- 一个你做的关键设计选择及理由

---

## 技术约束

| 项 | 要求 |
|----|------|
| 语言 | Python 3.12+ |
| 计算 | AWS Lambda |
| 数据库 | DynamoDB（Free Tier 免费，不会产生费用） |
| API 网关 | API Gateway HTTP API |
| 基础设施即代码 | AWS SAM（template.yaml） |
| AI 工具 | 鼓励使用，但需自己把关质量 |

---

## 交付

- GitHub 仓库链接（公开或私有都可，私有的话加我）
- 截止：**2 天内**
- 有问题随时微信我，不用自己闷头搞
