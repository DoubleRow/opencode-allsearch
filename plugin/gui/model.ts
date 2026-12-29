/**
 * Psychoscript GUI 纯逻辑：筛选、选择、摘要/原文折叠、回放分页与高亮。
 *
 * 不依赖宿主 API，node:test 可直接做类型剥离后引用；GUI 文件夹自包含，
 * 避免运行时跨出 plugin.toml 所在目录导入。
 */

export interface SearchItem {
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
  /** 智能模糊搜索精筛理由（仅 smartSearch 返回）。 */
  reason?: string;
}

export interface SearchResult {
  mode: string;
  query: string;
  terms: string[];
  candidates: number;
  items: SearchItem[];
}

export type SearchMode = "exact" | "smart";

export interface SmartModelInfo {
  providerID: string;
  id: string;
  name: string;
  variant?: string;
}

export interface SmartHitGroup {
  name: string;
  terms: string[];
}

export interface SmartSearchResult {
  mode: string;
  query: string;
  terms: string[];
  rewritten: string[];
  hitTerms: string[];
  hitGroups: SmartHitGroup[];
  candidates: number;
  modelUsed: SmartModelInfo;
  degraded: boolean;
  reason: string;
  items: SearchItem[];
}

export interface CatalogModel {
  providerId: string;
  modelId: string;
  name: string;
  providerName?: string;
}

export interface ComposerModel {
  providerId: string;
  modelId: string;
  name?: string;
  variant?: string;
}

export interface SmartModelChoice {
  source: "fixed" | "composer" | "default";
  /** 写入 ui.select 的值：固定模型为编码串，否则空串（跟随）。 */
  choiceValue: string;
  /** 发给 smartSearch 的模型；null 时服务端回退宿主默认模型。 */
  request: { providerID: string; id: string } | null;
  /** 界面展示用的生效模型名。 */
  label: string;
}

export interface SmartModelChrome {
  value: string;
  options: { value: string; label: string }[];
  effectiveLabel: string;
}

export function encodeModelChoice(model: { providerID: string; id: string }): string {
  const providerID = String(model.providerID ?? "").trim();
  const id = String(model.id ?? "").trim();
  if (!providerID || !id) return "";
  return `${providerID}/${id}`;
}

export function parseModelChoice(value: string): { providerID: string; id: string } | null {
  const text = String(value ?? "").trim();
  const slash = text.indexOf("/");
  if (slash <= 0 || slash >= text.length - 1) return null;
  const providerID = text.slice(0, slash).trim();
  const id = text.slice(slash + 1).trim();
  if (!providerID || !id) return null;
  return { providerID, id };
}

function catalogModelLabel(entry: CatalogModel): string {
  const provider = entry.providerName || entry.providerId || "";
  return provider ? `${entry.name || entry.modelId} · ${provider}` : entry.name || entry.modelId;
}

/** 模型优先级：固定覆盖 > 当前会话 composer 模型 > 宿主默认（request 为 null）。 */
export function resolveSmartModelChoice(
  storedChoice: string,
  composer: ComposerModel | null,
  catalog: readonly CatalogModel[],
): SmartModelChoice {
  const fixed = parseModelChoice(storedChoice);
  if (fixed) {
    const match = catalog.find(
      (entry) => entry.providerId === fixed.providerID && entry.modelId === fixed.id,
    );
    return {
      source: "fixed",
      choiceValue: encodeModelChoice(fixed),
      request: fixed,
      label: match ? catalogModelLabel(match) : `${fixed.providerID}/${fixed.id}`,
    };
  }
  if (composer && composer.providerId && composer.modelId) {
    const request = { providerID: composer.providerId, id: composer.modelId };
    const match = catalog.find(
      (entry) => entry.providerId === request.providerID && entry.modelId === request.id,
    );
    const fallbackName =
      composer.name || `${composer.providerId}/${composer.modelId}`;
    return {
      source: "composer",
      choiceValue: "",
      request,
      label: match ? catalogModelLabel(match) : fallbackName,
    };
  }
  return {
    source: "default",
    choiceValue: "",
    request: null,
    label: "宿主默认模型",
  };
}

