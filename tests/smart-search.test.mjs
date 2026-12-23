import assert from "node:assert/strict";
import test from "node:test";

import {
  SMART_CANDIDATE_CHARS,
  SMART_CANDIDATE_LIMIT,
  SMART_COARSE_PROMPT_BUDGET,
  SMART_DETAIL_CANDIDATE_CHARS,
  SMART_DETAIL_CANDIDATE_LIMIT,
  SMART_COARSE_TIMEOUT_MS,
  SMART_FINE_PROMPT_BUDGET,
  SMART_FINE_TIMEOUT_MS,
  SMART_LOCAL_MAX_TERMS,
  SMART_RERANK_PROMPT_BUDGET,
  SMART_RERANK_TIMEOUT_MS,
  SMART_TOTAL_PROMPT_BUDGET,
  SmartSearchError,
  buildCoarsePrompt,
  buildLocalPlan,
  buildRerankPrompt,
  executeSmartSearch,
  extractLocalQueryTerms,
  normalizeSmartSearchInput,
  parseCoarseResponse,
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

test("关键词清洗与本地拆词：代码/数字保留、停用词过滤、主备 lane 权重", () => {
  assert.deepEqual(
    sanitizeTerms([" 连接池 ", "连接池", "索引重建", "", null, 123, "超时"], 3),
    ["连接池", "索引重建", "123"],
  );
  assert.deepEqual(sanitizeTerms("not-array"), []);
  assert.deepEqual(sanitizeTerms(["x".repeat(100)], 8), [`${"x".repeat(63)}…`]);

  const terms = extractLocalQueryTerms("Linux 上给 iPhone 装 Gesture，v1.2.3 与 Ctrl+F 怎么解决？");
  assert.ok(terms.includes("Linux"));
  assert.ok(terms.includes("iPhone"));
  assert.ok(terms.includes("Gesture"));
  assert.ok(terms.includes("v1.2.3"));
  assert.ok(terms.includes("Ctrl+F"));
  assert.equal(terms.includes("怎么"), false);
  assert.equal(terms.includes("Ctrl"), false);
  assert.equal(terms.includes("F"), false);

  const longTerms = extractLocalQueryTerms(
    "一 二 三 四 五 六 七 八 九 十 十一 十二 十三 十四 十五 十六 十七 十八 十九 二十",
  );
  assert.ok(longTerms.length <= SMART_LOCAL_MAX_TERMS);
  const plan = buildLocalPlan(
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau",
  );
  assert.equal(plan.terms.length, SMART_LOCAL_MAX_TERMS);
  assert.equal(plan.lanes.length, 2);
  assert.equal(plan.lanes[0].weight, 1);
  assert.equal(plan.lanes[0].terms.length, 8);
  assert.equal(plan.lanes[1].weight, 0.75);
  assert.equal(plan.lanes[1].terms.length, 8);
  assert.deepEqual(extractLocalQueryTerms(""), []);
  assert.deepEqual(extractLocalQueryTerms("   "), []);
  assert.deepEqual(extractLocalQueryTerms("慢"), ["慢"]);
  assert.deepEqual(buildLocalPlan("").lanes, []);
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

test("粗筛与精筛提示词严格限制上下文预算", () => {
  assert.equal(SMART_RERANK_TIMEOUT_MS, 25_000);
  assert.equal(SMART_FINE_TIMEOUT_MS, 25_000);
  assert.equal(SMART_COARSE_TIMEOUT_MS, 35_000);
  assert.equal(SMART_FINE_PROMPT_BUDGET, 18_000);
  assert.equal(SMART_COARSE_PROMPT_BUDGET, 22_000);
  assert.equal(SMART_TOTAL_PROMPT_BUDGET, 45_000);

  const candidates = Array.from({ length: SMART_CANDIDATE_LIMIT }, (_, index) =>
    candidate(index + 1, { snippet: `第${index + 1}条 ${"很长的候选正文".repeat(120)} 连接池` }),
  );
  const built = buildRerankPrompt("连接池怎么解决", candidates, { maxResults: 20 });
  assert.ok(built.included.length > 0 && built.included.length <= SMART_DETAIL_CANDIDATE_LIMIT);
  assert.ok(built.prompt.length <= SMART_RERANK_PROMPT_BUDGET);
  assert.match(built.prompt, /最多 20 条/);
  assert.match(built.prompt, /用户原始查询：连接池怎么解决/);
  for (const item of built.included) {
    assert.ok(item.snippet.length <= SMART_DETAIL_CANDIDATE_CHARS);
  }
  // 包含的候选必须保持原顺序连续，确保精筛 id 映射回本地候选不错位。
  assert.deepEqual(
    built.included.map((item) => item.segmentId),
    candidates.slice(0, built.included.length).map((item) => item.segmentId),
  );

  // 宽召回粗筛：64 条 × ≤200 字，预算 ≤22,000；精读精筛：16 条 × ≤900 字，预算 ≤18,000。
  const coarse = buildCoarsePrompt("连接池怎么解决", candidates);
  assert.equal(coarse.included.length, 64);
  assert.ok(coarse.prompt.length <= SMART_COARSE_PROMPT_BUDGET);
  assert.ok(coarse.included.every((item) => item.snippet.length <= SMART_CANDIDATE_CHARS));
  assert.ok(SMART_CANDIDATE_CHARS <= 200);
  assert.match(coarse.prompt, /"ids"/);
  assert.match(coarse.prompt, /"missing"/);
  assert.doesNotMatch(coarse.prompt, /reason/);
  // 粗筛候选前缀不再带 12 位会话 id 与 segmentId，整体 prompt 明显低于旧版。
  assert.doesNotMatch(coarse.prompt, /ses_/);
  assert.ok(coarse.prompt.length < 17_500);
  const detailCandidates = Array.from({ length: 16 }, (_, index) =>
    candidate(index + 1, { snippet: `长正文${"内容".repeat(3000)} 连接池` }),
  );
  const fine = buildRerankPrompt("连接池怎么解决", detailCandidates, { maxResults: 20 });
  assert.equal(fine.included.length, 16);
  assert.ok(fine.prompt.length <= SMART_FINE_PROMPT_BUDGET);
  assert.ok(fine.included.every((item) => item.snippet.length <= 900));
  assert.ok(coarse.prompt.length + fine.prompt.length <= SMART_TOTAL_PROMPT_BUDGET);

  assert.deepEqual(
    parseCoarseResponse(
      '{"ids":[2,3,2,99,0],"missing":["SSH","18789","SSH"]}',
      4,
      16,
      4,
    ),
    {
      picks: [
        { index: 2, reason: "" },
        { index: 3, reason: "" },
      ],
      missing: ["SSH", "18789"],
    },
  );
  assert.deepEqual(
    parseCoarseResponse('{"results":[{"id":1,"reason":"旧格式兼容"}],"missing":[]}', 3),
    { picks: [{ index: 1, reason: "" }], missing: [] },
  );
  assert.deepEqual(parseCoarseResponse('{"ids":[],"missing":[]}', 3), {
    picks: [],
    missing: [],
  });
  assert.throws(() => parseCoarseResponse('{"missing":["SSH"]}', 3), /缺少 ids/);
  assert.throws(() => parseCoarseResponse('{"ids":[99]}', 3), /没有有效候选编号/);
});

test("两次调用编排（候选少跳过粗筛）：一次精筛、结果映射与结果缓存", async () => {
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
    resultCache,
  };
  const controller = new AbortController();
  const params = normalizeSmartSearchInput({
    query: "上次索引重建很慢的问题怎么解决的",
    limit: 10,
    includeReasoning: true,
  });
  const output = await executeSmartSearch(params, deps, controller.signal);
  const expectedTerms = extractLocalQueryTerms(params.query);
  assert.equal(calls.length, 1);
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fetchCalls[0].plan.terms, expectedTerms);
  assert.ok(fetchCalls[0].plan.terms.length > 0);
  assert.equal(fetchCalls[0].params.includeReasoning, true);
  assert.equal(fetchCalls[0].signal, controller.signal);
  assert.match(calls[0].prompt, /精筛器/);
  assert.equal(output.mode, "smart");
  assert.equal(output.query, params.query);
  assert.deepEqual(output.terms, expectedTerms);
  assert.deepEqual(output.rewritten, []);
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
  assert.equal(calls.length, 1);
  assert.deepEqual(cached, output);

  // 换参数（includeReasoning）绕过结果缓存，重新走本地召回 + 精筛。
  const second = await executeSmartSearch(
    normalizeSmartSearchInput({ query: params.query, limit: 10, includeReasoning: false }),
    deps,
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(second.terms, expectedTerms);
});

test("两次模型调用编排：64 宽召回 → 粗筛 16 + 补搜词 → 扩段精读 → 精筛", async () => {
  const prompts = [];
  const followupCalls = [];
  const expandCalls = [];
  const broad = Array.from({ length: 20 }, (_, index) =>
    candidate(index + 1, {
      snippet: `宽召回短片段 ${index + 1}：${"连接池与索引重建".repeat(20)}`,
    }),
  );
  const deps = {
    async resolveModel() {
      return { providerID: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek" };
    },
    async generateText(_model, prompt) {
      prompts.push(prompt);
      if (prompt.includes("粗筛器")) {
        return JSON.stringify({
          ids: [2],
          missing: ["补搜词"],
        });
      }
      return JSON.stringify({ results: [{ id: 2, reason: "精读后命中" }] });
    },
    async fetchCandidates(_plan, _params, _signal) {
      return { matched: 20, candidates: broad };
    },
    async fetchFollowup(_plan, missingTerms, _params, _signal) {
      followupCalls.push(missingTerms);
      return {
        matched: 1,
        candidates: [candidate(30, { snippet: "补搜短片段 30" })],
      };
    },
    async expandCandidates(finalists, _plan, _params, _signal) {
      expandCalls.push(finalists.map((item) => item.segmentId));
      return {
        candidates: finalists.map((item) =>
          candidate(item.segmentId, {
            snippet: `扩展长文 ${item.segmentId}：${"完整上下文".repeat(120)}`,
          }),
        ),
      };
    },
    resultCache: cache(),
  };
  const output = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "索引重建怎么解决", limit: 10 }),
    deps,
  );
  assert.equal(prompts.length, 2);
  assert.deepEqual(followupCalls, [["补搜词"]]);
  assert.deepEqual(expandCalls, [[2, 30]]);
  assert.ok(prompts[0].length <= SMART_COARSE_PROMPT_BUDGET);
  assert.ok(prompts[1].length <= SMART_FINE_PROMPT_BUDGET);
  assert.ok(prompts[0].length + prompts[1].length <= SMART_TOTAL_PROMPT_BUDGET);
  assert.match(prompts[0], /"ids"/);
  assert.match(prompts[0], /"missing"/);
  assert.match(prompts[1], /扩展长文 30/);
  assert.deepEqual(
    output.items.map((item) => item.segmentId),
    [30],
  );
  assert.equal(output.items[0].reason, "精读后命中");
  assert.equal(output.degraded, false);
  assert.deepEqual(output.rewritten, []);
});

