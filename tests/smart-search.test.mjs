import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  SMART_CANDIDATE_CHARS,
  SMART_CANDIDATE_LIMIT,
  SMART_DETAIL_CANDIDATE_CHARS,
  SMART_DETAIL_CANDIDATE_LIMIT,
  SMART_DETAIL_SESSION_CAP,
  SMART_FINE_PROMPT_BUDGET,
  SMART_FINE_TIMEOUT_MS,
  SMART_GROUP_CANDIDATE_CAP,
  SMART_GUESS_COMMON_RATIO,
  SMART_LOCAL_MAX_TERMS,
  SMART_PLANNER_PROMPT_BUDGET,
  SMART_PLANNER_TIMEOUT_MS,
  SMART_RERANK_PROMPT_BUDGET,
  SMART_RERANK_TIMEOUT_MS,
  SMART_SESSION_CANDIDATE_CAP,
  SMART_TOTAL_PROMPT_BUDGET,
  SmartSearchError,
  buildLocalPlan,
  buildPlannedSearchPlan,
  buildPlannerPrompt,
  buildRerankPrompt,
  executeSmartSearch,
  extractLocalQueryTerms,
  localDateString,
  normalizeHitGroups,
  normalizeHitTerms,
  normalizeSmartSearchInput,
  parsePlannerResponse,
  parseRerankResponse,
  sanitizeTerms,
  selectSmartFinalists,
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

const PLANNER_JSON = JSON.stringify({
  intent: "查找索引重建慢的解决方式",
  must_guess: ["索引重建", "连接池"],
  synonym_guess: ["增量同步", "后台任务"],
  alt_queries: ["索引重建 慢 解决", "连接池 超时"],
  hypothetical: "把同步改成后台任务并检查连接池超时。",
});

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
    "hitTerms",
    "hitGroups",
    "candidates",
    "modelUsed",
    "degraded",
    "reason",
    "items",
  ]);
  assert.equal(smart.output.properties.hitGroups.items.additionalProperties, false);
  assert.deepEqual(smart.output.properties.hitGroups.items.required, ["name", "terms"]);
  assert.ok(smart.errors.model_unavailable);
  assert.ok(smart.errors.llm_failed);
  assert.ok(smart.errors.not_ready);
  assert.ok(smart.errors.index_error);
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

test("本地拆词与基础计划：主备 lane、停用词过滤与 base 锚点组", () => {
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
  assert.deepEqual(plan.groups, [
    { name: "base", terms: plan.terms, lanes: plan.lanes, weight: 2, base: true },
  ]);
  assert.deepEqual(extractLocalQueryTerms(""), []);
  assert.deepEqual(extractLocalQueryTerms("   "), []);
  assert.deepEqual(extractLocalQueryTerms("慢"), ["慢"]);
  assert.deepEqual(buildLocalPlan("").lanes, []);
  assert.deepEqual(buildLocalPlan("").groups, []);
});

test("猜词提示词与 JSON 解析：别名兼容、数量上限、词性校验", () => {
  const prompt = buildPlannerPrompt("索引重建很慢怎么解决", "2026-12-23");
  assert.ok(prompt.length <= SMART_PLANNER_PROMPT_BUDGET);
  assert.match(prompt, /查询猜词助手/);
  assert.match(prompt, /当前日期：2026-12-23/);
  assert.match(prompt, /用户查询：索引重建很慢怎么解决/);
  assert.match(prompt, /must_guess/);
  assert.match(prompt, /synonym_guess/);
  assert.match(prompt, /alt_queries/);

  const parsed = parsePlannerResponse(PLANNER_JSON);
  assert.equal(parsed.intent, "查找索引重建慢的解决方式");
  assert.deepEqual(parsed.mustGuess, ["索引重建", "连接池"]);
  assert.deepEqual(parsed.synonymGuess, ["增量同步", "后台任务"]);
  assert.deepEqual(parsed.altQueries, ["索引重建 慢 解决", "连接池 超时"]);
  assert.match(parsed.hypothetical, /后台任务/);

  const aliases = parsePlannerResponse(
    '```json\n{"intent":"x","must":["a","a"],"synonyms":["b"],"rewrites":["c"],"hypothetical":"d"}\n```',
  );
  assert.deepEqual(aliases.mustGuess, ["a"]);
  assert.deepEqual(aliases.synonymGuess, ["b"]);
  assert.deepEqual(aliases.altQueries, ["c"]);

  const capped = parsePlannerResponse(
    JSON.stringify({
      intent: "x",
      must_guess: Array.from({ length: 12 }, (_, i) => `m${i}`),
      synonym_guess: Array.from({ length: 12 }, (_, i) => `s${i}`),
      alt_queries: Array.from({ length: 8 }, (_, i) => `a${i}`),
    }),
  );
  assert.equal(capped.mustGuess.length, 8);
  assert.equal(capped.synonymGuess.length, 8);
  assert.equal(capped.altQueries.length, 4);

  assert.throws(() => parsePlannerResponse("not json"), /不是合法 JSON/);
  assert.throws(() => parsePlannerResponse('{"foo":1}'), /没有有效字段/);
  assert.throws(() => parsePlannerResponse("[]"), /不是 JSON 对象/);
});

