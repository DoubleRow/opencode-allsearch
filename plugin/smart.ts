/**
 * 大模型模糊搜索的纯逻辑：输入归一化、提示词预算、猜词计划/精筛 JSON 校验与编排。
 *
 * 不依赖宿主 API，node:test 可直接做类型剥离后引用。
 * 这里不调用模型，也不读取索引；模型调用与 sidecar 编排在 server 插件里。
 */

import type {
  SmartHitGroup,
  SmartModelRef,
  SmartModelUsed,
  SmartSearchOutput,
} from "./rpc.js";

/** 本地拆词上限：主 lane 8 词 + 备选 lane 最多 8 词。 */
export const SMART_LOCAL_MAX_TERMS = 16;
export const SMART_LOCAL_PRIMARY_TERMS = 8;
export const SMART_LOCAL_SECONDARY_WEIGHT = 0.75;

/** 宽召回候选上限（96 条；扩展组每组最多取 24 条参与加权 RRF）。 */
export const SMART_CANDIDATE_LIMIT = 96;
export const SMART_MAX_PER_SESSION = 2;
/** 候选不足时同会话最多补齐的条数（仍受候选总上限约束）。 */
export const SMART_MAX_PER_SESSION_OVERFLOW = 4;
/** 融合后每个会话最多保留的候选数。 */
export const SMART_SESSION_CANDIDATE_CAP = 4;
/** 每个分组参与 RRF 融合的前 N 条。 */
export const SMART_GROUP_CANDIDATE_CAP = 24;
/** 猜词通用词阈值：命中片段数超过索引总量该比例即丢弃（下限 20）。 */
export const SMART_GUESS_COMMON_RATIO = 0.02;
/** 宽召回阶段单条候选的字数上限。 */
export const SMART_CANDIDATE_CHARS = 200;
/** 精读阶段候选条数与单段字数上限。 */
export const SMART_DETAIL_CANDIDATE_LIMIT = 24;
export const SMART_DETAIL_CANDIDATE_CHARS = 1200;
/** 精筛最终返回的结果条数上限。 */
export const SMART_MAX_RESULTS = 20;
/** 精读名额按会话置信度分层：前 2 个会话最多 4 条、随后 4 个会话 2 条、其余 1 条。 */
export const SMART_DETAIL_TIER1_SESSIONS = 2;
export const SMART_DETAIL_TIER2_SESSIONS = 4;
export const SMART_DETAIL_SESSION_CAP = 4;

/** 分阶段提示词字符预算（含指令与候选片段）。 */
export const SMART_PLANNER_PROMPT_BUDGET = 2_000;
export const SMART_FINE_PROMPT_BUDGET = 36_000;
/** 单次查询所有模型 prompt 的累计字符上限。 */
export const SMART_TOTAL_PROMPT_BUDGET = 45_000;
/** 兼容旧测试/导入名：精筛 prompt 预算。 */
export const SMART_RERANK_PROMPT_BUDGET = SMART_FINE_PROMPT_BUDGET;
/** 模型输出文本的保护上限。 */
export const SMART_LLM_TEXT_MAX_CHARS = 60_000;

/** 单次模型调用的默认超时（毫秒）。 */
export const SMART_PLANNER_TIMEOUT_MS = 20_000;
export const SMART_FINE_TIMEOUT_MS = 45_000;
/** 兼容旧导入名。 */
export const SMART_RERANK_TIMEOUT_MS = SMART_FINE_TIMEOUT_MS;

export interface SmartSearchLane {
  terms: string[];
  weight: number;
}

export interface SmartPlannerOutput {
  /** 用户真正想找什么（不超过 80 字）。 */
  intent: string;
  /** 高置信实体/专名/代码/命令/错误码/数字。 */
  mustGuess: string[];
  /** 中英同义词、别名、原文可能用词。 */
  synonymGuess: string[];
  /** 简短关键词式改写。 */
  altQueries: string[];
  /** 可选假想原文片段中的具体术语。 */
  hypothetical: string;
}

export interface SmartPlanGroup {
  name: string;
  terms: string[];
  weight: number;
  /** 原始本地查询锚点组（权重 2.0，不做猜词校验）。 */
  base?: boolean;
  lanes?: SmartSearchLane[];
}