/** 设置页与浮层共用的模型下拉选项；首项固定为跟随当前会话模型。 */
export function buildModelOptions(
  catalog: readonly CatalogModel[],
  storedChoice = "",
): { value: string; label: string }[] {
  const options = [{ value: "", label: "跟随当前会话模型（自动）" }];
  const seen = new Set<string>([""]);
  for (const entry of catalog) {
    const value = encodeModelChoice({ providerID: entry.providerId, id: entry.modelId });
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: catalogModelLabel(entry) });
  }
  const fixed = parseModelChoice(storedChoice);
  if (fixed) {
    const value = encodeModelChoice(fixed);
    if (!seen.has(value)) {
      seen.add(value);
      options.push({ value, label: `${fixed.providerID}/${fixed.id}（已保存）` });
    }
  }
  return options;
}

/** 用实际返回的 modelUsed 与模型目录生成展示名。 */
export function smartModelUsedLabel(
  modelUsed: SmartModelInfo | null | undefined,
  catalog: readonly CatalogModel[],
): string {
  if (!modelUsed || !modelUsed.providerID || !modelUsed.id) return "";
  const match = catalog.find(
    (entry) =>
      entry.providerId === modelUsed.providerID && entry.modelId === modelUsed.id,
  );
  if (match) return catalogModelLabel(match);
  const name = String(modelUsed.name ?? "").trim();
  if (name && name !== `${modelUsed.providerID}/${modelUsed.id}`) return name;
  return `${modelUsed.providerID}/${modelUsed.id}`;
}

export function effectiveSearchTerms(
  mode: SearchMode,
  smartTerms: readonly string[],
  query: string,
  smartHitTerms: readonly string[] = [],
): string[] {
  if (mode === "smart") {
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const term of [...smartTerms, ...smartHitTerms]) {
      const value = String(term ?? "").trim();
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(value);
    }
    if (merged.length) return merged;
  }
  return termsOf(query);
}

export interface ReadResult {
  segmentId: number;
  messageId: string;
  sessionId: string;
  kind: string;
  ts: number;
  messageType: string;
  title: string;
  directory: string;
  text: string;
}

export interface SummaryResult {
  source: string;
  project: string;
  doing: string;
  solved: string;
  sessionCount: number;
  lastActive: number;
}

export interface StreamItem {
  segmentId: number;
  messageId: string;
  kind: string;
  ts: number;
  text: string;
  truncated: boolean;
  length: number;
}

export interface StreamResult {
  sessionId: string;
  title: string;
  directory: string;
  total: number;
  anchorIndex: number;
  offset: number;
  hasMore: boolean;
  items: StreamItem[];
}

export interface StatusResult {
  ready: boolean;
  reason: string;
  indexedSessions: number;
  indexedMessages: number;
  indexedSegments: number;
  error: string;
}

export type OverlayFilter = "all" | "assistant" | "tool" | "reasoning" | "user";

export interface FilterOption {
  id: OverlayFilter;
  label: string;
}

export const FILTERS: readonly FilterOption[] = [
  { id: "all", label: "全部" },
  { id: "assistant", label: "回答" },
  { id: "tool", label: "工具" },
  { id: "reasoning", label: "思考" },
  { id: "user", label: "提问" },
];

export const SEARCH_LIMIT = 100;
/** 大模型模糊搜索返回上限（服务端精筛最多 20 条）。 */
export const SMART_SEARCH_LIMIT = 20;
/** 搜索列表只给首屏若干条读正文生成 snippet（冷盘随机读 100 条会让首屏等数秒）；其余选中时由详情 read 补。 */
export const SEARCH_SNIPPET_LIMIT = 10;
export const SEARCH_DEBOUNCE_MS = 120;
export const PREVIEW_LINES = 20;
export const DISPLAY_CHARS = 2000;
export const STREAM_PAGE = 40;
/** 回放长文本每次渲染的最大显示行数（按换行与超长行分块后的段数计）。 */
export const STREAM_LINE_PAGE = 120;
/** 单条超长行拆成不超过该字符数的段，避免单节点过大。 */
export const STREAM_CHUNK_CHARS = 2000;
/** 结果列表行高估算（virtualList 需要估计值，同时用于计算列表可见高度）。 */
export const RESULT_ROW_HEIGHT = 48;
export const PREVIEW_TITLEBAR_H = 44;
export const PREVIEW_FILTER_ROW_H = 40;
export const PREVIEW_FILTER_WRAP_H = 74;
/** 智能模糊模式额外模型选择栏高度。 */
export const PREVIEW_SMART_BAR_H = 34;
/** 智能模糊结果元信息行（检索词/命中/模型/降级原因）高度估算。 */
export const PREVIEW_SMART_META_H = 80;
export const PREVIEW_FOOTER_H = 30;
export const PREVIEW_DIVIDERS_H = 3;

