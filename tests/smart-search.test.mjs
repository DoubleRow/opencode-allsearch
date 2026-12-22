import assert from "node:assert/strict";
import test from "node:test";

import {
  SMART_CANDIDATE_LIMIT,
  SMART_PLAN_TIMEOUT_MS,
  SMART_RERANK_PROMPT_BUDGET,
  SMART_RERANK_TIMEOUT_MS,
  SmartSearchError,
  buildPlanPrompt,
  buildRerankPrompt,
  executeSmartSearch,
  normalizeSmartSearchInput,
  parsePlanResponse,
  parseRerankResponse,
  sanitizeTerms,
} from "../plugin/smart.ts";
import { SearchRpc } from "../plugin/rpc.ts";

function cache() {
  const map = new Map();
  return {
    map,
    get(key) {
      return map.get(key);
    },
    set(key, value) {
      map.set(key, value);
    },
  };
}

function candidate(id, overrides = {}) {
  return {
    segmentId: id,
    sessionId: `ses_${id}`,
    messageId: `msg_${id}`,
    kind: "assistant",
    ts: 1_700_000_000_000 + id,
    title: `会话 ${id}`,
    directory: "/workspace/project",
    snippet: `候选片段 ${id}：连接池与索引重建`,
    matchStart: 0,
    matchEnd: 3,
    score: 1,
    ...overrides,
  };
}

test("smartSearch RPC 契约：独立方法、严格 schema、模型字段限制", () => {
  const smart = SearchRpc.methods.smartSearch;
  assert.ok(smart);
  assert.equal(smart.input.additionalProperties, false);
  assert.deepEqual(smart.input.required, ["query"]);
  assert.equal(smart.input.properties.model.additionalProperties, false);
  assert.deepEqual(smart.input.properties.model.required, ["providerID", "id"]);
  assert.equal(smart.output.additionalProperties, false);
  assert.deepEqual(smart.output.required, [
    "mode",
    "query",
    "terms",
    "rewritten",
    "candidates",
    "modelUsed",
    "degraded",
    "reason",
    "items",
  ]);
  assert.ok(smart.errors.model_unavailable);
  assert.ok(smart.errors.llm_failed);
  assert.ok(smart.errors.not_ready);
  assert.ok(smart.errors.index_error);
  // 精确 search 契约保持不变。
  assert.equal(SearchRpc.methods.search.input.additionalProperties, false);
  assert.equal(SearchRpc.methods.search.output.properties.modelUsed, undefined);
});

test("归一化 smartSearch 入参：夹取数值、验证可选模型", () => {
  const defaults = normalizeSmartSearchInput({ query: "  上次怎么解决的  " });
  assert.equal(defaults.query, "上次怎么解决的");
  assert.equal(defaults.limit, 20);
  assert.equal(defaults.offset, 0);
  assert.equal(defaults.includeReasoning, false);
  assert.equal(defaults.includeTools, true);
  assert.equal(defaults.model, undefined);

  const clamped = normalizeSmartSearchInput({
    query: "q",
    limit: 999,
    offset: -5,
    includeReasoning: true,
    includeTools: false,
    snippetLimit: 500,
    model: { providerID: " opencode-go ", id: " deepseek-v4.1-flash ", variant: " high " },
  });
  assert.equal(clamped.limit, 50);
  assert.equal(clamped.offset, 0);
  assert.equal(clamped.includeReasoning, true);
  assert.equal(clamped.includeTools, false);
  assert.equal(clamped.snippetLimit, 100);
  assert.deepEqual(clamped.model, {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variant: "high",
  });

  const invalidModel = normalizeSmartSearchInput({
    query: "q",
    model: { providerID: "", id: "x" },
  });
  assert.equal(invalidModel.model, undefined);
});