export interface SmartPlan {
  /** 本地拆出的检索词（最多 16 个，同时用于界面高亮）。 */
  terms: string[];
  /** 多路检索 lane：前 8 个主词权重 1，其余备选词降权 0.75。 */
  lanes: SmartSearchLane[];
  /** 分组召回：base + 模型猜词组（由 sidecar 做索引过滤与加权 RRF）。 */
  groups: SmartPlanGroup[];
  planner?: SmartPlannerOutput;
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
  terms?: unknown;
  hitTerms?: unknown;
  hitGroups?: unknown;
  candidates?: unknown;
  /** sidecar 内部诊断；不进入公共 smartSearch RPC 输出。 */
  stats?: Record<string, number>;
}

export interface SmartStageMetrics {
  broad: number;
  finalists: number;
  expanded: number;
  included: number;
  picks: number;
  plannerPromptChars: number;
  finePromptChars: number;
  degraded: boolean;
}

export interface SmartSearchDeps {
  resolveModel(requested: SmartModelRef | undefined): Promise<SmartModelUsed>;
  /** 当前索引 revision；变化时缓存键失效，结果结束时 revision 已变则不再写缓存。 */
  getRevision?: () => Promise<string>;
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
  /** 可选：把入选候选扩为有界消息邻域片段（≤1200 字）；不提供时沿用短片段。 */
  expandCandidates?(
    candidates: SmartCandidate[],
    plan: SmartPlan,
    params: NormalizedSmartInput,
    signal?: AbortSignal,
    hitTerms?: string[],
  ): Promise<SmartCandidateResult>;
  resultCache: SmartCache<SmartSearchOutput>;
  /** 可选：分阶段指标回调（broad → finalists → expanded → included → picks）。 */
  onStage?: (metrics: SmartStageMetrics) => void;
  /** 可选：请求开始时间（测试可注入固定/递增时间）；默认取当前时间一次。 */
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

/** 请求级本地日期（YYYY-MM-DD），供猜词与精筛共用，避免跨 UTC 日界线错位。 */
export function localDateString(date: Date = new Date()): string {
  const value = date instanceof Date ? date : new Date(date);
  const safe = Number.isNaN(value.getTime()) ? new Date() : value;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}`;
}

/** 清洗模型给出的关键词：去空、去重、限长、限量。 */
export function sanitizeTerms(input: unknown, maxTerms = 8): string[] {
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

type TextSegmenter = {
  segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }>;
};
type SegmenterCtor = new (
  locale: string,
  options: { granularity: "word" },
) => TextSegmenter;

let zhWordSegmenter: TextSegmenter | null | undefined;

function segmenterWords(text: string): string[] {
  try {
    if (zhWordSegmenter === undefined) {
      const ctor = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter;
      zhWordSegmenter = ctor ? new ctor("zh", { granularity: "word" }) : null;
    }
    if (!zhWordSegmenter) return [];
    const words: string[] = [];
    for (const part of zhWordSegmenter.segment(text)) {
      if (!part.isWordLike) continue;
      const word = part.segment.trim();
      if (word) words.push(word);
    }
    return words;
  } catch {
    return [];
  }
}

/** 本地拆词停用词：只去掉高频虚词/问法词，避免把自然语言整句当检索词。 */
const LOCAL_QUERY_STOPWORDS = new Set([
  "需要",
  "可以",
  "因为",
  "所以",
  "这个",
  "那个",
  "这些",
  "那些",
  "如何",
  "怎么",
  "什么",
  "为什么",
  "是否",
  "一个",
  "一种",
  "一份",
  "没有",
  "已经",
  "通过",
  "使用",
  "用于",
  "进行",
  "以及",
  "或者",
  "但是",
  "如果",
  "就是",
  "可能",
  "应该",
  "其中",
  "这样",
  "那样",
  "时候",
  "之前",
  "之后",
  "里面",
  "这里",
  "那里",
  "回答",
  "问题",
  "片段",
  "原文",
  "检索",
  "关键词",
  "查询",
  "可能包含",
  "上次",
  "这次",
  "后来",
  "并且",
  "大概",
  "大约",
  "一些",
  "一起",
  "有没有",
  "提到",
  "提到过",
  "哪里",
  "哪些",
  "哪个",
  "哪",
  "哪儿",
  "谁",
  "吗",
  "呢",
  "吧",
  "啊",
  "多少",
]);

/**
 * 从用户自然语言查询里本地拆检索词（确定性，不调用模型）：
 * 英文/代码标识、数字、中文分词，过滤虚词并去重；优先主词，最多 16 个。
 */
export function extractLocalQueryTerms(query: string): string[] {
  const text = collapse(query, 1000);
  if (!text) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const term = collapse(raw, 24).trim();
    if (!term || LOCAL_QUERY_STOPWORDS.has(term)) return;
    const chars = Array.from(term);
    if (chars.length < 2 && !/[A-Za-z0-9]/.test(term)) return;
    const key = term.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    terms.push(term);
  };
  const asciiTokens: string[] = [];
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_.+:#/-]*/g)) {
    add(match[0]);
    asciiTokens.push(match[0].toLowerCase());
  }
  for (const word of segmenterWords(text)) {
    // 英文/命令/路径已整体收词时，跳过分词器拆出的子词（如 Ctrl+F → Ctrl / F）。
    const key = word.toLowerCase();
    if (asciiTokens.some((token) => token !== key && token.includes(key))) continue;
    add(word);
  }
  if (!terms.length) {
    for (const match of text.matchAll(/[\u3400-\u9fff]{2,8}/g)) add(match[0]);
  }
  if (!terms.length) {
    const fallback = Array.from(text).slice(0, 8).join("").trim();
    if (fallback) terms.push(fallback);
  }
  return terms.slice(0, SMART_LOCAL_MAX_TERMS);
}

/** 本地拆词生成检索计划：前 8 个词为主 lane，其余降权 0.75 作为补充 lane。 */
export function buildLocalPlan(query: string): SmartPlan {
  const terms = extractLocalQueryTerms(query);
  const primary = terms.slice(0, SMART_LOCAL_PRIMARY_TERMS);
  const secondary = terms.slice(SMART_LOCAL_PRIMARY_TERMS);
  const lanes: SmartSearchLane[] = [];
  if (primary.length) lanes.push({ terms: primary, weight: 1 });
  if (secondary.length) {
    lanes.push({ terms: secondary, weight: SMART_LOCAL_SECONDARY_WEIGHT });
  }
  return {
    terms,
    lanes,
    groups: terms.length
      ? [{ name: "base", terms, lanes, weight: 2, base: true }]
      : [],
  };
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

/** 构造查询猜词提示词（第 1 次模型调用；只发送用户查询与当前日期）。 */
export function buildPlannerPrompt(query: string, today = localDateString()): string {
  const prompt = [
    "你是 OpenCode 历史会话检索的查询猜词助手，只输出候选检索词，不回答问题。",
    "只输出一个严格 JSON 对象，不要 Markdown、解释或代码块。",
    'JSON 结构：{"intent":"用户想找什么","must_guess":["高置信实体/专名/代码/命令/错误码/数字"],"synonym_guess":["中英同义词/别名/原文可能用词"],"alt_queries":["简短关键词改写1","简短关键词改写2"],"hypothetical":"可选，不超过60字的假想原文片段"}',
    `当前日期：${today}`,
    "要求：",
    "- intent 不超过 40 字。",
    "- must_guess 0–6 个，只给高置信、具体的词；优先文件/命令/错误码/产品名/人名/数字；不要给“服务、数据、文件、项目、系统”等泛词。",
    "- synonym_guess 0–6 个，给中英别名、常见缩写、原文可能出现的具体说法；不要重复原问题中的词，不要泛泛的近义词。",
    "- alt_queries 2–3 条，每条不超过 25 字，用关键词组合，不要整句提问。",
    "- hypothetical 可选，最多 60 字；只用来提示可能出现在原文中的具体术语，不要编造确定事实。",
    `用户查询：${collapse(query, 600)}`,
  ].join("\n");
  return prompt.length <= SMART_PLANNER_PROMPT_BUDGET
    ? prompt
    : `${prompt.slice(0, SMART_PLANNER_PROMPT_BUDGET - 1)}…`;
}

function cleanPlannerTerms(value: unknown, max: number, maxChars: number): string[] {
  const source = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of source) {
    const term = collapse(raw, maxChars).trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length >= max) break;
  }
  return out;
}

/** 解析猜词 JSON；兼容别名键，非对象或全无有效字段时抛错触发显式降级。 */
export function parsePlannerResponse(text: string): SmartPlannerOutput {
  const value = extractJsonFromModelText(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("猜词结果不是 JSON 对象");
  }
  const record = value as Record<string, unknown>;
  const pickRaw = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (record[key] !== undefined && record[key] !== null) return record[key];
    }
    return [];
  };
  const intent = collapse(record.intent ?? "", 80);
  const mustGuess = cleanPlannerTerms(
    pickRaw("must_guess", "mustGuess", "must"),
    8,
    32,
  );
  const synonymGuess = cleanPlannerTerms(
    pickRaw("synonym_guess", "synonymGuess", "synonyms"),
    8,
    32,
  );
  const altQueries = cleanPlannerTerms(
    pickRaw("alt_queries", "altQueries", "rewrites"),
    4,
    60,
  );
  const hypothetical = collapse(
    typeof record.hypothetical === "string" ? record.hypothetical : "",
    100,
  );
  if (!intent && !mustGuess.length && !synonymGuess.length && !altQueries.length && !hypothetical) {
    throw new Error("猜词结果没有有效字段");
  }
  return { intent, mustGuess, synonymGuess, altQueries, hypothetical };
}

/** 把模型猜词组挂到本地拆词计划上；base 组权重 2.0（原查询锚点），扩展组降权。 */
export function buildPlannedSearchPlan(
  localPlan: SmartPlan,
  planner: SmartPlannerOutput,
): SmartPlan {
  const groups: SmartPlanGroup[] = localPlan.groups.map((group) => ({
    ...group,
    terms: [...group.terms],
    lanes: group.lanes?.map((lane) => ({ ...lane, terms: [...lane.terms] })),
  }));
  if (planner.mustGuess.length) {
    groups.push({ name: "must_guess", terms: planner.mustGuess, weight: 0.9 });
  }
  if (planner.synonymGuess.length) {
    groups.push({ name: "synonym_guess", terms: planner.synonymGuess, weight: 0.8 });
  }
  const altLists = planner.altQueries
    .map((query) => extractLocalQueryTerms(query).slice(0, 12))
    .filter((terms) => terms.length > 0);
  altLists.forEach((terms, index) => {
    groups.push({
      name: `alt_queries#${index + 1}`,
      terms,
      weight: 0.65 / Math.sqrt(altLists.length),
    });
  });
  const hypoTokens = extractLocalQueryTerms(planner.hypothetical).slice(0, 8);
  if (hypoTokens.length) {
    groups.push({ name: "hypothetical", terms: hypoTokens, weight: 0.45 });
  }
  return { ...localPlan, groups, planner };
}

