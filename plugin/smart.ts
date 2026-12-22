/**
 * 大模型模糊搜索的纯逻辑：输入归一化、提示词预算、计划/精筛 JSON 校验。
 *
 * 不依赖宿主 API，node:test 可直接做类型剥离后引用。
 * 这里不调用模型，也不读取索引；模型调用与 sidecar 编排在 server 插件里。
 */

import type { SmartModelRef, SmartModelUsed, SmartSearchOutput } from "./rpc.js";

/** 查询理解阶段最多生成的关键词数。 */
export const SMART_PLAN_MAX_TERMS = 8;
/** 查询理解阶段最多生成的改写查询数。 */
export const SMART_PLAN_MAX_REWRITES = 3;
/** 本地粗召回送精筛的候选条数上限（默认每会话两条，候选不足时放宽补位）。 */
export const SMART_CANDIDATE_LIMIT = 24;
export const SMART_MAX_PER_SESSION = 2;
/** 候选不足时同会话最多补齐的条数（仍受 24 条候选总上限约束）。 */
export const SMART_MAX_PER_SESSION_OVERFLOW = 4;
/** 单个候选片段送模型时的字符上限。 */
export const SMART_CANDIDATE_CHARS = 280;
/** 精筛返回的结果条数上限。 */
export const SMART_MAX_RESULTS = 20;
/** 精筛提示词总字符预算（含指令与候选片段）。 */
export const SMART_RERANK_PROMPT_BUDGET = 8000;
/** 查询理解提示词里模型输出文本的保护上限。 */
export const SMART_LLM_TEXT_MAX_CHARS = 60_000;

/** 单次模型调用的默认超时（毫秒）。 */
export const SMART_PLAN_TIMEOUT_MS = 15_000;
export const SMART_RERANK_TIMEOUT_MS = 25_000;

export interface SmartPlan {
  terms: string[];
  rewritten: string[];
  since?: number;
  until?: number;
}

export interface SmartRerankPick {
  /** 1-based 候选序号。 */
  index: number;
  reason: string;
}

export type SmartErrorCode =
  | "model_unavailable"
  | "llm_failed"
  | "aborted"
  | "not_ready"
  | "index_error";

export class SmartSearchError extends Error {
  readonly code: SmartErrorCode;

  constructor(code: SmartErrorCode, message: string) {
    super(message);
    this.name = "SmartSearchError";
    this.code = code;
  }
}

export interface SmartCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
}

export interface SmartCandidateResult {
  matched?: number;
  candidates?: unknown;
}

