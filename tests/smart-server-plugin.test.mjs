import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// 仅在测试进程内拦截：忽略 host 插件包装与真实 sidecar，直接验证 server RPC 编排胶水。
const pluginStub = `export const Plugin = { define(definition) { return definition; } };`;
const pluginUrl = `data:text/javascript;base64,${Buffer.from(pluginStub).toString("base64")}`;

const sidecarStub = `
export class SidecarError extends Error {
  constructor(message, code = "internal") {
    super(message);
    this.name = "SidecarError";
    this.code = code;
  }
}
export function acquireSidecar() {
  const sidecar = {
    call(method, params, signal, options) {
      const state = globalThis.__smartSidecarState;
      state.calls.push({ method, params, signal, options });
      const handler = state.handlers.get(method);
      if (handler) return handler(params, signal, options);
      if (method === "warm") return Promise.resolve({ segments: 1, sessions: 1 });
      return Promise.resolve({});
    },
  };
  return { sidecar, refs: 1 };
}
export function releaseSidecar() {}
`;
const sidecarUrl = `data:text/javascript;base64,${Buffer.from(sidecarStub).toString("base64")}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/plugin") return { url: pluginUrl, shortCircuit: true };
    if (specifier === "./sidecar.ts" && context.parentURL?.includes("/plugin/index.ts")) {
      return { url: sidecarUrl, shortCircuit: true };
    }
    if (specifier === "./rpc.js" && context.parentURL?.includes("/plugin/index.ts")) {
      return { url: new URL("./rpc.ts", context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

globalThis.__smartSidecarState = {
  calls: [],
  handlers: new Map(),
};

const plugin = (await import("../plugin/index.ts")).default;

function candidate(id, overrides = {}) {
  return {
    segmentId: id,
    sessionId: `ses_${id}`,
    messageId: `msg_${id}`,
    kind: "assistant",
    ts: 1000 + id,
    title: `会话 ${id}`,
    directory: "/w",
    snippet: `连接池候选 ${id}`,
    matchStart: 0,
    matchEnd: 3,
    score: 1,
    ...overrides,
  };
}

async function setupPlugin({
  generate,
  defaultModel = "default",
  candidates = [candidate(1), candidate(2)],
  matched = 2,
} = {}) {
  const modelInfo =
    defaultModel === "default"
      ? {
          providerID: "opencode-go",
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
        }
      : defaultModel;
  const state = globalThis.__smartSidecarState;
  state.calls = [];
  state.handlers = new Map();
  state.handlers.set("smartCandidates", async () => ({
    matched,
    candidates,
    hitTerms: ["索引"],
    hitGroups: [{ name: "base", terms: ["索引"] }],
  }));
  const generateCalls = [];
  const modelDefaultCalls = [];
  let registered = null;
  const ctx = {
    event: {
      subscribe() {
        return (async function* empty() {})();
      },
    },
    rpc: {
      async register(definition, handlers) {
        registered = { definition, handlers };
        return { dispose: async () => {} };
      },
    },
    model: {
      async default() {
        modelDefaultCalls.push(true);
        return { location: {}, data: modelInfo };
      },
    },
    experimental: {
      generate: {
        async text(input, options) {
          generateCalls.push({ input, options });
          return { text: await generate(input, generateCalls.length) };
        },
      },
    },
  };
  const cleanup = await plugin.setup(ctx);
  return {
    cleanup,
    registered,
    state,
    generateCalls,
    modelDefaultCalls,
    call: (input, signal = new AbortController().signal) =>
      registered.handlers.smartSearch(input, {
        signal,
        error: (type, message, data) => ({ __error: { type, message, data } }),
      }),
  };
}

test("server 插件 smartSearch：默认模型回退、两调用编排、猜词组 sidecar 参数与输出映射", async () => {
  const env = await setupPlugin({
    generate(input) {
      if (input.prompt.includes("查询猜词助手")) {
        assert.match(input.prompt, /用户查询：上次索引重建很慢/);
        return JSON.stringify({
          intent: "查找索引重建慢的解决过程",
          must_guess: ["索引重建"],
          synonym_guess: ["增量同步"],
          alt_queries: ["索引重建 并发"],
          hypothetical: "把同步改成后台任务。",
        });
      }
      assert.match(input.prompt, /用户原始查询：上次索引重建很慢/);
      assert.match(input.prompt, /精筛器/);
      assert.match(input.prompt, /检索意图：查找索引重建慢的解决过程/);
      assert.match(input.prompt, /1\. \[assistant\]/);
      return JSON.stringify({ results: [{ id: 2, reason: "解释了解决过程" }] });
    },
  });
  try {
    const output = await env.call({
      query: "上次索引重建很慢怎么解决",
      limit: 10,
      includeReasoning: true,
    });
    assert.equal(output.mode, "smart");
    assert.equal(output.degraded, false);
    assert.ok(output.terms.includes("索引"));
    assert.ok(output.terms.includes("重建"));
    assert.deepEqual(output.rewritten, ["索引重建 并发"]);
    assert.deepEqual(output.hitTerms, ["索引"]);
    assert.deepEqual(output.hitGroups, [{ name: "base", terms: ["索引"] }]);
    assert.equal(output.candidates, 2);
    assert.deepEqual(output.modelUsed, {
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
    });
    assert.equal(output.items.length, 1);
    assert.equal(output.items[0].segmentId, 2);
    assert.equal(output.items[0].reason, "解释了解决过程");
    assert.equal(env.modelDefaultCalls.length, 1);
    assert.equal(env.generateCalls.length, 2);
    assert.match(env.generateCalls[0].input.prompt, /查询猜词助手/);
    assert.match(env.generateCalls[1].input.prompt, /精筛器/);
    for (const call of env.generateCalls) {
      assert.deepEqual(call.input.model, {
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
      });
      assert.ok(call.options.signal instanceof AbortSignal);
    }
    assert.equal(env.state.calls.some((call) => call.method === "search"), false);
    const sidecarCall = env.state.calls.find((call) => call.method === "smartCandidates");
    assert.ok(sidecarCall);
    assert.equal(sidecarCall.params.limit, 96);
    assert.equal(sidecarCall.params.groupCap, 24);
    assert.equal(sidecarCall.params.sessionCap, 4);
    assert.equal(sidecarCall.params.commonRatio, 0.02);
    assert.equal(sidecarCall.params.maxPerSession, 2);
    assert.equal(sidecarCall.params.overflowMaxPerSession, 4);
    assert.equal(sidecarCall.params.maxChars, 200);
    assert.equal(sidecarCall.params.includeReasoning, true);
    assert.equal(sidecarCall.params.includeTools, true);
    assert.equal(sidecarCall.options.timeoutMs, 30_000);
    const groups = sidecarCall.params.groups;
    assert.ok(Array.isArray(groups));
    assert.equal(groups[0].name, "base");
    assert.equal(groups[0].base, true);
    assert.equal(groups[0].weight, 2);
    assert.ok(groups[0].terms.includes("索引"));
    assert.ok(groups[0].terms.includes("重建"));
    assert.equal(groups[0].terms.length <= 16, true);
    assert.ok(Array.isArray(groups[0].lanes));
    assert.equal(groups[0].lanes.length, 1);
    assert.deepEqual(groups[0].lanes[0], {
      terms: groups[0].terms,
      weight: 1,
    });
    assert.deepEqual(
      groups.slice(1).map((group) => group.name),
      ["must_guess", "synonym_guess", "alt_queries#1", "hypothetical"],
    );
    assert.equal(groups[1].terms[0], "索引重建");
    assert.equal(groups[1].weight, 0.9);

    const expandCall = env.state.calls.find((call) => call.method === "smartExpand");
    assert.ok(expandCall);
    assert.deepEqual(expandCall.params.items, [{ segmentId: 1 }, { segmentId: 2 }]);
    assert.ok(expandCall.params.terms.includes("索引"));
    assert.ok(expandCall.params.terms.includes("索引重建"));
    assert.equal(expandCall.params.terms[0], "索引");
    assert.equal(expandCall.params.maxChars, 1200);
    assert.equal(expandCall.params.includeReasoning, true);
    assert.equal(expandCall.params.includeTools, true);
    assert.equal(expandCall.options.timeoutMs, 30_000);

    // 第二次同查询命中结果缓存：不再调用模型与 sidecar。
    const cached = await env.call({ query: "上次索引重建很慢怎么解决", limit: 10, includeReasoning: true });
    assert.deepEqual(cached, output);
    assert.equal(env.generateCalls.length, 2);
    assert.equal(env.state.calls.filter((call) => call.method === "smartCandidates").length, 1);
  } finally {
    await env.cleanup();
  }
});

test("server 插件 smartSearch：显式模型覆盖默认模型且不继承 variant", async () => {
  const env = await setupPlugin({
    generate(input) {
      if (input.prompt.includes("查询猜词助手")) {
        return JSON.stringify({ intent: "连接池", must_guess: ["连接池"] });
      }
      return '{"results":[{"id":1,"reason":"相关"}]}';
    },
  });
  try {
    const output = await env.call({
      query: "连接池",
      model: { providerID: "deepseek", id: "deepseek-flash" },
    });
    assert.equal(output.items.length, 1);
    assert.equal(output.degraded, false);
    assert.equal(env.modelDefaultCalls.length, 0);
    assert.equal(env.generateCalls.length, 2);
    assert.deepEqual(env.generateCalls[0].input.model, {
      providerID: "deepseek",
      id: "deepseek-flash",
    });
    assert.deepEqual(env.generateCalls[1].input.model, {
      providerID: "deepseek",
      id: "deepseek-flash",
    });
    assert.equal("variant" in env.generateCalls[0].input.model, false);
    assert.equal("variant" in env.generateCalls[1].input.model, false);
    assert.deepEqual(output.modelUsed, {
      providerID: "deepseek",
      id: "deepseek-flash",
      name: "deepseek/deepseek-flash",
    });

    const withVariant = await env.call({
      query: "连接池",
      model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
    });
    assert.equal(withVariant.degraded, false);
    assert.equal(env.generateCalls.length, 4);
    for (const call of env.generateCalls.slice(2)) {
      assert.deepEqual(call.input.model, {
        providerID: "deepseek",
        id: "deepseek-flash",
        variant: "high",
      });
    }
  } finally {
    await env.cleanup();
  }
});

test("server 插件 smartSearch：无默认模型/未就绪/精筛失败降级的 RPC 错误映射", async () => {
  // 无默认模型。
  const noModel = await setupPlugin({ defaultModel: null });
  try {
    const result = await noModel.call({ query: "连接池" });
    assert.equal(result.__error.type, "model_unavailable");
    assert.match(result.__error.message, /没有可用的默认模型/);
    assert.equal(noModel.generateCalls.length, 0);
  } finally {
    await noModel.cleanup();
  }

  const env = await setupPlugin({
    generate(input) {
      if (input.prompt.includes("查询猜词助手")) {
        return JSON.stringify({ intent: "索引重建", must_guess: ["索引重建"] });
      }
      return "not json";
    },
  });
  try {
    // sidecar 未就绪 → not_ready。
    const { SidecarError } = await import(sidecarUrl);
    env.state.handlers.set("smartCandidates", async () => {
      throw new SidecarError("索引为空", "not_ready");
    });
    const notReady = await env.call({ query: "另一个查询" });
    assert.equal(notReady.__error.type, "not_ready");
    assert.deepEqual(notReady.__error.data, { reason: "索引为空" });

    // 精筛非法 JSON → 降级成功并返回本地候选。
    env.state.handlers.set("smartCandidates", async () => ({
      matched: 1,
      candidates: [candidate(7)],
    }));
    const degraded = await env.call({ query: "第三个查询" });
    assert.equal(degraded.degraded, true);
    assert.match(degraded.reason, /^AI 精筛失败，以下为本地候选：/);
    assert.equal(degraded.items[0].segmentId, 7);
  } finally {
    await env.cleanup();
  }
});

test("server 插件 smartSearch：索引 revision 变化使结果缓存失效", async () => {
  let revision = "r1";
  const env = await setupPlugin({
    generate(input) {
      return input.prompt.includes("查询猜词助手")
        ? JSON.stringify({ intent: "缓存测试", must_guess: ["连接池"] })
        : '{"results":[{"id":1,"reason":"命中"}]}';
    },
  });
  env.state.handlers.set("revision", async () => ({ revision }));
  try {
    const input = { query: "索引缓存 revision 测试", limit: 10 };
    const first = await env.call(input);
    assert.equal(first.degraded, false);
    assert.equal(env.generateCalls.length, 2);
    assert.equal(
      env.state.calls.filter((call) => call.method === "revision").length,
      2,
      "首次查询开始与结束各读一次 revision",
    );

    const cached = await env.call(input);
    assert.deepEqual(cached, first);
    assert.equal(env.generateCalls.length, 2, "同 revision 命中结果缓存");
    assert.equal(
      env.state.calls.filter((call) => call.method === "revision").length,
      3,
    );

    revision = "r2";
    const fresh = await env.call(input);
    assert.equal(fresh.degraded, false);
    assert.equal(env.generateCalls.length, 4, "revision 变化后必须重新查询");
  } finally {
    await env.cleanup();
  }
});