test("粗筛失败显式降级为本地宽召回候选，不继续精筛", async () => {
  const prompts = [];
  const deps = {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText(_model, prompt) {
      prompts.push(prompt);
      return "not json";
    },
    async fetchCandidates() {
      return {
        matched: 20,
        candidates: Array.from({ length: 20 }, (_, index) => candidate(index + 1)),
      };
    },
    resultCache: cache(),
  };
  const output = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "索引重建怎么解决", limit: 5 }),
    deps,
  );
  assert.equal(prompts.length, 1);
  assert.equal(output.degraded, true);
  assert.match(output.reason, /^AI 粗筛失败，以下为本地候选：/);
  assert.equal(output.items.length, 5);
});

test("本地粗召回为空：不调用模型并明确返回空结果原因", async () => {
  let modelCalls = 0;
  const output = await executeSmartSearch(normalizeSmartSearchInput({ query: "没有命中的词" }), {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText() {
      modelCalls += 1;
      return '{"results":[]}';
    },
    async fetchCandidates() {
      return { matched: 0, candidates: [] };
    },
    resultCache: cache(),
  });
  assert.equal(modelCalls, 0);
  assert.equal(output.items.length, 0);
  assert.equal(output.degraded, false);
  assert.match(output.reason, /本地索引没有命中/);
});

