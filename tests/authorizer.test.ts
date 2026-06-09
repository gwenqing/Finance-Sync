/**
 * HTTP API 统一访问授权器（Lambda authorizer）测试。
 *
 * 覆盖：缺 x-api-key → 拒绝；key 错 → 拒绝；key 对 → 放行；
 * 大小写不敏感的 header 提取；SSM 异常 → fail-closed 拒绝。
 *
 * 注：authorizer 模块级缓存了 API key（容器复用优化）。为避免测试间缓存串扰，
 * 每个用例用 vi.resetModules() + 动态 import 拿到全新模块实例。
 */

import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ssmMock = mockClient(SSMClient);

const SECRET = "s3cr3t-high-entropy-key";

function event(headers?: Record<string, string>) {
  return { headers } as unknown as Record<string, unknown>;
}

async function freshHandler() {
  vi.resetModules();
  const mod = await import("../src/authorizer/app.js");
  return mod.handler;
}

describe("api access authorizer", () => {
  beforeEach(() => {
    ssmMock.reset();
    process.env.API_KEY_PARAMETER_NAME = "/stack/api-access-key";
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: SECRET } });
  });

  afterEach(() => {
    delete process.env.API_KEY_PARAMETER_NAME;
  });

  it("缺少 x-api-key → 拒绝，且不读 SSM", async () => {
    const handler = await freshHandler();
    const result = await handler(event({}) as never);
    expect(result.isAuthorized).toBe(false);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  it("key 不匹配 → 拒绝", async () => {
    const handler = await freshHandler();
    const result = await handler(event({ "x-api-key": "wrong" }) as never);
    expect(result.isAuthorized).toBe(false);
  });

  it("key 匹配 → 放行", async () => {
    const handler = await freshHandler();
    const result = await handler(event({ "x-api-key": SECRET }) as never);
    expect(result.isAuthorized).toBe(true);
  });

  it("header 名大小写不敏感", async () => {
    const handler = await freshHandler();
    const result = await handler(event({ "X-Api-Key": SECRET }) as never);
    expect(result.isAuthorized).toBe(true);
  });

  it("SSM 读取失败 → fail-closed 拒绝（不抛错）", async () => {
    const handler = await freshHandler();
    ssmMock.reset();
    ssmMock.on(GetParameterCommand).rejects(new Error("ssm unreachable"));
    const result = await handler(event({ "x-api-key": SECRET }) as never);
    expect(result.isAuthorized).toBe(false);
  });
});