function candidatePrefix(
  candidate: SmartCandidate,
  index: number,
  sessionIndex?: number,
): string {
  const title = collapse(candidate.title || "(无标题)", 28);
  const time = candidate.ts
    ? new Date(candidate.ts).toISOString().slice(0, 16).replace("T", " ")
    : "时间未知";
  const parts = String(candidate.directory || "")
    .split(/[\\/]+/)
    .filter(Boolean);
  const project = collapse(parts[parts.length - 1] || "未知项目", 24);
  const sessionTag = sessionIndex ? ` 会话#${sessionIndex}` : "";
  return `${index + 1}. [${candidate.kind}] ${time}${sessionTag} 项目:${project} 标题:${title} `;
}

function buildCandidateListPrompt(
  headerLines: readonly string[],
  candidates: readonly SmartCandidate[],
  options: {
    budgetChars: number;
    maxCandidateChars: number;
    maxItems?: number;
    sessionIndex?: ReadonlyMap<string, number>;
  },
): { prompt: string; included: SmartCandidate[] } {
  const budget = Math.max(1200, options.budgetChars);
  const maxChars = Math.max(40, options.maxCandidateChars);
  const maxItems = Math.max(1, Math.min(options.maxItems ?? candidates.length, candidates.length || 1));
  const selected = candidates.slice(0, maxItems);
  const header = `${headerLines.join("\n")}\n候选片段：`;
  const prefixes = selected.map((candidate, index) =>
    candidatePrefix(candidate, index, options.sessionIndex?.get(candidate.sessionId)),
  );
  const prefixTotal = prefixes.reduce((sum, prefix) => sum + prefix.length, 0);
  const count = Math.max(1, selected.length);
  const remainingForBodies = budget - header.length - prefixTotal - count * 2;
  const perBody = Math.max(
    20,
    Math.min(maxChars, Math.floor(Math.max(0, remainingForBodies) / count)),
  );
  const lines: string[] = [];
  const included: SmartCandidate[] = [];
  let used = header.length;
  for (let index = 0; index < selected.length; index += 1) {
    const candidate = selected[index];
    const prefix = prefixes[index];
    const remaining = budget - used - 1;
    if (remaining <= 0) break;
    // 单条也绝不越过总预算：前缀过长时截断，正文按剩余空间收紧。
    if (prefix.length >= remaining) {
      if (included.length > 0) break;
      const clipped = prefix.slice(0, Math.max(0, remaining - 1));
      if (!clipped) break;
      lines.push(clipped);
      used += clipped.length + 1;
      included.push({ ...candidate, snippet: "" });
      break;
    }
    const body = collapse(candidate.snippet, Math.max(1, Math.min(perBody, remaining - prefix.length)));
    const line = `${prefix}${body}`;
    const finalLine = line.length > remaining ? line.slice(0, remaining) : line;
    const finalBody =
      finalLine.length > prefix.length ? body.slice(0, finalLine.length - prefix.length) : "";
    lines.push(finalLine);
    used += finalLine.length + 1;
    included.push({ ...candidate, snippet: finalBody });
  }
  return { prompt: `${header}\n${lines.join("\n")}`, included };
}

