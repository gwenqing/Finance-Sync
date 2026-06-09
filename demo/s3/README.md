# Amazon S3（Simple Storage Service）

## 它是什么

Amazon S3 是 AWS 的对象存储服务。你把**对象**（一串字节加上元数据）存进**桶**（全局命名、绑定到某个 region 的容器）里。它不是文件系统，也不是块设备——没有真正的目录，只有键（key）。像 `hello/world.txt` 这样的键是一个扁平字符串；控制台把 `/` 渲染成文件夹只是为了方便看。

- **官方文档：** https://docs.aws.amazon.com/s3/
- **API 参考：** https://docs.aws.amazon.com/AmazonS3/latest/API/Welcome.html
- **JS SDK v3 客户端：** https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-s3/

## 用来干嘛

- 静态资源（图片、视频、JS/CSS 包）——通常前面挂 CloudFront。
- 数据湖 / 分析存储（原始 + 加工后的数据，供 Athena 等查询）。
- 备份、日志和归档（配合生命周期规则转入 Glacier 各层）。
- 服务间交接（一个服务写对象，另一个读，常由 S3 事件通知触发）。
- 通过 **预签名 URL（presigned URL）** 做大文件传输——给客户端一个限时 URL，让它直接上传/下载，无需让字节流经你的服务器。

持久性是 11 个 9（99.999999999%）；可用性目标约 99.9%+，视存储类别而定。

## 关键概念

| 概念 | 含义 |
| --- | --- |
| 桶（Bucket） | 顶层容器。名字在**所有 AWS 账号间全局唯一**，绑定到一个 region。 |
| 对象（Object） | 被存储的实体：字节体 + 元数据 + 一个键。最大 5 TB。 |
| 键（Key） | 对象在桶内的完整名字（如 `invoices/2026/01.pdf`）。 |
| 前缀（Prefix） | 键的开头一段，用于列举/过滤（`invoices/`）。模拟文件夹。 |
| 存储类别 | 成本/延迟的权衡：Standard、Intelligent-Tiering、Standard-IA、Glacier 等。 |
| 版本控制 | 保留对象的每个版本而不是覆盖。默认关闭。 |
| 预签名 URL | 一个带签名、会过期的 URL，临时授予对某个对象操作的访问权。 |

## 怎么用（本 demo）

demo（`demo.ts`）会对一个真实账号跑一遍完整的对象生命周期：

1. 创建一个私有桶（region 感知：`us-east-1` 必须省略 `LocationConstraint`，其他 region 必须带上）。
2. `PutObject`，显式指定 `Content-Type` 并开启服务端加密（SSE-S3 / `AES256`）。
3. `GetObject` 并验证字节体逐字节往返一致。
4. 在 `hello/` 前缀下 `ListObjectsV2`。
5. 生成一个有效期 5 分钟的预签名 `GET` URL。
6. 清理：先删对象，再删桶。

### 跑起来

```bash
# 在 demo/ 下
npm install            # 一次性，安装所有 demo 依赖
export AWS_REGION=us-east-1   # 或你的 region；凭证走 SDK 默认链
npm run s3
```

预期输出末尾：

```
=== Presigned GET URL (valid 5 min) ===
https://atomic-demo-s3-....s3.amazonaws.com/hello/world.txt?X-Amz-...
=== Cleanup ===
deleted object + bucket
```

在脚本完成清理之前，把预签名 URL 贴进浏览器，就能看到它直接把对象返回出来。

### 中途崩溃后的清理

桶必须为空才能删除。如果 demo 在建桶之后挂了，错误处理器会打印确切的命令；一般来说：

```bash
aws s3 rb s3://<bucket-name> --force --region <region>
```

## 最佳实践

- **阻断公共访问（Block Public Access）。** 除非你有明确理由，否则让账号级和桶级的四个公共访问阻断开关都保持开启。绝大多数「S3 数据泄露」事件都是桶被不小心设成公开。要对外提供公共内容，用 CloudFront + Origin Access Control，而不是公开桶。
- **永远加密。** 现在 S3 默认用 SSE-S3 加密新对象；受监管的数据用 SSE-KMS 配客户托管密钥，以获得审计 + 轮换能力。
- **优先用 IAM 角色 + 预签名 URL，而非长期密钥。** 绝不要把凭证嵌进客户端；发放预签名 URL（本 demo 演示了怎么做），或对浏览器/移动端上传用 Cognito/STS。
- **用生命周期规则**把冷数据转到更便宜的类别，并清理未完成的分段上传（一个隐形的成本漏洞）。
- **对存放重要状态的桶开启版本控制 + MFA Delete**，这样覆盖或删除都可恢复。
- **大对象用分段上传**（建议 >100 MB，>5 GB 必须）。SDK 的 `@aws-sdk/lib-storage` `Upload` 帮手会自动处理。
- **别靠列举来找单个对象。** `ListObjectsV2` 是分页的，且列举是最终一致的；如果你知道键，直接 `GetObject`/`HeadObject`。
- **按规模选键，而非按好看选键。** S3 按前缀扩展；高吞吐负载应把键分散到多个前缀，而不是挤在单个热点前缀。
- **需要审计谁读写了哪个对象时**，开启访问日志 / CloudTrail 数据事件。

## 常见坑

- 桶名是**全局**的——`BucketAlreadyExists`/`...OwnedByYou` 报错意味着已经有人（可能就是你）占了这个名字。demo 会追加时间戳。
- `us-east-1` + `LocationConstraint` = `InvalidLocationConstraint`。在那里要省略它。
- 删除非空桶会失败；先清空。
- SDK v3 里 `GetObject` 的 body 是一个流——用 `transformToString()` / `transformToByteArray()`，别当成普通字符串。