test("关键词清洗与查询理解 JSON 容错解析", () => {
  assert.deepEqual(
    sanitizeTerms([" 连接池 ", "连接池", "索引重建", "", null, 123, "超时"], 3),
    ["连接池", "索引重建", "123"],
  );
  assert.deepEqual(sanitizeTerms("not-array"), []);
  assert.deepEqual(sanitizeTerms(["x".repeat(100)], 8), [`${"x".repeat(63)}…`]);

  const fenced = parsePlanResponse(
    '```json\n{"terms":["索引重建","慢","超时","连接池","索引重建"],"rewritten":["索引重建很慢怎么办"],"since":"2026-12-01","until":"2026-12-22"}\n```',
  );
  assert.deepEqual(fenced.terms, ["索引重建", "慢", "超时", "连接池"]);
  assert.deepEqual(fenced.rewritten, ["索引重建很慢怎么办"]);
  assert.equal(fenced.since, new Date(2026, 11, 1, 0, 0, 0, 0).getTime());
  assert.equal(fenced.until, new Date(2026, 11, 22, 23, 59, 59, 999).getTime());

  const prose = parsePlanResponse(
    '好的，计划如下：{"terms":["搜索"],"rewritten":[]} 以上。',
  );
  assert.deepEqual(prose.terms, ["搜索"]);
  assert.equal(prose.since, undefined);

  const swapped = parsePlanResponse(
    '{"terms":["搜索"],"since":"2026-12-22","until":"2026-12-01"}',
  );
  assert.ok(swapped.since < swapped.until);

  const arrayOnly = parsePlanResponse('["连接池","超时"]');
  assert.deepEqual(arrayOnly.terms, ["连接池", "超时"]);

  assert.throws(() => parsePlanResponse("not json"), /不是合法 JSON/);
  assert.throws(() => parsePlanResponse('{"terms":[]}'), /未给出有效关键词/);
});

test("精筛 JSON 解析：序号校验、去重、空结果与非法结果", () => {
  assert.deepEqual(
    parseRerankResponse(
      '{"results":[{"id":2,"reason":"命中问题解决"},{"id":"1","reason":"背景"},{"id":2,"reason":"重复"},{"id":99},{"id":0}]}',
      3,
      20,
    ),
    [
      { index: 2, reason: "命中问题解决" },
      { index: 1, reason: "背景" },
    ],
  );
  assert.deepEqual(parseRerankResponse("[3,1]", 3, 20), [
    { index: 3, reason: "" },
    { index: 1, reason: "" },
  ]);
  assert.deepEqual(parseRerankResponse('{"results":[]}', 3, 20), []);
  assert.throws(
    () => parseRerankResponse('{"results":[{"id":99}]}', 3, 20),
    /没有有效候选编号/,
  );
  assert.throws(() => parseRerankResponse('{"foo":1}', 3, 20), /缺少 results/);
  assert.throws(() => parseRerankResponse("oops", 3, 20), /不是合法 JSON/);
  const capped = parseRerankResponse(
    JSON.stringify({ results: Array.from({ length: 30 }, (_, i) => ({ id: i + 1 })) }),
    30,
    20,
  );
  assert.equal(capped.length, 20);
});

test("查询理解与精筛提示词带日期并严格限制上下文预算", () => {
  const now = new Date(2026, 11, 22, 10, 30, 0);
  const planPrompt = buildPlanPrompt("上次那个索引重建很慢的问题后来怎么解决的", now);
  assert.match(planPrompt, /2026-12-22/);
  assert.match(planPrompt, /严格 JSON/);
  assert.match(planPrompt, /短关键词/);
  assert.match(planPrompt, /不要把数字改写成中文数字/);
  assert.match(planPrompt, /上次那个索引重建很慢的问题后来怎么解决的/);
  assert.ok(planPrompt.length < 1200);
  assert.equal(SMART_PLAN_TIMEOUT_MS, 15_000);
  assert.equal(SMART_RERANK_TIMEOUT_MS, 25_000);

  const candidates = Array.from({ length: SMART_CANDIDATE_LIMIT }, (_, index) =>
    candidate(index + 1, { snippet: `第${index + 1}条 ${"很长的候选正文".repeat(120)} 连接池` }),
  );
  const built = buildRerankPrompt("连接池怎么解决", candidates, { maxResults: 20 });
  assert.ok(built.included.length > 0 && built.included.length <= SMART_CANDIDATE_LIMIT);
  assert.ok(built.prompt.length <= SMART_RERANK_PROMPT_BUDGET);
  assert.match(built.prompt, /最多 20 条/);
  assert.match(built.prompt, /用户原始查询：连接池怎么解决/);
  for (const item of built.included) {
    assert.ok(item.snippet.length <= 281);
  }
  // 包含的候选必须保持原顺序连续，确保精筛 id 映射回本地候选不错位。
  assert.deepEqual(
    built.included.map((item) => item.segmentId),
    candidates.slice(0, built.included.length).map((item) => item.segmentId),
  );
});