export function filterLabel(filter: OverlayFilter): string {
  return FILTERS.find((option) => option.id === filter)?.label ?? "全部";
}

export function filterItems(
  items: readonly SearchItem[],
  filter: OverlayFilter,
): SearchItem[] {
  if (filter === "all") return items.slice();
  return items.filter((item) => item.kind === filter);
}

export function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  const value = Math.trunc(Number(index) || 0);
  if (value < 0) return 0;
  if (value >= count) return count - 1;
  return value;
}

/** 在 [0, count-1] 上移动，到边界停住；空列表返回 0。 */
export function stepIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  const step = Math.trunc(Number(delta) || 0);
  const current = clampIndex(index, count);
  return Math.max(0, Math.min(current + step, count - 1));
}

export interface Selection {
  query: string;
  hits: SearchItem[];
  at: number;
  index: number;
  /** 高亮词：智能模糊模式为本地拆出的检索词，而不是整句自然语言。 */
  terms?: string[];
}

/** 同会话的命中一起带上，供详情栏上一条/下一条。 */
export function selectionFor(
  query: string,
  hit: SearchItem,
  at = Date.now(),
  related?: readonly SearchItem[],
  terms?: readonly string[],
): Selection {
  const hits: SearchItem[] = [];
  const sameSession = (related ?? []).filter((entry) => entry.sessionId === hit.sessionId);
  for (const entry of sameSession.length ? sameSession : [hit]) {
    if (!hits.some((existing) => existing.segmentId === entry.segmentId)) hits.push(entry);
  }
  let index = hits.findIndex((entry) => entry.segmentId === hit.segmentId);
  if (index < 0) {
    hits.unshift(hit);
    index = 0;
  }
  const selection: Selection = { query, hits: [...hits], at, index };
  if (terms && terms.length) selection.terms = [...terms];
  return selection;
}

export function selectionHit(selection: Selection | null): SearchItem | undefined {
  if (!selection || !selection.hits.length) return undefined;
  return selection.hits[clampIndex(selection.index, selection.hits.length)];
}