/** 构造精筛提示词：原始查询 + 猜词计划 + 扩展片段，总长 ≤36,000 字符。 */
export function buildRerankPrompt(
  query: string,
  candidates: readonly SmartCandidate[],
  options: {
    maxResults?: number;
    budgetChars?: number;
    maxCandidateChars?: number;
    maxCandidates?: number;
    planner?: SmartPlannerOutput;
    today?: string;
  } = {},
): { prompt: string; included: SmartCandidate[] } {
  const maxResults = Math.max(
    1,
    Math.min(Number(options.maxResults) || SMART_MAX_RESULTS, SMART_MAX_RESULTS),
  );
  const planner = options.planner;
  const sessionIndex = new Map<string, number>();
  for (const candidate of candidates) {
    if (!candidate.sessionId || sessionIndex.has(candidate.sessionId)) continue;
    sessionIndex.set(candidate.sessionId, sessionIndex.size + 1);
  }
  const headerLines = [
    "你是历史会话检索结果精筛器，只判断候选片段与用户查询的相关性，不回答用户问题。",
    "只输出一个严格 JSON 对象，不要 Markdown、解释或代码块。",
    'JSON 结构：{"results":[{"id":1,"reason":"简短理由"}]}',
    `要求：只从给定候选编号中选择真正能回答或直接提供答案证据的片段，最多 ${maxResults} 条；按相关性从高到低排序；没有相关片段时 results 输出 []；reason 不超过 24 字。评分标准：直接给出问题所需事实/结论 > 给出关键线索/上下文但未直接回答 > 仅同主题；若用户有多个子问题，优先覆盖更多子问题且事实更具体的片段。`,
    "候选片段已按会话分组并按时间/角色排列；同一会话的相邻片段请结合上下文判断。",
    `当前日期：${options.today || localDateString()}`,
    `用户原始查询：${collapse(query, 600)}`,
    planner?.intent ? `检索意图：${collapse(planner.intent, 120)}` : "",
    planner?.mustGuess?.length ? `必须覆盖：${planner.mustGuess.join("、")}` : "",
    planner?.synonymGuess?.length ? `同义/别名：${planner.synonymGuess.join("、")}` : "",
    planner?.altQueries?.length
      ? `改写方向：${planner.altQueries.map((item) => collapse(item, 60)).join(" ｜ ")}`
      : "",
    planner?.hypothetical
      ? `假想原文提示（仅辅助理解，不可当作事实）：${collapse(planner.hypothetical, 120)}`
      : "",
  ].filter(Boolean);
  return buildCandidateListPrompt(headerLines, candidates, {
    budgetChars: Math.max(
      1200,
      Math.min(Number(options.budgetChars) || SMART_FINE_PROMPT_BUDGET, SMART_FINE_PROMPT_BUDGET),
    ),
    maxCandidateChars: Math.max(
      40,
      Math.min(
        Number(options.maxCandidateChars) || SMART_DETAIL_CANDIDATE_CHARS,
        SMART_DETAIL_CANDIDATE_CHARS,
      ),
    ),
    maxItems: Math.min(
      options.maxCandidates ?? candidates.length,
      SMART_DETAIL_CANDIDATE_LIMIT,
    ),
    sessionIndex,
  });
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
      // 精筛编号只认 1-based 候选序号；segmentId 不是序号，不能当成 id 别名。
      rawIndex = entry.id ?? entry.index;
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
export function normalizeSmartCandidates(
  value: unknown,
  maxCount = SMART_CANDIDATE_LIMIT,
): SmartCandidate[] {
  if (!Array.isArray(value)) return [];
  const candidates: SmartCandidate[] = [];
  const cap = Math.max(1, Math.min(Number(maxCount) || SMART_CANDIDATE_LIMIT, SMART_CANDIDATE_LIMIT));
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
    if (candidates.length >= cap) break;
  }
  return candidates;
}