test("失败路径：模型缺失/索引错误/取消显式报错，精筛失败显式降级", async () => {
  const baseParams = normalizeSmartSearchInput({ query: "索引重建" });
  const makeDeps = (overrides = {}) => ({
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText() {
      return '{"results":[{"id":1,"reason":"命中"}]}';
    },
    async fetchCandidates() {
      return { matched: 1, candidates: [candidate(1), candidate(2)] };
    },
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

  let generated = false;
  await assert.rejects(
    () =>
      executeSmartSearch(
        baseParams,
        makeDeps({
          async generateText() {
            generated = true;
            return '{"results":[]}';
          },
          async fetchCandidates() {
            throw new Error("索引表损坏");
          },
        }),
      ),
    (error) =>
      error instanceof SmartSearchError &&
      error.code === "index_error" &&
      /索引表损坏/.test(error.message),
  );
  assert.equal(generated, false);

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
      return "{broken";
    },
  });
  const degraded = await executeSmartSearch(baseParams, degradedDeps);
  assert.equal(degraded.degraded, true);
  assert.match(degraded.reason, /^AI 精筛失败，以下为本地候选：/);
  assert.deepEqual(
    degraded.items.map((item) => item.segmentId),
    [1, 2],
  );
  assert.equal(modelCalls, 1);

  // 第二次重试：重新走本地召回与精筛并成功。
  const retried = await executeSmartSearch(
    baseParams,
    makeDeps({
      async generateText() {
        modelCalls += 1;
        return '{"results":[{"id":2,"reason":"重试命中"}]}';
      },
    }),
  );
  assert.equal(modelCalls, 2);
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
      async generateText() {
        return '{"results":[]}';
      },
    }),
  );
  assert.equal(emptyPick.degraded, false);
  assert.equal(emptyPick.items.length, 0);
  assert.match(emptyPick.reason, /AI 判断候选片段均不相关/);
});