test("两段式编排：最多 2 次模型调用、结果映射与缓存", async () => {
  const planCache = cache();
  const resultCache = cache();
  const calls = [];
  const fetchCalls = [];
  const deps = {
    async resolveModel(requested) {
      return requested
        ? { providerID: requested.providerID, id: requested.id, name: "fixed" }
        : { providerID: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek" };
    },
    async generateText(model, prompt) {
      calls.push({ model, prompt });
      if (calls.length === 1) {
        return JSON.stringify({ terms: ["索引重建", "慢"], rewritten: ["索引重建很慢"] });
      }
      return JSON.stringify({
        results: [
          { id: 2, reason: "直接解释解决过程" },
          { id: 1, reason: "背景" },
        ],
      });
    },
    async fetchCandidates(plan, params, signal) {
      fetchCalls.push({ plan, params, signal });
      return {
        matched: 5,
        candidates: [
          candidate(11),
          candidate(12, { sessionId: "ses_other", kind: "user" }),
          candidate(13),
        ],
      };
    },
    planCache,
    resultCache,
  };
  const controller = new AbortController();
  const params = normalizeSmartSearchInput({
    query: "上次索引重建很慢的问题怎么解决的",
    limit: 10,
    includeReasoning: true,
  });
  const output = await executeSmartSearch(params, deps, controller.signal);
  assert.equal(calls.length, 2);
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fetchCalls[0].plan.terms, ["索引重建", "慢"]);
  assert.equal(fetchCalls[0].params.includeReasoning, true);
  assert.equal(fetchCalls[0].signal, controller.signal);
  assert.equal(output.mode, "smart");
  assert.equal(output.query, params.query);
  assert.deepEqual(output.terms, ["索引重建", "慢"]);
  assert.deepEqual(output.rewritten, ["索引重建很慢"]);
  assert.equal(output.candidates, 5);
  assert.equal(output.degraded, false);
  assert.equal(output.reason, "");
  assert.deepEqual(output.modelUsed, {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek",
  });
  assert.deepEqual(
    output.items.map((item) => item.segmentId),
    [12, 11],
  );
  assert.equal(output.items[0].reason, "直接解释解决过程");
  assert.equal(output.items[0].segmentId, 12);
  // 候选源码片段保留、match 字段保持整数。
  assert.equal(output.items[0].snippet, "候选片段 12：连接池与索引重建");
  assert.ok(Number.isInteger(output.items[0].matchStart));

  // 第二次同查询/同参数命中结果缓存：0 次额外模型调用。
  const cached = await executeSmartSearch(params, deps);
  assert.equal(calls.length, 2);
  assert.deepEqual(cached, output);

  // 换参数（includeReasoning）绕过结果缓存但复用查询理解缓存：只多 1 次精筛。
  const second = await executeSmartSearch(
    normalizeSmartSearchInput({ query: params.query, limit: 10, includeReasoning: false }),
    deps,
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(second.terms, ["索引重建", "慢"]);
});

test("本地粗召回为空：只调用一次模型并明确返回空结果原因", async () => {
  let modelCalls = 0;
  const output = await executeSmartSearch(normalizeSmartSearchInput({ query: "没有命中的词" }), {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText() {
      modelCalls += 1;
      return '{"terms":["没有命中的词"]}';
    },
    async fetchCandidates() {
      return { matched: 0, candidates: [] };
    },
    planCache: cache(),
    resultCache: cache(),
  });
  assert.equal(modelCalls, 1);
  assert.equal(output.items.length, 0);
  assert.equal(output.degraded, false);
  assert.match(output.reason, /本地索引没有命中/);
});

test("失败路径：模型缺失/查询理解失败/取消显式报错，精筛失败显式降级", async () => {
  const baseParams = normalizeSmartSearchInput({ query: "索引重建" });
  const makeDeps = (overrides = {}) => ({
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText() {
      return '{"terms":["索引重建"]}';
    },
    async fetchCandidates() {
      return { matched: 1, candidates: [candidate(1), candidate(2)] };
    },
    planCache: cache(),
    resultCache: cache(),
    ...overrides,
  });

  await assert.rejects(
    () =>
      executeSmartSearch(
        baseParams,
        makeDeps({
          async resolveModel() {
            throw new Error("没有默认模型");
          },
        }),
      ),
    (error) =>
      error instanceof SmartSearchError &&
      error.code === "model_unavailable" &&
      /没有默认模型/.test(error.message),
  );

  let fetched = false;
  await assert.rejects(
    () =>
      executeSmartSearch(
        baseParams,
        makeDeps({
          async generateText() {
            return "not json";
          },
          async fetchCandidates() {
            fetched = true;
            return { candidates: [] };
          },
        }),
      ),
    (error) =>
      error instanceof SmartSearchError &&
      error.code === "llm_failed" &&
      /查询理解失败/.test(error.message),
  );
  assert.equal(fetched, false);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => executeSmartSearch(baseParams, makeDeps(), aborted.signal),
    (error) => error instanceof SmartSearchError && error.code === "aborted",
  );

  // 精筛非法 JSON → 降级为本地候选，不缓存，下一次可重试。
  let modelCalls = 0;
  const degradedDeps = makeDeps({
    async generateText() {
      modelCalls += 1;
      return modelCalls === 1 ? '{"terms":["索引重建"]}' : "{broken";
    },
  });
  const degraded = await executeSmartSearch(baseParams, degradedDeps);
  assert.equal(degraded.degraded, true);
  assert.match(degraded.reason, /^AI 精筛失败，以下为本地候选：/);
  assert.deepEqual(
    degraded.items.map((item) => item.segmentId),
    [1, 2],
  );
  assert.equal(modelCalls, 2);

  // 第二次重试：plan 缓存命中，只重新调用精筛；让它成功。
  const retryDeps = {
    ...degradedDeps,
    async generateText() {
      modelCalls += 1;
      return '{"results":[{"id":2,"reason":"重试命中"}]}';
    },
  };
  const retried = await executeSmartSearch(baseParams, retryDeps);
  assert.equal(modelCalls, 3);
  assert.equal(retried.degraded, false);
  assert.deepEqual(
    retried.items.map((item) => item.segmentId),
    [2],
  );
  assert.equal(retried.items[0].reason, "重试命中");

  // 模型合法返回空 results：显式原因、不降级也不伪装成普通空。
  const emptyPick = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "另一个查询" }),
    makeDeps({
      async generateText(_model, prompt) {
        return prompt.includes("精筛") ? '{"results":[]}' : '{"terms":["另一个"]}';
      },
    }),
  );
  assert.equal(emptyPick.degraded, false);
  assert.equal(emptyPick.items.length, 0);
  assert.match(emptyPick.reason, /AI 判断候选片段均不相关/);
});

test("buildRerankPrompt 内部封死 prompt 8000 字符与 24 条候选上限", async () => {
  const { buildRerankPrompt, SMART_RERANK_PROMPT_BUDGET } = await import("../plugin/smart.ts");
  const candidates = Array.from({ length: 30 }, (_, index) => ({
    segmentId: index + 1,
    sessionId: `ses_${index}`,
    messageId: `msg_${index}`,
    kind: "assistant",
    ts: 1000 + index,
    title: "标题".repeat(20),
    directory: "/tmp",
    snippet: "候选正文".repeat(200),
    matchStart: 0,
    matchEnd: 4,
    score: 1,
  }));
  const result = buildRerankPrompt("查询", candidates, { budgetChars: 20_000 });
  assert.ok(result.prompt.length <= SMART_RERANK_PROMPT_BUDGET);
  assert.ok(result.included.length <= 24);
});
