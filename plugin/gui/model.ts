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
}

export interface SearchResult {
  mode: string;
  query: string;
  terms: string[];
  candidates: number;
  items: SearchItem[];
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
export const SEARCH_DEBOUNCE_MS = 120;
export const PREVIEW_LINES = 20;
export const DISPLAY_CHARS = 2000;
export const STREAM_PAGE = 40;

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
}

/** 同会话的命中一起带上，供详情栏上一条/下一条。 */
export function selectionFor(
  query: string,
  hit: SearchItem,
  at = Date.now(),
  related?: readonly SearchItem[],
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
  return { query, hits: [...hits], at, index };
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

export function errorText(error: unknown): string {
  if (error === null || error === undefined) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || error.name;
  const record = error as Record<string, unknown>;
  const message = record.message ?? record.reason;
  if (typeof message === "string" && message) return message;
  return String(error);
}