test("计划合并：base 权重 2.0、猜词组降权且改写拆分关键词", () => {
  const local = buildLocalPlan("索引重建很慢怎么解决");
  const parsed = parsePlannerResponse(PLANNER_JSON);
  const plan = buildPlannedSearchPlan(local, parsed);
  assert.deepEqual(plan.terms, local.terms);
  assert.equal(plan.groups[0].name, "base");
  assert.equal(plan.groups[0].weight, 2);
  assert.equal(plan.groups[0].base, true);
  const names = plan.groups.map((group) => group.name);
  assert.ok(names.includes("must_guess"));
  assert.ok(names.includes("synonym_guess"));
  assert.ok(names.includes("alt_queries#1"));
  assert.ok(names.includes("alt_queries#2"));
  assert.ok(names.includes("hypothetical"));
  const alt1 = plan.groups.find((group) => group.name === "alt_queries#1");
  assert.ok(alt1.terms.length > 0);
  assert.ok(alt1.terms.every((term) => !term.includes(" ")));
  assert.equal(plan.planner?.intent, parsed.intent);
  assert.equal(SMART_CANDIDATE_LIMIT, 96);
  assert.equal(SMART_GROUP_CANDIDATE_CAP, 24);
  assert.equal(SMART_SESSION_CANDIDATE_CAP, 4);
  assert.equal(SMART_GUESS_COMMON_RATIO, 0.02);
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
  // segmentId 不是 1-based 候选序号别名。
  assert.throws(
    () => parseRerankResponse('{"results":[{"segmentId":1,"reason":"x"}]}', 3, 20),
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

test("提示词预算与候选条数上限：96 候选、24 条×1200 字、36k/2k/45k", () => {
  assert.equal(SMART_PLANNER_TIMEOUT_MS, 20_000);
  assert.equal(SMART_FINE_TIMEOUT_MS, 45_000);
  assert.equal(SMART_RERANK_TIMEOUT_MS, 45_000);
  assert.equal(SMART_PLANNER_PROMPT_BUDGET, 2_000);
  assert.equal(SMART_FINE_PROMPT_BUDGET, 36_000);
  assert.equal(SMART_RERANK_PROMPT_BUDGET, 36_000);
  assert.equal(SMART_TOTAL_PROMPT_BUDGET, 45_000);
  assert.equal(SMART_DETAIL_CANDIDATE_LIMIT, 24);
  assert.equal(SMART_DETAIL_CANDIDATE_CHARS, 1200);
  assert.equal(SMART_CANDIDATE_CHARS, 200);

  const candidates = Array.from({ length: 120 }, (_, index) =>
    candidate(index + 1, { snippet: `第${index + 1}条 ${"很长的候选正文".repeat(520)} 连接池` }),
  );
  const planner = parsePlannerResponse(PLANNER_JSON);
  const built = buildRerankPrompt("连接池怎么解决", candidates, {
    maxResults: 20,
    planner,
  });
  assert.ok(built.included.length > 0 && built.included.length <= 24);
  assert.ok(built.prompt.length <= SMART_RERANK_PROMPT_BUDGET);
  assert.match(built.prompt, /最多 20 条/);
  assert.match(built.prompt, /用户原始查询：连接池怎么解决/);
  assert.match(built.prompt, /检索意图：查找索引重建慢的解决方式/);
  assert.match(built.prompt, /必须覆盖：索引重建、连接池/);
  assert.match(built.prompt, /改写方向：索引重建 慢 解决/);
  for (const item of built.included) {
    assert.ok(item.snippet.length <= SMART_DETAIL_CANDIDATE_CHARS);
  }
  // 候选必须保持连续前缀顺序，精筛返回编号才能映射回本地候选。
  assert.deepEqual(
    built.included.map((item) => item.segmentId),
    candidates.slice(0, built.included.length).map((item) => item.segmentId),
  );
  const fullPrefix = built.included.map((item) => item.segmentId);
  assert.ok(fullPrefix.length >= 20);

  const noPlanner = buildRerankPrompt("连接池", candidates);
  assert.ok(noPlanner.included.length <= 24);
  assert.ok(noPlanner.prompt.length <= SMART_FINE_PROMPT_BUDGET);

  const plannerPrompt = buildPlannerPrompt("连接池");
  const finePrompt = buildRerankPrompt("连接池", candidates, { planner });
  assert.ok(plannerPrompt.length <= SMART_PLANNER_PROMPT_BUDGET);
  assert.ok(plannerPrompt.length + finePrompt.prompt.length <= SMART_TOTAL_PROMPT_BUDGET);
});

test("两次模型调用编排：猜词 + 分组召回 + 扩段 24 条 + 精筛、改写展示与缓存", async () => {
  const resultCache = cache();
  const calls = [];
  const fetchCalls = [];
  const expandCalls = [];
  const stages = [];
  const broad = Array.from({ length: 30 }, (_, index) =>
    candidate(index + 1, {
      snippet: `宽召回短片段 ${index + 1}：${"连接池与索引重建".repeat(80)}`,
    }),
  );
  const deps = {
    async resolveModel(requested) {
      return requested
        ? { providerID: requested.providerID, id: requested.id, name: "fixed" }
        : { providerID: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek" };
    },
    async generateText(model, prompt, timeoutMs) {
      calls.push({ model, prompt, timeoutMs });
      if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
      return JSON.stringify({
        results: [
          { id: 2, reason: "直接解释解决过程" },
          { id: 1, reason: "背景" },
        ],
      });
    },
    async fetchCandidates(plan, params, signal) {
      fetchCalls.push({ plan, params, signal });
      return { matched: 30, candidates: broad };
    },
    async expandCandidates(finalists, plan, params, signal) {
      expandCalls.push({
        ids: finalists.map((item) => item.segmentId),
        plan,
        params,
        signal,
      });
      return {
        candidates: finalists.map((item) =>
          candidate(item.segmentId, {
            snippet: `扩展长文 ${item.segmentId}：${"完整上下文".repeat(200)}`,
          }),
        ),
      };
    },
    resultCache,
    onStage(stage) {
      stages.push(stage);
    },
  };
  const controller = new AbortController();
  const params = normalizeSmartSearchInput({
    query: "上次索引重建很慢的问题怎么解决的",
    limit: 10,
    includeReasoning: true,
  });
  const output = await executeSmartSearch(params, deps, controller.signal);
  const expectedTerms = extractLocalQueryTerms(params.query);
  assert.equal(calls.length, 2);
  assert.equal(fetchCalls.length, 1);
  assert.equal(expandCalls.length, 1);
  assert.match(calls[0].prompt, /查询猜词助手/);
  assert.equal(calls[0].timeoutMs, SMART_PLANNER_TIMEOUT_MS);
  assert.match(calls[1].prompt, /精筛器/);
  assert.equal(calls[1].timeoutMs, SMART_FINE_TIMEOUT_MS);
  assert.match(calls[1].prompt, /检索意图：查找索引重建慢的解决方式/);
  assert.equal(stages.length, 1);
  assert.equal(stages[0].broad, 30);
  assert.equal(stages[0].finalists, 24);
  assert.equal(stages[0].expanded, 24);
  assert.ok(stages[0].included > 0 && stages[0].included <= 24);
  assert.equal(stages[0].picks, 2);
  assert.ok(stages[0].plannerPromptChars <= SMART_PLANNER_PROMPT_BUDGET);
  assert.ok(stages[0].finePromptChars <= SMART_FINE_PROMPT_BUDGET);
  assert.equal(stages[0].degraded, false);
  assert.deepEqual(fetchCalls[0].plan.terms, expectedTerms);
  assert.equal(fetchCalls[0].plan.groups[0].name, "base");
  assert.equal(fetchCalls[0].plan.groups[0].weight, 2);
  assert.ok(fetchCalls[0].plan.groups.some((group) => group.name === "must_guess"));
  assert.equal(fetchCalls[0].params.includeReasoning, true);
  assert.equal(fetchCalls[0].signal, controller.signal);
  assert.equal(expandCalls[0].ids.length, 24);
  assert.deepEqual(
    expandCalls[0].ids,
    Array.from({ length: 24 }, (_, index) => index + 1),
  );
  assert.equal(output.mode, "smart");
  assert.equal(output.query, params.query);
  assert.deepEqual(output.terms, expectedTerms);
  assert.deepEqual(output.rewritten, ["索引重建 慢 解决", "连接池 超时"]);
  assert.equal(output.candidates, 30);
  assert.equal(output.degraded, false);
  assert.equal(output.reason, "");
  assert.deepEqual(output.modelUsed, {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek",
  });
  assert.deepEqual(
    output.items.map((item) => item.segmentId),
    [2, 1],
  );
  assert.equal(output.items[0].reason, "直接解释解决过程");
  assert.match(output.items[0].snippet, /扩展长文 2/);
  assert.ok(
    calls[1].prompt.includes("候选片段") &&
      calls[1].prompt.includes("扩展长文 24"),
  );

  // 第二次同查询/同参数命中结果缓存：0 次额外模型调用。
  const cached = await executeSmartSearch(params, deps);
  assert.equal(calls.length, 2);
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(cached, output);

  // 换过滤参数绕过缓存，重新走猜词 + 分组召回 + 扩段 + 精筛。
  const second = await executeSmartSearch(
    normalizeSmartSearchInput({ query: params.query, limit: 10, includeReasoning: false }),
    deps,
  );
  assert.equal(calls.length, 4);
  assert.equal(fetchCalls.length, 2);
  assert.equal(expandCalls.length, 2);
  assert.deepEqual(second.terms, expectedTerms);
});

test("智能搜索缓存：索引 revision 变化失效，结束时代次变化不写缓存", async () => {
  let generateCalls = 0;
  const resultCache = cache();
  const deps = {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async getRevision() {
      return "1";
    },
    async generateText(_model, prompt) {
      generateCalls += 1;
      if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
      return '{"results":[{"id":1,"reason":"命中"}]}';
    },
    async fetchCandidates() {
      return { matched: 1, candidates: [candidate(1)] };
    },
    resultCache,
  };
  const params = normalizeSmartSearchInput({ query: "连接池超时怎么解决", limit: 5 });
  const first = await executeSmartSearch(params, deps);
  assert.equal(generateCalls, 2);
  const cached = await executeSmartSearch(params, deps);
  assert.equal(cached, first);
  assert.equal(generateCalls, 2, "同 revision 命中缓存");

  let sequence = ["2", "3"];
  deps.getRevision = async () => sequence.shift() ?? "3";
  await executeSmartSearch(params, deps);
  assert.equal(generateCalls, 4, "revision 2 未命中旧缓存");
  await executeSmartSearch(params, deps);
  assert.equal(generateCalls, 6, "结束时代次变为 3，revision 2 的结果不得写缓存");
  deps.getRevision = async () => "3";
  const cachedRev3 = await executeSmartSearch(params, deps);
  assert.equal(generateCalls, 6, "revision 3 结果可正常缓存");
  assert.equal(cachedRev3.mode, "smart");
});

test("猜词失败显式降级并回退本地拆词，仍可精筛；降级结果不缓存", async () => {
  const calls = [];
  const fetchPlans = [];
  const deps = {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText(_model, prompt) {
      calls.push(prompt);
      if (prompt.includes("查询猜词助手")) {
        throw new Error("模型调用超过 20s 未返回");
      }
      return '{"results":[{"id":1,"reason":"本地锚点命中"}]}';
    },
    async fetchCandidates(plan) {
      fetchPlans.push(plan);
      return { matched: 1, candidates: [candidate(1)] };
    },
    resultCache: cache(),
  };
  const params = normalizeSmartSearchInput({ query: "连接池超时怎么解决", limit: 5 });
  const output = await executeSmartSearch(params, deps);
  assert.equal(calls.length, 2);
  assert.equal(fetchPlans.length, 1);
  assert.deepEqual(
    fetchPlans[0].groups.map((group) => group.name),
    ["base"],
  );
  assert.equal(output.degraded, true);
  assert.match(output.reason, /^AI 猜词失败，已回退本地拆词：/);
  assert.deepEqual(output.rewritten, []);
  assert.deepEqual(
    output.items.map((item) => item.segmentId),
    [1],
  );

  // 未缓存：再次同查询仍会重试猜词与精筛。
  await executeSmartSearch(params, deps);
  assert.equal(calls.length, 4);
  assert.equal(fetchPlans.length, 2);
});

test("精筛失败显式降级为本地候选；猜词+精筛都失败时合并原因；合法空结果不降级", async () => {
  const params = normalizeSmartSearchInput({ query: "索引重建怎么解决", limit: 5 });
  const broad = [candidate(1), candidate(2)];

  const calls = [];
  const fineErrorDeps = {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText(_model, prompt) {
      calls.push(prompt);
      if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
      throw new Error("精筛超时");
    },
    async fetchCandidates() {
      return { matched: 2, candidates: broad };
    },
    resultCache: cache(),
  };
  const degraded = await executeSmartSearch(params, fineErrorDeps);
  assert.equal(calls.length, 2);
  assert.equal(degraded.degraded, true);
  assert.match(degraded.reason, /^AI 精筛失败，以下为本地候选：/);
  assert.deepEqual(
    degraded.items.map((item) => item.segmentId),
    [1, 2],
  );
  // 降级不缓存。
  await executeSmartSearch(params, fineErrorDeps);
  assert.equal(calls.length, 4);

  const bothCalls = [];
  const bothFail = await executeSmartSearch(params, {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText(_model, prompt) {
      bothCalls.push(prompt);
      if (prompt.includes("查询猜词助手")) return "not json";
      return "not json";
    },
    async fetchCandidates() {
      return { matched: 2, candidates: broad };
    },
    resultCache: cache(),
  });
  assert.equal(bothCalls.length, 2);
  assert.equal(bothFail.degraded, true);
  assert.match(bothFail.reason, /AI 猜词失败/);
  assert.match(bothFail.reason, /AI 精筛失败/);

  const emptyPick = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "另一个查询" }),
    {
      async resolveModel() {
        return { providerID: "p", id: "m", name: "M" };
      },
      async generateText(_model, prompt) {
        if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
        return '{"results":[]}';
      },
      async fetchCandidates() {
        return { matched: 2, candidates: broad };
      },
      resultCache: cache(),
    },
  );
  assert.equal(emptyPick.degraded, false);
  assert.equal(emptyPick.items.length, 0);
  assert.match(emptyPick.reason, /AI 判断候选片段均不相关/);
});

test("扩段失败保留降级原因并用短候选继续精筛；本地候选为空不再调用精筛", async () => {
  const prompts = [];
  const baseDeps = {
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText(_model, prompt) {
      prompts.push(prompt);
      if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
      return '{"results":[{"id":1,"reason":"命中"}]}';
    },
    resultCache: cache(),
  };
  const expandFail = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "索引重建" }),
    {
      ...baseDeps,
      async fetchCandidates() {
        return { matched: 2, candidates: [candidate(1), candidate(2)] };
      },
      async expandCandidates() {
        throw new Error("sidecar 扩段失败");
      },
    },
  );
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /候选片段 1/);
  assert.match(prompts[1], /候选片段 2/);
  assert.equal(expandFail.degraded, true);
  assert.match(
    expandFail.reason,
    /^AI 精读扩段失败，已用短候选继续精筛：sidecar 扩段失败/,
  );
  assert.deepEqual(
    expandFail.items.map((item) => item.segmentId),
    [1],
  );

  const bothPrompts = [];
  const bothFail = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "索引重建扩段和精筛都失败" }),
    {
      async resolveModel() {
        return { providerID: "p", id: "m", name: "M" };
      },
      async generateText(_model, prompt) {
        bothPrompts.push(prompt);
        if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
        throw new Error("精筛超时");
      },
      async fetchCandidates() {
        return { matched: 2, candidates: [candidate(1), candidate(2)] };
      },
      async expandCandidates() {
        throw new Error("扩段超时");
      },
      resultCache: cache(),
    },
  );
  assert.equal(bothPrompts.length, 2);
  assert.equal(bothFail.degraded, true);
  assert.match(bothFail.reason, /AI 精读扩段失败，已用短候选继续精筛：扩段超时/);
  assert.match(bothFail.reason, /AI 精筛失败，以下为本地候选：精筛超时/);
  assert.deepEqual(
    bothFail.items.map((item) => item.segmentId),
    [1, 2],
  );

  const emptyCalls = [];
  const empty = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "没有命中的词" }),
    {
      async resolveModel() {
        return { providerID: "p", id: "m", name: "M" };
      },
      async generateText(_model, prompt) {
        emptyCalls.push(prompt);
        return PLANNER_JSON;
      },
      async fetchCandidates() {
        return { matched: 0, candidates: [] };
      },
      resultCache: cache(),
    },
  );
  assert.equal(emptyCalls.length, 1);
  assert.equal(empty.degraded, false);
  assert.equal(empty.items.length, 0);
  assert.match(empty.reason, /本地索引没有命中/);
});