export interface SmartSearchDeps {
  resolveModel(requested: SmartModelRef | undefined): Promise<SmartModelUsed>;
  generateText(
    model: SmartModelUsed,
    prompt: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string>;
  fetchCandidates(
    plan: SmartPlan,
    params: NormalizedSmartInput,
    signal?: AbortSignal,
  ): Promise<SmartCandidateResult>;
  planCache: SmartCache<SmartPlan>;
  resultCache: SmartCache<SmartSearchOutput>;
  now?: () => Date;
}

export interface SmartCandidate {
  segmentId: number;
  sessionId: string;
  messageId: string;
  kind: string;
  ts: number;
  title: string;
  directory: string;
  snippet: string;
  matchStart: number;
  matchEnd: number;
  score: number;
}

export interface NormalizedSmartInput {
  query: string;
  limit: number;
  offset: number;
  includeReasoning: boolean;
  includeTools: boolean;
  snippetLimit?: number;
  model?: SmartModelRef;
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/** 校验并归一化 smartSearch 入参；RPC 层已做 JSON Schema 校验，这里仍做防御。 */
export function normalizeSmartSearchInput(input: unknown): NormalizedSmartInput {
  const value =
    input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const query = typeof value.query === "string" ? value.query.trim() : "";
  const result: NormalizedSmartInput = {
    query,
    limit: clampInteger(value.limit, 1, 50, 20),
    offset: clampInteger(value.offset, 0, 10_000, 0),
    includeReasoning: value.includeReasoning === true,
    includeTools: value.includeTools !== false,
  };
  if (typeof value.snippetLimit === "number" && Number.isInteger(value.snippetLimit)) {
    result.snippetLimit = Math.max(0, Math.min(100, value.snippetLimit));
  }
  if (value.model && typeof value.model === "object") {
    const raw = value.model as Record<string, unknown>;
    const providerID = typeof raw.providerID === "string" ? raw.providerID.trim() : "";
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (providerID && id) {
      const model: SmartModelRef = { providerID, id };
      if (typeof raw.variant === "string" && raw.variant.trim()) {
        model.variant = raw.variant.trim();
      }
      result.model = model;
    }
  }
  return result;
}

function collapse(text: unknown, maxChars: number): string {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** 清洗模型给出的关键词：去空、去重、限长、限量。 */
export function sanitizeTerms(input: unknown, maxTerms = SMART_PLAN_MAX_TERMS): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const term = collapse(raw, 64).replace(/^["'`]+|["'`]+$/g, "").trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

function parseDateValue(value: unknown, endOfDay: boolean): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.toLowerCase() === "null" || text === "无") return undefined;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (day) {
    const year = Number(day[1]);
    const month = Number(day[2]);
    const date = Number(day[3]);
    if (month < 1 || month > 12 || date < 1 || date > 31) return undefined;
    const probe = new Date(year, month - 1, date);
    if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== date) {
      return undefined;
    }
    const ms = endOfDay
      ? new Date(year, month - 1, date, 23, 59, 59, 999).getTime()
      : new Date(year, month - 1, date, 0, 0, 0, 0).getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** 从模型输出文本里提取 JSON（允许代码块围栏或前后少量说明文字）。 */
export function extractJsonFromModelText(text: string): unknown {
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("模型返回为空");
  if (raw.length > SMART_LLM_TEXT_MAX_CHARS) {
    throw new Error("模型返回过长");
  }
  const stripped = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const tryParse = (candidate: string): { ok: true; value: unknown } | { ok: false } => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      return { ok: false };
    }
  };
  const direct = tryParse(stripped);
  if (direct.ok) return direct.value;

  const starts = [stripped.indexOf("{"), stripped.indexOf("[")].filter((index) => index >= 0);
  if (!starts.length) throw new Error("模型返回不是合法 JSON");
  const start = Math.min(...starts);
  const open = stripped[start];
  const close = open === "{" ? "}" : "]";
  const end = stripped.lastIndexOf(close);
  if (end <= start) throw new Error("模型返回不是合法 JSON");
  const sliced = tryParse(stripped.slice(start, end + 1));
  if (sliced.ok) return sliced.value;
  throw new Error("模型返回不是合法 JSON");
}

/** 解析查询理解输出；关键词为空或格式不合法时抛错（交给上层显式报错）。 */
export function parsePlanResponse(text: string): SmartPlan {
  const value = extractJsonFromModelText(text);
  let record: Record<string, unknown>;
  if (Array.isArray(value)) {
    // 容忍模型直接返回关键词数组。
    record = { terms: value };
  } else if (value && typeof value === "object") {
    record = value as Record<string, unknown>;
  } else {
    throw new Error("查询理解结果不是 JSON 对象");
  }

  const rawTerms = record.terms ?? record.keywords ?? record.queries;
  const rawRewritten = record.rewritten ?? record.rewrite ?? record.rewrites;
  const terms = sanitizeTerms(rawTerms, SMART_PLAN_MAX_TERMS);
  if (!terms.length) throw new Error("查询理解未给出有效关键词");
  const rewritten = sanitizeTerms(rawRewritten, SMART_PLAN_MAX_REWRITES);

  let since = parseDateValue(record.since, false);
  let until = parseDateValue(record.until, true);
  if (since !== undefined && until !== undefined && since > until) {
    const swap = since;
    since = until;
    until = swap;
  }
  const plan: SmartPlan = { terms, rewritten };
  if (since !== undefined) plan.since = since;
  if (until !== undefined) plan.until = until;
  return plan;
}

/** 查询理解提示词：只发送用户查询、当前日期与严格 JSON 输出要求。 */
export function buildPlanPrompt(query: string, now: Date = new Date()): string {
  const iso = now.toISOString();
  const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const cleanQuery = collapse(query, 1000);
  return [
    "你是本地历史会话全文检索的查询理解器，不回答用户问题，只把自然语言查询改写成检索计划。",
    "请只输出一个严格 JSON 对象，不要 Markdown、解释或代码块。",
    'JSON 结构：{"terms":["检索词",...],"rewritten":["改写查询",...],"since":"YYYY-MM-DD 或 null","until":"YYYY-MM-DD 或 null"}',
    `要求：terms 1–${SMART_PLAN_MAX_TERMS} 个，优先给原文可能连续出现的短关键词（1–8 字，或一个专名/数字/英文缩写），保留数字、符号、文件名/命令/型号与英文原写法，不要把数字改写成中文数字；不要用空格把多个概念拼成一个词，不要输出整句；确有必要时再用额外 term 补同义词。`,
    `rewritten 0–${SMART_PLAN_MAX_REWRITES} 条，只作同义问法展示，不要替代 terms；只有查询含明确时间范围时才填 since/until，否则为 null；日期按本地时区解释。`,
    `当前时间：${iso}（本地日期 ${localDate}）。`,
    `用户查询：${cleanQuery}`,
  ].join("\n");
}

/** 构造精筛提示词：候选编号 1..N，总字符数受 SMART_RERANK_PROMPT_BUDGET 约束。 */
export function buildRerankPrompt(
  query: string,
  candidates: readonly SmartCandidate[],
  options: { maxResults?: number; budgetChars?: number } = {},
): { prompt: string; included: SmartCandidate[] } {
  const maxResults = Math.max(
    1,
    Math.min(Number(options.maxResults) || SMART_MAX_RESULTS, SMART_MAX_RESULTS),
  );
  // 隐私红线：无论调用方传入什么，都不能突破精筛 prompt 8000 字符硬上限。
  const budget = Math.max(
    1200,
    Math.min(Number(options.budgetChars) || SMART_RERANK_PROMPT_BUDGET, SMART_RERANK_PROMPT_BUDGET),
  );
  const header = [
    "你是历史会话检索结果精筛器，只判断候选片段与用户查询的相关性，不回答用户问题。",
    "只输出一个严格 JSON 对象，不要 Markdown、解释或代码块。",
    `JSON 结构：{"results":[{"id":1,"reason":"简短理由"}]}`,
    `要求：只从给定候选编号中选择真正有帮助的片段，最多 ${maxResults} 条；按相关性从高到低排序；没有相关片段时 results 输出 []；reason 不超过 40 字。`,
    `用户原始查询：${collapse(query, 500)}`,
    "候选片段：",
  ].join("\n");
  const available = Math.max(0, budget - header.length);

  const included: SmartCandidate[] = [];
  const lines: string[] = [];
  let used = 0;
  // 候选条数硬上限：即使调用方传入更长数组，也绝不超过 24 条。
  const bounded = candidates.slice(0, SMART_CANDIDATE_LIMIT);
  for (let index = 0; index < bounded.length; index += 1) {
    const candidate = bounded[index];
    const count = Math.max(1, bounded.length);
    const remaining = Math.max(0, available - used);
    const prefix = `${index + 1}. [${candidate.kind}] ${new Date(candidate.ts || 0).toISOString()} ${collapse(candidate.title || "(无标题)", 60)} (会话 ${String(candidate.sessionId).slice(0, 12)}, 片段 ${candidate.segmentId}) `;
    const perItem = Math.max(80, Math.min(SMART_CANDIDATE_CHARS, Math.floor(remaining / Math.max(1, count - index))));
    const bodyLimit = Math.max(0, Math.min(perItem, remaining - prefix.length - 2));
    if (bodyLimit < 20) break;
    const snippet = collapse(candidate.snippet, bodyLimit);
    const line = `${prefix}${snippet}`;
    if (used + line.length + 1 > available) break;
    lines.push(line);
    used += line.length + 1;
    included.push({ ...candidate, snippet });
  }

  return {
    prompt: `${header}\n${lines.join("\n")}`,
    included,
  };
}

/** 解析精筛输出；返回按模型排序的候选下标（1-based）。非数组/全无效时抛错触发显式降级。 */
export function parseRerankResponse(
  text: string,
  candidateCount: number,
  maxResults = SMART_MAX_RESULTS,
): SmartRerankPick[] {
  const value = extractJsonFromModelText(text);
  let rawList: unknown;
  if (Array.isArray(value)) {
    rawList = value;
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    rawList = record.results ?? record.picks ?? record.items;
  }
  if (!Array.isArray(rawList)) {
    throw new Error("精筛结果缺少 results 数组");
  }
  const limit = Math.max(1, Math.min(Number(maxResults) || SMART_MAX_RESULTS, SMART_MAX_RESULTS));
  const seen = new Set<number>();
  const picks: SmartRerankPick[] = [];
  let hadEntry = false;
  for (const raw of rawList) {
    let rawIndex: unknown;
    let reason = "";
    if (typeof raw === "number" || typeof raw === "string") {
      rawIndex = raw;
    } else if (raw && typeof raw === "object") {
      const entry = raw as Record<string, unknown>;
      hadEntry = true;
      rawIndex = entry.id ?? entry.index ?? entry.segmentId;
      if (typeof entry.reason === "string") reason = collapse(entry.reason, 80);
    }
    const index = typeof rawIndex === "string" ? Number(rawIndex.trim()) : Number(rawIndex);
    if (!Number.isInteger(index) || index < 1 || index > candidateCount) continue;
    if (seen.has(index)) continue;
    seen.add(index);
    picks.push({ index, reason });
    if (picks.length >= limit) break;
  }
  if (rawList.length > 0 && picks.length === 0) {
    void hadEntry;
    throw new Error("精筛结果没有有效候选编号");
  }
  return picks;
}

/** 归一化 worker 返回的候选数组，防御异常数据并限制上限。 */
export function normalizeSmartCandidates(value: unknown): SmartCandidate[] {
  if (!Array.isArray(value)) return [];
  const candidates: SmartCandidate[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const segmentId = Number(row.segmentId);
    if (!Number.isInteger(segmentId) || segmentId <= 0) continue;
    candidates.push({
      segmentId,
      sessionId: typeof row.sessionId === "string" ? row.sessionId : "",
      messageId: typeof row.messageId === "string" ? row.messageId : "",
      kind: typeof row.kind === "string" ? row.kind : "",
      ts: Number(row.ts) || 0,
      title: typeof row.title === "string" ? row.title : "",
      directory: typeof row.directory === "string" ? row.directory : "",
      snippet: typeof row.snippet === "string" ? row.snippet : "",
      matchStart: Number(row.matchStart) || 0,
      matchEnd: Number(row.matchEnd) || 0,
      score: Number(row.score) || 0,
    });
    if (candidates.length >= SMART_CANDIDATE_LIMIT) break;
  }
  return candidates;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof SmartSearchError && error.code === "aborted") return true;
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; name?: unknown };
    if (record.code === "aborted" || record.name === "AbortError") return true;
  }
  return false;
}