/** 归一化 sidecar 返回的命中词/命中组，防止异常数据进入 RPC 输出。 */
export function normalizeHitTerms(value: unknown, maxTerms = 48): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const term = collapse(raw, 64).trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

export function normalizeHitGroups(
  value: unknown,
  maxGroups = 8,
  maxTermsPerGroup = 32,
): SmartHitGroup[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const groups: SmartHitGroup[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const name = collapse(record.name, 32).trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const terms = normalizeHitTerms(record.terms, maxTermsPerGroup);
    if (!terms.length) continue;
    groups.push({ name, terms });
    if (groups.length >= maxGroups) break;
  }
  return groups;
}

function smartRoleOrder(kind: string): number {
  switch (kind) {
    case "user":
      return 0;
    case "assistant":
      return 1;
    case "system":
      return 2;
    case "synthetic":
      return 3;
    case "compaction":
      return 4;
    case "tool":
      return 5;
    case "reasoning":
      return 6;
    default:
      return 9;
  }
}

/**
 * 从宽召回候选里按会话置信度分配精读名额（前 2 个会话 4 条、随后 4 个会话 2 条、其余 1 条），
 * 再按会话置信顺序、会话内按时间/角色排列，供精筛按会话上下文阅读。
 */
export function selectSmartFinalists(
  candidates: readonly SmartCandidate[],
  limit = SMART_DETAIL_CANDIDATE_LIMIT,
): SmartCandidate[] {
  const cap = Math.max(
    1,
    Math.min(
      Number(limit) || SMART_DETAIL_CANDIDATE_LIMIT,
      SMART_DETAIL_CANDIDATE_LIMIT,
    ),
  );
  const sessions: { sessionId: string; items: SmartCandidate[] }[] = [];
  const bySession = new Map<string, number>();
  for (const candidate of candidates) {
    const key = candidate.sessionId || `segment:${candidate.segmentId}`;
    let index = bySession.get(key);
    if (index === undefined) {
      index = sessions.length;
      bySession.set(key, index);
      sessions.push({ sessionId: key, items: [] });
    }
    sessions[index].items.push(candidate);
  }
  if (!sessions.length) return [];

  const chosen: SmartCandidate[][] = sessions.map(() => []);
  let total = 0;
  for (let index = 0; index < sessions.length && total < cap; index += 1) {
    const quota =
      index < SMART_DETAIL_TIER1_SESSIONS
        ? SMART_DETAIL_SESSION_CAP
        : index < SMART_DETAIL_TIER1_SESSIONS + SMART_DETAIL_TIER2_SESSIONS
          ? 2
          : 1;
    const take = Math.min(quota, sessions[index].items.length);
    for (let offset = 0; offset < take && total < cap; offset += 1) {
      chosen[index].push(sessions[index].items[offset]);
      total += 1;
    }
  }
  // 会话数不多时用第二轮补满，但单个会话仍不超过宽召回上限。
  if (total < cap) {
    let progressed = true;
    while (total < cap && progressed) {
      progressed = false;
      for (let index = 0; index < sessions.length && total < cap; index += 1) {
        const items = sessions[index].items;
        const count = chosen[index].length;
        if (count < items.length && count < SMART_DETAIL_SESSION_CAP) {
          chosen[index].push(items[count]);
          total += 1;
          progressed = true;
        }
      }
    }
  }
  const ordered: SmartCandidate[] = [];
  for (let index = 0; index < sessions.length; index += 1) {
    const list = chosen[index];
    if (!list.length) continue;
    list.sort(
      (a, b) =>
        a.ts - b.ts ||
        smartRoleOrder(a.kind) - smartRoleOrder(b.kind) ||
        a.segmentId - b.segmentId,
    );
    ordered.push(...list);
  }
  return ordered.slice(0, cap);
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

function planExcerptTerms(plan: SmartPlan): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const groupTerms = (plan.groups ?? []).flatMap((group) => group.terms);
  for (const term of [...plan.terms, ...plan.lanes.flatMap((lane) => lane.terms), ...groupTerms]) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= 48) break;
  }
  return terms;
}