test("精读名额按会话置信度分层，会话内按时间/角色排序", () => {
  const broad = [];
  let id = 1;
  for (let session = 0; session < 16; session += 1) {
    for (let offset = 0; offset < 4; offset += 1) {
      broad.push(
        candidate(id, {
          sessionId: `ses_${session}`,
          ts: 10_000 - offset * 100,
          kind: offset === 0 ? "assistant" : offset === 1 ? "user" : "tool",
        }),
      );
      id += 1;
    }
  }
  const finalists = selectSmartFinalists(broad, SMART_DETAIL_CANDIDATE_LIMIT);
  assert.equal(finalists.length, SMART_DETAIL_CANDIDATE_LIMIT);
  const counts = new Map();
  for (const item of finalists) {
    counts.set(item.sessionId, (counts.get(item.sessionId) ?? 0) + 1);
  }
  // 前 2 个会话各 4 条、随后 4 个会话各 2 条、余下按 1 条补满 24。
  assert.equal(counts.get("ses_0"), SMART_DETAIL_SESSION_CAP);
  assert.equal(counts.get("ses_1"), SMART_DETAIL_SESSION_CAP);
  for (let session = 2; session < 6; session += 1) {
    assert.equal(counts.get(`ses_${session}`), 2);
  }
  for (let session = 6; session < 14; session += 1) {
    assert.equal(counts.get(`ses_${session}`), 1);
  }
  assert.equal(counts.has("ses_14"), false);
  // 会话顺序按首次出现（置信度），会话内按时间升序、同时间按角色。
  const sessionOrder = [];
  for (const item of finalists) {
    if (sessionOrder[sessionOrder.length - 1] !== item.sessionId) {
      sessionOrder.push(item.sessionId);
    }
  }
  assert.deepEqual(
    sessionOrder,
    Array.from({ length: 14 }, (_, index) => `ses_${index}`),
  );
  const firstSession = finalists.filter((item) => item.sessionId === "ses_0");
  assert.deepEqual(
    firstSession.map((item) => item.ts),
    [9700, 9800, 9900, 10000],
  );
  assert.deepEqual(
    firstSession.map((item) => item.kind),
    ["tool", "tool", "user", "assistant"],
  );
  // 同一时间戳时 user 排在 assistant 前。
  const sameTime = selectSmartFinalists([
    candidate(1, { sessionId: "s", ts: 100, kind: "assistant" }),
    candidate(2, { sessionId: "s", ts: 100, kind: "user" }),
  ]);
  assert.deepEqual(
    sameTime.map((item) => item.kind),
    ["user", "assistant"],
  );
});