test("提示词预算与候选条数在函数内部封死上限（外部传大值也不越界）", () => {
  const many = Array.from({ length: 80 }, (_, index) =>
    candidate(index + 1, { title: "长标题".repeat(20), snippet: `候选 ${index} ${"正文".repeat(500)}` }),
  );
  const coarse = buildCoarsePrompt("连接池", many, { budgetChars: 999_999, maxCandidates: 999 });
  assert.equal(coarse.included.length <= SMART_CANDIDATE_LIMIT, true);
  assert.equal(coarse.prompt.length <= SMART_COARSE_PROMPT_BUDGET, true);

  const fine = buildRerankPrompt("连接池", many, { budgetChars: 999_999, maxCandidates: 999 });
  assert.equal(fine.included.length <= SMART_DETAIL_CANDIDATE_LIMIT, true);
  assert.equal(fine.prompt.length <= SMART_FINE_PROMPT_BUDGET, true);
  for (const item of fine.included) {
    assert.equal(item.snippet.length <= SMART_DETAIL_CANDIDATE_CHARS, true);
  }
});

test("offset 超出最多返回条数时显式说明且不再调用模型", async () => {
  const resultCache = cache();
  let generateCalls = 0;
  const output = await executeSmartSearch(
    { query: "连接池", limit: 10, offset: 20, includeReasoning: false, includeTools: true },
    {
      resolveModel: async () => ({ providerID: "p", id: "m", name: "P/M" }),
      generateText: async () => {
        generateCalls += 1;
        return '{"results":[]}';
      },
      fetchCandidates: async () => ({ matched: 1, candidates: [candidate(1)] }),
      resultCache,
    },
  );
  assert.equal(generateCalls, 0);
  assert.deepEqual(output.items, []);
  assert.match(output.reason, /offset/);
});