export function termsOf(query: string | undefined): string[] {
  return String(query ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function collapseLines(
  text: string,
  expanded: boolean,
  limit = PREVIEW_LINES,
): { total: number; visible: string[]; canExpand: boolean; hidden: number } {
  const lines = String(text ?? "").split("\n");
  const total = lines.length;
  const visible = expanded ? lines : lines.slice(0, limit);
  return {
    total,
    visible,
    canExpand: total > limit,
    hidden: Math.max(0, total - limit),
  };
}

export function previewText(text: string, limit = DISPLAY_CHARS): { text: string; clipped: boolean } {
  const value = String(text ?? "");
  const size = Math.max(1, Number(limit) || DISPLAY_CHARS);
  if (value.length <= size) return { text: value, clipped: false };
  return { text: value.slice(0, size), clipped: true };
}

export function nextOffset(
  offset: number,
  length: number,
  direction: "before" | "after",
): number {
  const start = Math.max(0, Number(offset) || 0);
  const count = Math.max(0, Number(length) || 0);
  return direction === "before" ? Math.max(0, start - count) : start + count;
}

/** 合并回放分页：按 segmentId 去重，按 (ts, segmentId) 升序。 */
export function mergeStreamItems(
  previous: readonly StreamItem[],
  incoming: readonly StreamItem[],
): StreamItem[] {
  const byId = new Map<number, StreamItem>();
  for (const item of previous) byId.set(item.segmentId, item);
  for (const item of incoming) byId.set(item.segmentId, item);
  return [...byId.values()].sort((a, b) => a.ts - b.ts || a.segmentId - b.segmentId);
}

const KIND_LABELS: Record<string, string> = {
  user: "用户输入",
  assistant: "助手回复",
  reasoning: "思考过程",
  tool: "工具输出",
  system: "系统注入",
  synthetic: "合成消息",
  compaction: "压缩摘要",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] || kind || "消息";
}

const ROLE_LABELS: Record<string, string> = {
  user: "用户",
  assistant: "助手",
  reasoning: "思考",
  tool: "工具",
  system: "系统",
  synthetic: "合成",
  compaction: "摘要",
};

export function roleLabel(kind: string): string {
  return ROLE_LABELS[kind] || kind || "消息";
}

export function sourceLabel(source: string): string {
  if (source === "llm") return "LLM";
  if (source === "memory") return "记忆";
  return "自动";
}

export function projectName(directory: string): string {
  const value = String(directory ?? "").trim().replace(/[\\/]+$/, "");
  if (!value) return "(未知项目)";
  const parts = value.split(/[\\/]/);
  return parts[parts.length - 1] || "(未知项目)";
}

export function formatWhen(ts: number): string {
  if (!ts) return "";
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface HighlightPart {
  text: string;
  hit: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 与旧 GUI/TUI 相同语义的高亮切分：去重、长词优先、大小写不敏感。 */
export function highlightParts(text: string, terms: readonly string[]): HighlightPart[] {
  const source = String(text ?? "");
  const words = [...new Set(terms.map((term) => term.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (!words.length) return [{ text: source, hit: false }];

  const pattern = new RegExp(words.map(escapeRegExp).join("|"), "gi");
  const parts: HighlightPart[] = [];
  let last = 0;
  for (const match of source.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ text: source.slice(last, at), hit: false });
    parts.push({ text: match[0], hit: true });
    last = at + match[0].length;
  }
  if (last < source.length) parts.push({ text: source.slice(last), hit: false });
  return parts.length ? parts : [{ text: source, hit: false }];
}

export interface OverlayLayoutInput {
  viewportWidth: number;
  viewportHeight: number;
  /** 侧栏宽度；面板未显示时传 0。 */
  panelWidth?: number;
  /** 智能模糊模式：额外模型选择栏。 */
  smart?: boolean;
  /** 智能模糊结果元信息行（检索词/模型/降级说明）。 */
  smartMeta?: boolean;
}

export interface OverlayLayout {
  viewportWidth: number;
  viewportHeight: number;
  panelWidth: number;
  cardLeft: number;
  cardTop: number;
  cardWidth: number;
  chromeHeight: number;
  filtersWrap: boolean;
  maxCardHeight: number;
  listMaxHeight: number;
}

/** 浮层内部 chrome（顶栏/筛选/底栏/分隔线）的估算高度；无 DOM 测量时的确定性口径。 */
export function overlayChromeHeight(
  cardWidth: number,
  options: { smart?: boolean; smartMeta?: boolean } = {},
): { height: number; filtersWrap: boolean } {
  const filtersWrap = cardWidth < 440;
  const filters = filtersWrap ? PREVIEW_FILTER_WRAP_H : PREVIEW_FILTER_ROW_H;
  const smartExtra = options.smart
    ? PREVIEW_SMART_BAR_H + (options.smartMeta ? PREVIEW_SMART_META_H : 0)
    : 0;
  return {
    filtersWrap,
    height:
      PREVIEW_TITLEBAR_H +
      filters +
      smartExtra +
      PREVIEW_FOOTER_H +
      PREVIEW_DIVIDERS_H +
      8,
  };
}

/**
 * 浮层卡片落位（Psychoscript 没有 DOM 测量，用窗口宽高与右侧面板宽度计算）：
 * 在剩余宽度里居中、最宽 720、右侧避让面板；顶部让位随窗口高度收缩，
 * chrome 高度按卡片宽度是否触发筛选换行计算，列表高度从卡片上限扣除。
 */
export function overlayLayout(input: OverlayLayoutInput): OverlayLayout {
  const viewportWidth = Math.max(320, Math.round(Number(input.viewportWidth) || 0) || 1200);
  const viewportHeight = Math.max(240, Math.round(Number(input.viewportHeight) || 0) || 800);
  const panelWidth = Math.max(
    0,
    Math.min(Math.round(Number(input.panelWidth) || 0), viewportWidth - 240),
  );
  const available = Math.max(160, viewportWidth - panelWidth);
  const maxWidth = 720;
  const gap = 16;
  const cardWidth = Math.max(200, Math.min(maxWidth, available - gap * 2, viewportWidth - 16));
  const centered = Math.round((available - cardWidth) / 2);
  const limit = Math.max(8, available - cardWidth - 8);
  const cardLeft = Math.max(8, Math.min(centered, limit));
  const cardTop = Math.max(12, Math.min(64, Math.round(viewportHeight * 0.08)));
  const chrome = overlayChromeHeight(cardWidth, {
    smart: input.smart === true,
    smartMeta: input.smartMeta === true,
  });
  const maxCardHeight = Math.max(
    180,
    Math.min(760, Math.round(viewportHeight * 0.74), viewportHeight - cardTop - 24),
  );
  const listMaxHeight = Math.max(24, maxCardHeight - chrome.height);
  return {
    viewportWidth,
    viewportHeight,
    panelWidth,
    cardLeft,
    cardTop,
    cardWidth,
    chromeHeight: chrome.height,
    filtersWrap: chrome.filtersWrap,
    maxCardHeight,
    listMaxHeight,
  };
}

/** 将文本按换行拆行，并把超长行切成不超过 maxChars 的段，保证单节点大小有界。 */
const wrapCache = new Map<string, string[]>();
const WRAP_CACHE_LIMIT = 12;

export function wrapLongLines(text: string, maxChars = STREAM_CHUNK_CHARS): string[] {
  const source = String(text ?? "");
  const size = Math.max(1, Math.trunc(Number(maxChars) || STREAM_CHUNK_CHARS));
  const cacheKey = `${size}\u0000${source}`;
  const cached = wrapCache.get(cacheKey);
  if (cached) {
    wrapCache.delete(cacheKey);
    wrapCache.set(cacheKey, cached);
    return cached;
  }
  const lines: string[] = [];
  for (const raw of source.split("\n")) {
    if (!raw) {
      lines.push("");
      continue;
    }
    if (raw.length <= size) {
      lines.push(raw);
      continue;
    }
    for (let index = 0; index < raw.length; index += size) {
      lines.push(raw.slice(index, index + size));
    }
  }
  const result = lines.length ? lines : [""];
  wrapCache.set(cacheKey, result);
  while (wrapCache.size > WRAP_CACHE_LIMIT) {
    const oldest = wrapCache.keys().next().value;
    if (oldest === undefined) break;
    wrapCache.delete(oldest);
  }
  return result;
}

export interface TextPage {
  lines: string[];
  total: number;
  offset: number;
  nextOffset: number;
  hasMore: boolean;
}

/** 回放长文本分页：先拆行/切段，再按 offset+limit 取一段渲染。 */
export function paginateText(
  text: string,
  offset = 0,
  limit = STREAM_LINE_PAGE,
  maxChars = STREAM_CHUNK_CHARS,
): TextPage {
  const all = wrapLongLines(text, maxChars);
  const total = all.length;
  const start = Math.max(0, Math.min(Math.trunc(Number(offset) || 0), total));
  const size = Math.max(1, Math.trunc(Number(limit) || STREAM_LINE_PAGE));
  const lines = all.slice(start, start + size);
  const nextOffset = start + lines.length;
  return { lines, total, offset: start, nextOffset, hasMore: nextOffset < total };
}

/** 分页「加载更多」是否还有后续：offset 是已加载首项下标，loaded 是当前已合并条数。 */
export function hasMoreAfter(offset: number, loaded: number, total: number): boolean {
  const start = Math.max(0, Number(offset) || 0);
  const count = Math.max(0, Number(loaded) || 0);
  const size = Math.max(0, Number(total) || 0);
  return start + count < size;
}

export interface StreamBlock {
  messageId: string;
  items: StreamItem[];
}

/** 相邻且同一 messageId 的片段合成一个消息块（回放按消息展示，不逐条铺卡片）。 */
export function groupStreamItems(items: readonly StreamItem[]): StreamBlock[] {
  const blocks: StreamBlock[] = [];
  for (const item of items) {
    const last = blocks[blocks.length - 1];
    if (last && last.messageId === item.messageId) last.items.push(item);
    else blocks.push({ messageId: item.messageId, items: [item] });
  }
  return blocks;
}

/** 消息块的主角色：用户 > 助手 > 第一条。 */
export function blockKind(block: StreamBlock): string {
  const primary =
    block.items.find((item) => item.kind === "user") ??
    block.items.find((item) => item.kind === "assistant") ??
    block.items[0];
  return primary?.kind ?? "assistant";
}

export function errorText(error: unknown): string {
  if (error === null || error === undefined) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || error.name;
  const record = error as Record<string, unknown>;
  const message = record.message ?? record.reason;
  if (typeof message === "string" && message) return message;
  return String(error);
}