test("实际命中组/词归一化、传给扩段并输出；非法字段被过滤", async () => {
  const expandTerms = [];
  const calls = [];
  const output = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "索引重建怎么解决", limit: 5 }),
    {
      async resolveModel() {
        return { providerID: "p", id: "m", name: "M" };
      },
      async generateText(_model, prompt) {
        calls.push(prompt);
        if (prompt.includes("查询猜词助手")) {
          return JSON.stringify({ intent: "索引重建", must_guess: ["索引重建"] });
        }
        return '{"results":[{"id":1,"reason":"命中"}]}';
      },
      async fetchCandidates() {
        return {
          matched: 1,
          candidates: [candidate(1)],
          hitTerms: ["索引重建", "量子锚点", "索引重建", "", null, "撤销"],
          hitGroups: [
            { name: "base", terms: ["索引重建", "索引重建"] },
            { name: "must_guess", terms: ["量子锚点"] },
            { name: "must_guess", terms: ["重复组"] },
            { name: "empty", terms: [] },
            { name: "", terms: ["坏组"] },
            "bad",
          ],
        };
      },
      async expandCandidates(finalists, _plan, _params, _signal, hitTerms) {
        expandTerms.push(hitTerms);
        return { candidates: finalists };
      },
      resultCache: cache(),
    },
  );
  assert.deepEqual(output.hitTerms, ["索引重建", "量子锚点", "撤销"]);
  assert.deepEqual(output.hitGroups, [
    { name: "base", terms: ["索引重建"] },
    { name: "must_guess", terms: ["量子锚点"] },
  ]);
  assert.deepEqual(expandTerms[0], ["索引重建", "量子锚点", "撤销"]);
  assert.equal(calls.length, 2);
  assert.deepEqual(normalizeHitTerms(["a", "A", " b ", 3], 8), ["a", "b", "3"]);
  assert.deepEqual(normalizeHitGroups([{ name: "g", terms: ["x"] }]), [
    { name: "g", terms: ["x"] },
  ]);
  assert.deepEqual(normalizeHitGroups("bad"), []);
});