/**
 * 两段式智能搜索编排：查询理解（1 次模型）→ worker 粗召回 → 精筛（1 次模型）。
 *
 * 硬约束：每次最多 2 次模型调用；候选与 prompt 预算由 buildRerankPrompt 限制；
 * 查询理解/模型/索引失败显式抛 SmartSearchError；仅精筛失败降级为本地候选并标 degraded。
 */
export async function executeSmartSearch(
  params: NormalizedSmartInput,
  deps: SmartSearchDeps,
  signal?: AbortSignal,
): Promise<SmartSearchOutput> {
  if (!params.query) {
    return {
      mode: "none",
      query: "",
      terms: [],
      rewritten: [],
      candidates: 0,
      modelUsed: { providerID: "", id: "", name: "未调用模型" },
      degraded: false,
      reason: "查询为空",
      items: [],
    };
  }
  if (signal?.aborted) throw new SmartSearchError("aborted", "请求已取消");

  let model: SmartModelUsed;
  try {
    model = await deps.resolveModel(params.model);
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    if (error instanceof SmartSearchError) throw error;
    throw new SmartSearchError("model_unavailable", errorMessageOf(error));
  }

  const modelKey = `${model.providerID}/${model.id}#${model.variant ?? ""}`;
  const resultKey = [
    modelKey,
    params.query,
    params.limit,
    params.offset,
    params.includeReasoning ? 1 : 0,
    params.includeTools ? 1 : 0,
  ].join("|");
  const cached = deps.resultCache.get(resultKey);
  if (cached) return cached;

  const planKey = `${modelKey}|${params.query}`;
  let plan = deps.planCache.get(planKey);
  if (!plan) {
    let raw: string;
    try {
      raw = await deps.generateText(
        model,
        buildPlanPrompt(params.query, (deps.now ?? (() => new Date()))()),
        SMART_PLAN_TIMEOUT_MS,
        signal,
      );
    } catch (error) {
      if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
      throw new SmartSearchError("llm_failed", `查询理解失败：${errorMessageOf(error)}`);
    }
    try {
      plan = parsePlanResponse(raw);
    } catch (error) {
      throw new SmartSearchError("llm_failed", `查询理解失败：${errorMessageOf(error)}`);
    }
    deps.planCache.set(planKey, plan);
  }

  let workerResult: SmartCandidateResult;
  try {
    workerResult = await deps.fetchCandidates(plan, params, signal);
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    if (error instanceof SmartSearchError) throw error;
    throw new SmartSearchError("index_error", errorMessageOf(error));
  }

  const candidates = normalizeSmartCandidates(workerResult?.candidates);
  const matched = Number(workerResult?.matched) || candidates.length;
  const base: SmartSearchOutput = {
    mode: "smart",
    query: params.query,
    terms: plan.terms,
    rewritten: plan.rewritten,
    candidates: matched,
    modelUsed: model,
    degraded: false,
    reason: "",
    items: [],
  };
  if (!candidates.length) {
    const emptyResult: SmartSearchOutput = {
      ...base,
      reason: "本地索引没有命中这些关键词",
    };
    deps.resultCache.set(resultKey, emptyResult);
    return emptyResult;
  }
  if (params.offset >= SMART_MAX_RESULTS) {
    return {
      ...base,
      reason: `已到结果末尾（AI 精筛最多保留 ${SMART_MAX_RESULTS} 条，可用更精确的查询缩小范围）`,
    };
  }

  const desired = Math.max(
    1,
    Math.min(params.limit + params.offset, SMART_MAX_RESULTS),
  );
  const { prompt, included } = buildRerankPrompt(params.query, candidates, {
    maxResults: desired,
  });

  try {
    const raw = await deps.generateText(
      model,
      prompt,
      SMART_RERANK_TIMEOUT_MS,
      signal,
    );
    const picks = parseRerankResponse(raw, included.length, desired);
    const items = picks
      .slice(params.offset, params.offset + params.limit)
      .map((pick, index) =>
        toSmartItem(included[pick.index - 1], pick.reason, index + 1),
      );
    let reason = "";
    if (picks.length === 0) reason = "AI 判断候选片段均不相关";
    else if (items.length === 0) reason = "已到结果末尾";
    const output: SmartSearchOutput = {
      ...base,
      items,
      reason,
    };
    deps.resultCache.set(resultKey, output);
    return output;
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    const fallbackItems = candidates
      .slice(params.offset, params.offset + params.limit)
      .slice(0, SMART_MAX_RESULTS)
      .map((candidate, index) => toSmartItem(candidate, "", index + 1));
    return {
      ...base,
      items: fallbackItems,
      degraded: true,
      reason: `AI 精筛失败，以下为本地候选：${errorMessageOf(error)}`,
    };
  }
}

/** 把粗召回候选转换成最终 SearchItem（带精筛理由）。 */
export function toSmartItem(
  candidate: SmartCandidate,
  reason: string,
  rank: number,
): SmartSearchOutput["items"][number] {
  const item = {
    segmentId: candidate.segmentId,
    sessionId: candidate.sessionId,
    messageId: candidate.messageId,
    kind: candidate.kind,
    ts: candidate.ts,
    title: candidate.title,
    directory: candidate.directory,
    snippet: candidate.snippet,
    matchStart: candidate.matchStart,
    matchEnd: candidate.matchEnd,
    score: 1 / (rank + 1),
    ...(reason ? { reason } : {}),
  };
  return item;
}