function fallbackItems(
  pool: readonly SmartCandidate[],
  params: NormalizedSmartInput,
): SmartSearchOutput["items"] {
  return pool
    .slice(params.offset, params.offset + params.limit)
    .slice(0, SMART_MAX_RESULTS)
    .map((candidate, index) => toSmartItem(candidate, "", index + 1));
}

/**
 * 智能搜索编排（最多 2 次模型调用）：
 * 模型猜词（查询理解）→ 本地索引校验/分组加权 RRF 宽召回（≤96 条短片段，
 * 原查询锚点权重 2.0）→ 本地扩段（≤24 条 × ≤1200 字）→ 模型精筛。
 *
 * 硬上限：最多 2 次模型调用；猜词 prompt ≤2,000 字符、精筛 ≤36,000 字符、
 * 单查询累计 prompt ≤45,000 字符；失败显式降级/报错。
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
      hitTerms: [],
      hitGroups: [],
      candidates: 0,
      modelUsed: { providerID: "", id: "", name: "未调用模型" },
      degraded: false,
      reason: "查询为空",
      items: [],
    };
  }
  if (signal?.aborted) throw new SmartSearchError("aborted", "请求已取消");
  // 请求开始时计算一次本地日期，猜词与精筛共用，避免跨请求/UTC 日界线不一致。
  const today = localDateString(deps.now ? deps.now() : new Date());

  let model: SmartModelUsed;
  try {
    model = await deps.resolveModel(params.model);
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    if (error instanceof SmartSearchError) throw error;
    throw new SmartSearchError("model_unavailable", errorMessageOf(error));
  }

  const modelKey = `${model.providerID}/${model.id}#${model.variant ?? ""}`;
  const readRevision = async (): Promise<string> => {
    if (!deps.getRevision) return "";
    try {
      return String(await deps.getRevision());
    } catch (error) {
      if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
      if (error instanceof SmartSearchError) throw error;
      throw new SmartSearchError("index_error", errorMessageOf(error));
    }
  };
  const revision = await readRevision();
  const resultKey = [
    ...(deps.getRevision ? [revision] : []),
    modelKey,
    params.query,
    params.limit,
    params.offset,
    params.includeReasoning ? 1 : 0,
    params.includeTools ? 1 : 0,
  ].join("|");
  const cached = deps.resultCache.get(resultKey);
  if (cached) return cached;
  const cacheIfCurrent = async (value: SmartSearchOutput): Promise<void> => {
    if (!deps.getRevision) {
      deps.resultCache.set(resultKey, value);
      return;
    }
    try {
      const latest = await readRevision();
      if (latest === revision) deps.resultCache.set(resultKey, value);
    } catch {
      // 代次读取失败时宁可不缓存，避免写入陈旧/无代次结果。
    }
  };

  const localPlan = buildLocalPlan(params.query);
  if (params.offset >= SMART_MAX_RESULTS) {
    const outOfRange: SmartSearchOutput = {
      mode: "smart",
      query: params.query,
      terms: localPlan.terms,
      rewritten: [],
      hitTerms: [],
      hitGroups: [],
      candidates: 0,
      modelUsed: model,
      degraded: false,
      reason: `结果最多返回 ${SMART_MAX_RESULTS} 条，offset 已超出范围`,
      items: [],
    };
    await cacheIfCurrent(outOfRange);
    return outOfRange;
  }

  let plan: SmartPlan = localPlan;
  let degraded = false;
  let reason = "";
  let plannerPromptChars = 0;
  try {
    const plannerPrompt = buildPlannerPrompt(params.query, today);
    plannerPromptChars = plannerPrompt.length;
    const raw = await deps.generateText(
      model,
      plannerPrompt,
      SMART_PLANNER_TIMEOUT_MS,
      signal,
    );
    const planner = parsePlannerResponse(raw);
    plan = buildPlannedSearchPlan(localPlan, planner);
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    degraded = true;
    reason = `AI 猜词失败，已回退本地拆词：${errorMessageOf(error)}`;
  }

  let workerResult: SmartCandidateResult;
  try {
    workerResult = await deps.fetchCandidates(plan, params, signal);
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    if (error instanceof SmartSearchError) throw error;
    throw new SmartSearchError("index_error", errorMessageOf(error));
  }

  const broad = normalizeSmartCandidates(workerResult?.candidates, SMART_CANDIDATE_LIMIT);
  const hitTerms = normalizeHitTerms(workerResult?.hitTerms);
  const hitGroups = normalizeHitGroups(workerResult?.hitGroups);
  const matched = Number(workerResult?.matched) || broad.length;
  const base: SmartSearchOutput = {
    mode: "smart",
    query: params.query,
    terms: localPlan.terms,
    rewritten: plan.planner?.altQueries ?? [],
    hitTerms,
    hitGroups,
    candidates: matched,
    modelUsed: model,
    degraded,
    reason,
    items: [],
  };
  const emitStage = (
    stage: Omit<SmartStageMetrics, "plannerPromptChars">,
  ): void => {
    deps.onStage?.({ plannerPromptChars, ...stage });
  };
  if (!broad.length) {
    const emptyResult: SmartSearchOutput = {
      ...base,
      reason: reason
        ? `${reason}；本地索引没有命中这些关键词`
        : "本地索引没有命中这些关键词",
    };
    emitStage({
      broad: 0,
      finalists: 0,
      expanded: 0,
      included: 0,
      picks: 0,
      finePromptChars: 0,
      degraded,
    });
    if (!degraded) await cacheIfCurrent(emptyResult);
    return emptyResult;
  }

  const desired = Math.max(1, Math.min(params.limit + params.offset, SMART_MAX_RESULTS));
  const finalists = selectSmartFinalists(broad, SMART_DETAIL_CANDIDATE_LIMIT);

  let expanded = finalists;
  if (deps.expandCandidates) {
    try {
      const expandResult = await deps.expandCandidates(
        finalists,
        plan,
        params,
        signal,
        hitTerms,
      );
      const expandedCandidates = normalizeSmartCandidates(
        expandResult?.candidates,
        SMART_DETAIL_CANDIDATE_LIMIT,
      );
      if (expandedCandidates.length) expanded = expandedCandidates;
    } catch (error) {
      if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
      degraded = true;
      const detail = `AI 精读扩段失败，已用短候选继续精筛：${errorMessageOf(error)}`;
      reason = reason ? `${reason}；${detail}` : detail;
    }
  }

  const { prompt: finePrompt, included } = buildRerankPrompt(params.query, expanded, {
    maxResults: desired,
    budgetChars: SMART_FINE_PROMPT_BUDGET,
    planner: plan.planner,
    today,
  });
  const finePromptChars = finePrompt.length;

  try {
    const raw = await deps.generateText(model, finePrompt, SMART_FINE_TIMEOUT_MS, signal);
    const picks = parseRerankResponse(raw, included.length, desired);
    const items = picks
      .slice(params.offset, params.offset + params.limit)
      .map((pick, index) =>
        toSmartItem(included[pick.index - 1], pick.reason, index + 1),
      );
    const fineReason = picks.length === 0 ? "AI 判断候选片段均不相关" : "";
    const output: SmartSearchOutput = {
      ...base,
      items,
      degraded,
      reason: [reason, fineReason].filter(Boolean).join("；"),
    };
    emitStage({
      broad: broad.length,
      finalists: finalists.length,
      expanded: expanded.length,
      included: included.length,
      picks: picks.length,
      finePromptChars,
      degraded,
    });
    if (!degraded) await cacheIfCurrent(output);
    return output;
  } catch (error) {
    if (isAbortLike(error, signal)) throw new SmartSearchError("aborted", "请求已取消");
    degraded = true;
    const detail = `AI 精筛失败，以下为本地候选：${errorMessageOf(error)}`;
    reason = reason ? `${reason}；${detail}` : detail;
    emitStage({
      broad: broad.length,
      finalists: finalists.length,
      expanded: expanded.length,
      included: included.length,
      picks: 0,
      finePromptChars,
      degraded,
    });
    return {
      ...base,
      items: fallbackItems(expanded, params),
      degraded: true,
      reason,
    };
  }
}

/** 把候选片段转换成最终 SearchItem（带精筛理由）。 */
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

export { planExcerptTerms };