test("请求级本地日期：猜词与精筛共用同一日期，跨 UTC 日界线按本地日期", async () => {
  const prompts = [];
  const fastForward = new Date(2026, 0, 2, 23, 30);
  const output = await executeSmartSearch(
    normalizeSmartSearchInput({ query: "索引重建日期一致性" }),
    {
      now: () => {
        const value = new Date(fastForward.getTime());
        fastForward.setDate(fastForward.getDate() + 1);
        return value;
      },
      async resolveModel() {
        return { providerID: "p", id: "m", name: "M" };
      },
      async generateText(_model, prompt) {
        prompts.push(prompt);
        if (prompt.includes("查询猜词助手")) {
          return JSON.stringify({ intent: "日期", must_guess: ["索引重建"] });
        }
        return '{"results":[{"id":1,"reason":"命中"}]}';
      },
      async fetchCandidates() {
        return { matched: 1, candidates: [candidate(1)] };
      },
      resultCache: cache(),
    },
  );
  assert.equal(output.degraded, false);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /当前日期：2026-01-02/);
  assert.match(prompts[1], /当前日期：2026-01-02/);
  assert.equal(localDateString(new Date(2026, 11, 31, 23, 59)), "2026-12-31");

  const moduleUrl = new URL("../plugin/smart.ts", import.meta.url).href;
  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { localDateString } = await import(${JSON.stringify(moduleUrl)}); console.log(localDateString(new Date("2026-12-31T20:00:00Z")));`,
    ],
    { encoding: "utf8", env: { ...process.env, TZ: "Asia/Shanghai" } },
  );
  assert.equal(res.status, 0, res.stderr);
  // UTC 仍是 12-31，但上海本地时间已到 2027-01-01。
  assert.equal(res.stdout.trim(), "2027-01-01");
});

test("失败路径：模型缺失/索引错误/取消显式报错；offset 越界不调用模型", async () => {
  const baseParams = normalizeSmartSearchInput({ query: "索引重建" });
  const makeDeps = (overrides = {}) => ({
    async resolveModel() {
      return { providerID: "p", id: "m", name: "M" };
    },
    async generateText(_model, prompt) {
      if (prompt.includes("查询猜词助手")) return PLANNER_JSON;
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

  await assert.rejects(
    () =>
      executeSmartSearch(
        baseParams,
        makeDeps({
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

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => executeSmartSearch(baseParams, makeDeps(), aborted.signal),
    (error) => error instanceof SmartSearchError && error.code === "aborted",
  );

  let modelCalls = 0;
  const outOfRange = await executeSmartSearch(
    { query: "连接池", limit: 10, offset: 20, includeReasoning: false, includeTools: true },
    makeDeps({
      async generateText() {
        modelCalls += 1;
        return '{"results":[]}';
      },
    }),
  );
  assert.equal(modelCalls, 0);
  assert.deepEqual(outOfRange.items, []);
  assert.match(outOfRange.reason, /offset/);
});
