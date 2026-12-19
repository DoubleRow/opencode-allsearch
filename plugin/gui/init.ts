/**
 * OpenCode Fine Search — Psychoscript Desktop GUI（contract 1.22）。
 *
 * 交互沿用旧 SolidJS GUI：
 * - 标题栏「全文」/ 命令面板 / mod+shift+g 打开非模态搜索浮层（主界面不变暗）；
 * - 输入 120ms 防抖搜索；↑↓ / 悬停选中即预览右侧详情栏（120ms 防抖）；
 * - Enter / 点击结果两段式：第一次在右侧展开只读回放（锚定命中），
 *   同一条再按一次才在标签页打开会话并关闭浮层；
 * - Esc / 点击浮层外关闭浮层（遮罩让出详情栏，面板可点击/滚动）；
 * - 详情栏：摘要按会话缓存、原文 20 行折叠/展开、上/下一条、复制原文；
 *   只读回放按消息分组、虚拟列表锚定命中、分页加载更早/更后、思考默认收起。
 *
 * 数据统一经 Server.RpcAsync("opencode-fine.search", …) 调 server 侧索引。
 */

import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

import {
  DISPLAY_CHARS,
  FILTERS,
  PREVIEW_LINES,
  SEARCH_DEBOUNCE_MS,
  SEARCH_LIMIT,
  STREAM_PAGE,
  blockKind,
  clampIndex,
  collapseLines,
  errorText,
  filterItems,
  filterLabel,
  formatWhen,
  groupStreamItems,
  hasMoreAfter,
  highlightParts,
  kindLabel,
  mergeStreamItems,
  nextOffset,
  overlayLayout,
  previewText,
  projectName,
  roleLabel,
  selectionFor,
  selectionHit,
  sourceLabel,
  stepIndex,
  termsOf,
  type OverlayFilter,
  type ReadResult,
  type SearchItem,
  type SearchResult,
  type Selection,
  type StatusResult,
  type StreamBlock,
  type StreamItem,
  type StreamResult,
  type SummaryResult,
} from "./model";

const RPC_ID = "opencode-fine.search";
const SELECT_DEBOUNCE_MS = 120;
const OPEN_FOCUS_MS = 30;
const PANEL_SETTLE_MS = 360;
const RESULT_ROW_HEIGHT = 48;

type LoadState = "idle" | "loading" | "ready" | "error";

interface StreamState {
  sessionId: string;
  anchorSegmentId: number;
  status: LoadState;
  error: string;
  title: string;
  directory: string;
  total: number;
  offset: number;
  hasMore: boolean;
  items: StreamItem[];
  loadingMore: "" | "before" | "after";
  openThink: Set<number>;
  fullText: Map<number, string>;
  loadingText: Set<number>;
  scrollTarget: number | null;
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Servers = ctx.GetService("Servers");
  const Layout = ctx.GetService("Layout");
  const Tabs = ctx.GetService("Tabs");
  const System = ctx.GetService("System");
  const Toast = ctx.GetService("Toast");

  const repaint = ctx.CreateSignal();
  const refresh = () => repaint.Fire();
  const editor = ctx.CreateEditor("");

  const state = {
    open: false,
    query: "",
    filter: "all" as OverlayFilter,
    searchState: "idle" as LoadState,
    searchError: "",
    items: [] as SearchItem[],
    active: 0,

    selection: null as Selection | null,
    selectionHostId: null as string | null,

    summary: null as SummaryResult | null,
    summarySessionId: "",
    summaryState: "idle" as LoadState,
    summaryError: "",

    readText: "",
    readSegmentId: 0,
    readTargetId: 0,
    readState: "idle" as LoadState,
    readError: "",
    expanded: false,

    detailMode: "preview" as "preview" | "stream",
    streamKey: null as string | null,
    stream: null as StreamState | null,
  };

  let searchTimer: number | null = null;
  let selectTimer: number | null = null;
  let focusTimer: number | null = null;
  let panelRefreshTimer: number | null = null;

  let searchSeq = 0;
  let summarySeq = 0;
  let readSeq = 0;
  let streamSeq = 0;

  // ---------- 基础与 RPC ----------

  async function callRpc<T>(method: string, input: Record<string, unknown> = {}): Promise<T> {
    const res = await Server.RpcAsync<T>(RPC_ID, method, input);
    if (!res || !res.ok) {
      const body = res?.json as
        | { message?: unknown; data?: { reason?: unknown; message?: unknown }; error?: unknown }
        | undefined;
      const reason =
        body && typeof body === "object"
          ? body.data?.reason ?? body.data?.message ?? body.message ?? body.error
          : undefined;
      const detail =
        typeof reason === "string" && reason
          ? reason
          : res?.error || `HTTP ${res?.status ?? 0}`;
      throw new Error(String(detail));
    }
    const body = res.json as { output?: T } | T | undefined;
    if (body && typeof body === "object" && !Array.isArray(body) && "output" in body) {
      return (body as { output?: T }).output as T;
    }
    return body as T;
  }

  function compactNodes(items: Array<UiNode | null | undefined | false>): UiNode[] {
    return items.filter((node): node is UiNode => Boolean(node));
  }

  function filteredResults(): SearchItem[] {
    return filterItems(state.items, state.filter);
  }

  function activeItem(): SearchItem | undefined {
    const list = filteredResults();
    if (!list.length) return undefined;
    return list[clampIndex(state.active, list.length)];
  }

  function hitsFor(item: SearchItem): SearchItem[] {
    return filteredResults().filter((entry) => entry.sessionId === item.sessionId);
  }

  function currentHit(): SearchItem | undefined {
    return selectionHit(state.selection);
  }

  function streamKeyFor(hostId: string, segmentId: number): string {
    return `${hostId}:${segmentId}`;
  }

  function clearSearchTimer() {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
  }

  function clearSelectTimer() {
    if (selectTimer !== null) {
      clearTimeout(selectTimer);
      selectTimer = null;
    }
  }

  function clearFocusTimer() {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  }

  function clearPanelRefreshTimer() {
    if (panelRefreshTimer !== null) {
      clearTimeout(panelRefreshTimer);
      panelRefreshTimer = null;
    }
  }

  function focusEditor(selectAll = false) {
    if (!state.open) return;
    editor.Focus();
    if (selectAll && editor.Text().length > 0) editor.SelectAll();
  }

  function clearPreview() {
    clearSelectTimer();
    summarySeq += 1;
    readSeq += 1;
    streamSeq += 1;
    state.selection = null;
    state.selectionHostId = null;
    state.summary = null;
    state.summarySessionId = "";
    state.summaryState = "idle";
    state.summaryError = "";
    state.readText = "";
    state.readSegmentId = 0;
    state.readTargetId = 0;
    state.readState = "idle";
    state.readError = "";
    state.expanded = false;
    state.detailMode = "preview";
    state.streamKey = null;
    state.stream = null;
    refresh();
  }

  // ---------- 浮层开关与聚焦 ----------

  function closeOverlay() {
    if (!state.open) return;
    state.open = false;
    clearSelectTimer();
    clearFocusTimer();
    clearPanelRefreshTimer();
    editor.Blur();
    refresh();
  }

  function scheduleOpenFocus() {
    clearFocusTimer();
    focusTimer = setTimeout(() => {
      focusTimer = null;
      focusEditor(true);
    }, OPEN_FOCUS_MS);
  }

  function ensurePreviewForActive(hostId: string) {
    const item = activeItem();
    if (!item) return;
    const query = state.query.trim();
    const sel = state.selection;
    const current = currentHit();
    if (
      sel &&
      state.selectionHostId === hostId &&
      sel.query === query &&
      current &&
      current.segmentId === item.segmentId
    ) {
      return;
    }
    scheduleSelectForActive();
  }

  function openOverlay() {
    if (state.open) return;
    state.open = true;
    const text = editor.Text();
    state.query = text;
    refresh();
    scheduleOpenFocus();

    const hostId = Sessions.Routed()?.id ?? null;
    const trimmed = text.trim();
    if (!trimmed) {
      if (state.items.length || state.searchState !== "idle" || state.searchError) {
        state.searchState = "idle";
        state.searchError = "";
        state.items = [];
        state.active = 0;
      }
      if (state.selection || state.stream) clearPreview();
      return;
    }

    if (state.searchState === "ready") {
      if (hostId) ensurePreviewForActive(hostId);
      return;
    }
    if (state.searchState === "error") {
      // 错误结果保留给用户重试或改词，不自动重发。
      return;
    }
    if (state.searchState === "idle") {
      scheduleSearch(text);
    }
    // loading 状态：等待进行中的防抖/RPC 完成。
  }

  function toggleOverlay() {
    if (state.open) closeOverlay();
    else openOverlay();
  }

  // ---------- 搜索 ----------

  function scheduleSearch(text: string) {
    state.query = text;
    clearSearchTimer();
    clearSelectTimer();
    const seq = ++searchSeq;
    const trimmed = text.trim();
    if (!trimmed) {
      state.searchState = "idle";
      state.searchError = "";
      state.items = [];
      state.active = 0;
      clearPreview();
      return;
    }
    state.searchState = "loading";
    state.searchError = "";
    refresh();
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void runSearch(trimmed, seq);
    }, SEARCH_DEBOUNCE_MS);
  }

  async function runSearch(text: string, seq: number) {
    try {
      const result = await callRpc<SearchResult>("search", {
        query: text,
        limit: SEARCH_LIMIT,
        includeReasoning: true,
        includeTools: true,
      });
      if (seq !== searchSeq) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("搜索结果格式异常");
      }
      state.items = result.items;
      state.active = 0;
      state.searchState = "ready";
      state.searchError = "";
      if (state.open) {
        const hostId = Sessions.Routed()?.id ?? null;
        const list = filteredResults();
        if (hostId && list.length) {
          scheduleSelectForActive();
        } else if (!list.length) {
          clearPreview();
        }
      }
      refresh();
    } catch (error) {
      if (seq !== searchSeq) return;
      state.items = [];
      state.active = 0;
      state.searchState = "error";
      state.searchError = errorText(error) || "搜索失败";
      clearPreview();
    }
  }

  function retrySearch() {
    const text = state.query.trim();
    if (!text) return;
    clearSearchTimer();
    clearSelectTimer();
    const seq = ++searchSeq;
    state.searchState = "loading";
    state.searchError = "";
    refresh();
    void runSearch(text, seq);
  }

  // ---------- 选中项与详情预览 ----------

  function scheduleSelectForActive() {
    clearSelectTimer();
    const item = activeItem();
    if (!item || !state.open) return;
    const hostId = Sessions.Routed()?.id ?? null;
    if (!hostId) return;
    const query = state.query.trim();
    const hits = hitsFor(item);
    selectTimer = setTimeout(() => {
      selectTimer = null;
      if (!state.open) return;
      const cur = activeItem();
      if (!cur || cur.segmentId !== item.segmentId) return;
      applySelection(cur, query, hits, hostId);
    }, SELECT_DEBOUNCE_MS);
  }

  function applySelection(
    item: SearchItem,
    query: string,
    hits: SearchItem[],
    hostId: string | null,
  ) {
    clearSelectTimer();

    if (hostId) {
      state.selectionHostId = hostId;
      state.selection = selectionFor(query, item, Date.now(), hits);
      ensureDetailPanel(hostId);
    } else {
      state.selectionHostId = null;
      state.selection = selectionFor(query, item, Date.now(), hits);
    }

    state.expanded = false;
    state.detailMode = "preview";
    if (state.streamKey !== null || state.stream !== null) streamSeq += 1;
    state.streamKey = null;
    state.stream = null;

    // 摘要按会话缓存；同一会话内切换命中不重复请求，换会话时旧摘要淡化保留到新结果到达。
    const summaryReady =
      state.summarySessionId === item.sessionId &&
      state.summaryState === "ready" &&
      state.summary !== null;
    if (!summaryReady) {
      state.summarySessionId = item.sessionId;
      state.summaryState = "loading";
      state.summaryError = "";
      const token = ++summarySeq;
      void loadSummary(item, token);
    } else {
      summarySeq += 1;
    }

    // 原文按片段请求；加载新片段期间保留上一份文本并淡化显示，避免闪烁。
    const readReady = state.readState === "ready" && state.readSegmentId === item.segmentId;
    const readInFlight =
      state.readState === "loading" && state.readTargetId === item.segmentId;
    if (readReady) {
      readSeq += 1;
    } else if (!readInFlight) {
      state.readState = "loading";
      state.readError = "";
      state.readTargetId = item.segmentId;
      const token = ++readSeq;
      void loadRead(item, token);
    }

    refresh();
  }

  async function loadSummary(item: SearchItem, token: number) {
    try {
      const result = await callRpc<SummaryResult>("summary", { sessionId: item.sessionId });
      if (token !== summarySeq) return;
      if (!result || typeof result.source !== "string") {
        throw new Error("摘要数据格式异常");
      }
      state.summary = result;
      state.summarySessionId = item.sessionId;
      state.summaryState = "ready";
      state.summaryError = "";
      refresh();
    } catch (error) {
      if (token !== summarySeq) return;
      state.summary = null;
      state.summaryState = "error";
      state.summaryError = errorText(error) || "摘要加载失败";
      refresh();
    }
  }

  async function loadRead(item: SearchItem, token: number) {
    try {
      const result = await callRpc<ReadResult>("read", { segmentId: item.segmentId });
      if (token !== readSeq) return;
      if (!result || typeof result.text !== "string") {
        throw new Error("原文数据格式异常");
      }
      state.readText = result.text;
      state.readSegmentId = item.segmentId;
      state.readTargetId = item.segmentId;
      state.readState = "ready";
      state.readError = "";
      refresh();
    } catch (error) {
      if (token !== readSeq) return;
      state.readText = "";
      state.readSegmentId = item.segmentId;
      state.readTargetId = item.segmentId;
      state.readState = "error";
      state.readError = errorText(error) || "原文加载失败";
      refresh();
    }
  }

  function retrySummary() {
    const item = currentHit();
    if (!item) return;
    const token = ++summarySeq;
    state.summarySessionId = item.sessionId;
    state.summary = null;
    state.summaryState = "loading";
    state.summaryError = "";
    refresh();
    void loadSummary(item, token);
  }

  function retryRead() {
    const item = currentHit();
    if (!item) return;
    const token = ++readSeq;
    state.readTargetId = item.segmentId;
    state.readText = "";
    state.readSegmentId = item.segmentId;
    state.readState = "loading";
    state.readError = "";
    refresh();
    void loadRead(item, token);
  }

  function ensureDetailPanel(hostId: string) {
    if (Layout.PanelState("detail", hostId) === "visible") return;
    Layout.OpenPanel("detail", { sessionId: hostId, mode: "select" });
    task.defer(() => {
      if (state.open) focusEditor(false);
    });
    clearPanelRefreshTimer();
    panelRefreshTimer = setTimeout(() => {
      panelRefreshTimer = null;
      if (state.open) refresh();
    }, PANEL_SETTLE_MS);
  }

  function activateIndex(index: number) {
    const list = filteredResults();
    if (!list.length) return;
    const next = clampIndex(index, list.length);
    if (next === state.active) return;
    state.active = next;
    if (state.open) scheduleSelectForActive();
    refresh();
  }

  function moveActive(delta: number) {
    const list = filteredResults();
    if (!list.length) return;
    const current = clampIndex(state.active, list.length);
    const next = stepIndex(current, delta, list.length);
    if (next === current) return;
    state.active = next;
    if (state.open) scheduleSelectForActive();
    refresh();
  }

  function setFilter(next: OverlayFilter) {
    if (state.filter === next) return;
    state.filter = next;
    state.active = 0;
    clearSelectTimer();
    const list = filteredResults();
    if (!list.length) {
      clearPreview();
    } else if (state.open && Sessions.Routed()) {
      scheduleSelectForActive();
    }
    refresh();
    task.defer(() => {
      if (state.open) focusEditor(false);
    });
  }

  function navigateHit(delta: number) {
    const selection = state.selection;
    if (!selection || selection.hits.length < 2) return;
    const current = clampIndex(selection.index, selection.hits.length);
    const next = clampIndex(current + delta, selection.hits.length);
    if (next === current) return;
    const hit = selection.hits[next];
    const list = filteredResults();
    const listIndex = list.findIndex((entry) => entry.segmentId === hit.segmentId);
    if (listIndex >= 0) state.active = listIndex;
    applySelection(hit, selection.query, selection.hits, state.selectionHostId);
  }

  function toggleExpanded() {
    state.expanded = !state.expanded;
    refresh();
  }

  // ---------- 打开会话 ----------

  function serverForSession(sessionId: string): string | undefined {
    const tab = Tabs.List().find((entry) => entry.sessionId === sessionId);
    if (tab?.server) return tab.server;
    const direct = Sessions.Get(sessionId);
    if (direct?.serverId) return direct.serverId;
    const open = Sessions.Open().find((entry) => entry.id === sessionId);
    if (open?.serverId) return open.serverId;
    for (const info of Servers.List()) {
      const found = Sessions.Get(sessionId, info.key);
      if (found?.serverId) return found.serverId;
    }
    const local = Servers.List().find((entry) => entry.isLocal)?.key;
    if (local) return local;
    return Sessions.Routed()?.serverId ?? undefined;
  }

  function openSession(item: SearchItem, closeOverlayAfter: boolean) {
    try {
      const server = serverForSession(item.sessionId);
      const spec: { sessionId: string; focus: boolean; server?: string } = {
        sessionId: item.sessionId,
        focus: true,
      };
      if (server) spec.server = server;
      const tabId = Tabs.Open(spec);
      if (!tabId) throw new Error("未找到可打开的会话");
      if (closeOverlayAfter) closeOverlay();
    } catch (error) {
      Toast.Error("无法打开会话", errorText(error) || "未知错误");
    }
  }

  // ---------- 只读回放 ----------

  function createStreamState(sessionId: string, anchorSegmentId: number): StreamState {
    return {
      sessionId,
      anchorSegmentId,
      status: "loading",
      error: "",
      title: "",
      directory: "",
      total: 0,
      offset: 0,
      hasMore: false,
      items: [],
      loadingMore: "",
      openThink: new Set<number>(),
      fullText: new Map<number, string>(),
      loadingText: new Set<number>(),
      scrollTarget: null,
    };
  }

  function startStream(sessionId: string, anchorSegmentId: number, key: string | null) {
    state.streamKey = key;
    state.detailMode = "stream";
    const stream = createStreamState(sessionId, anchorSegmentId);
    state.stream = stream;
    const token = ++streamSeq;
    refresh();
    void requestStreamInitial(stream, token);
  }

  async function requestStreamInitial(stream: StreamState, token: number) {
    try {
      const result = await callRpc<StreamResult>("stream", {
        sessionId: stream.sessionId,
        anchorSegmentId: stream.anchorSegmentId,
        limit: STREAM_PAGE,
      });
      if (token !== streamSeq || state.stream !== stream) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("回放数据格式异常");
      }
      stream.title = result.title || "";
      stream.directory = result.directory || "";
      stream.total = Number(result.total) || 0;
      stream.offset = Number(result.offset) || 0;
      stream.items = result.items;
      stream.hasMore = result.hasMore === true;
      stream.status = "ready";
      const blocks = groupStreamItems(result.items);
      const anchorBlock = blocks.findIndex((block) =>
        block.items.some((item) => item.segmentId === stream.anchorSegmentId),
      );
      // 虚拟列表第一行是「加载更早」工具条，消息块从下标 1 开始。
      stream.scrollTarget = anchorBlock >= 0 ? anchorBlock + 1 : null;
      refresh();
    } catch (error) {
      if (token !== streamSeq || state.stream !== stream) return;
      stream.status = "error";
      stream.error = errorText(error) || "回放加载失败";
      refresh();
    }
  }

  function reloadStream() {
    const stream = state.stream;
    if (!stream) return;
    startStream(stream.sessionId, stream.anchorSegmentId, state.streamKey);
  }

  function backToPreview() {
    if (state.detailMode !== "stream" && !state.stream) return;
    streamSeq += 1;
    state.streamKey = null;
    state.detailMode = "preview";
    state.stream = null;
    refresh();
  }

  async function loadStreamMore(direction: "before" | "after") {
    const stream = state.stream;
    if (!stream || stream.status !== "ready" || stream.loadingMore) return;
    if (direction === "before" && stream.offset <= 0) return;
    if (direction === "after" && !stream.hasMore) return;

    const target =
      direction === "before"
        ? nextOffset(stream.offset, STREAM_PAGE, "before")
        : nextOffset(stream.offset, stream.items.length, "after");
    if (direction === "before" && target >= stream.offset) return;

    const token = streamSeq;
    stream.loadingMore = direction;
    stream.error = "";
    refresh();
    try {
      const result = await callRpc<StreamResult>("stream", {
        sessionId: stream.sessionId,
        offset: target,
        limit: STREAM_PAGE,
      });
      if (token !== streamSeq || state.stream !== stream) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("回放分页格式异常");
      }
      stream.items = mergeStreamItems(stream.items, result.items);
      stream.total = Number(result.total) || stream.total;
      if (direction === "before") {
        stream.offset = Number.isFinite(Number(result.offset))
          ? Math.max(0, Number(result.offset))
          : target;
      }
      stream.hasMore = hasMoreAfter(stream.offset, stream.items.length, stream.total);
      stream.loadingMore = "";
      refresh();
    } catch (error) {
      if (token !== streamSeq || state.stream !== stream) return;
      stream.loadingMore = "";
      stream.error = errorText(error) || "分页加载失败";
      refresh();
    }
  }

  async function toggleStreamText(item: StreamItem) {
    const stream = state.stream;
    if (!stream) return;
    if (stream.fullText.has(item.segmentId)) {
      stream.fullText.delete(item.segmentId);
      refresh();
      return;
    }
    if (!item.truncated && item.text.length >= item.length) {
      stream.fullText.set(item.segmentId, item.text);
      refresh();
      return;
    }
    if (stream.loadingText.has(item.segmentId)) return;

    const token = streamSeq;
    stream.loadingText.add(item.segmentId);
    refresh();
    try {
      const result = await callRpc<ReadResult>("read", { segmentId: item.segmentId });
      if (token !== streamSeq || state.stream !== stream) return;
      if (!result || typeof result.text !== "string") {
        throw new Error("原文数据格式异常");
      }
      stream.fullText.set(item.segmentId, result.text);
      refresh();
    } catch (error) {
      if (token !== streamSeq || state.stream !== stream) return;
      Toast.Error("展开失败", errorText(error) || "取全文失败");
    } finally {
      if (token === streamSeq && state.stream === stream) {
        stream.loadingText.delete(item.segmentId);
        refresh();
      }
    }
  }

  function toggleThink(segmentId: number) {
    const stream = state.stream;
    if (!stream) return;
    if (stream.openThink.has(segmentId)) stream.openThink.delete(segmentId);
    else stream.openThink.add(segmentId);
    refresh();
  }

  // ---------- 两段式 Enter / 点击 ----------

  function enterResult(
    item: SearchItem,
    query: string,
    hits: SearchItem[],
  ): "open" | "stream" {
    const hostId = Sessions.Routed()?.id ?? null;
    if (!hostId) {
      openSession(item, true);
      return "open";
    }

    const key = streamKeyFor(hostId, item.segmentId);
    const visible = Layout.PanelState("detail", hostId) === "visible";
    if (
      visible &&
      state.streamKey === key &&
      state.detailMode === "stream" &&
      state.stream !== null &&
      state.stream.anchorSegmentId === item.segmentId
    ) {
      openSession(item, true);
      return "open";
    }

    clearSelectTimer();
    applySelection(item, query, hits, hostId);
    startStream(item.sessionId, item.segmentId, key);
    task.defer(() => {
      if (state.open) focusEditor(false);
    });
    return "stream";
  }

  function openActive() {
    const item = activeItem();
    if (!item) return;
    enterResult(item, state.query.trim(), hitsFor(item));
  }

  function onRowPress(index: number) {
    const list = filteredResults();
    if (!list.length) return;
    const safe = clampIndex(index, list.length);
    const item = list[safe];
    if (!item) return;
    state.active = safe;
    clearSelectTimer();
    enterResult(item, state.query.trim(), hitsFor(item));
  }

  function openStreamFromPreview() {
    const hit = currentHit();
    if (!hit) return;
    const hostId = state.selectionHostId ?? Sessions.Routed()?.id ?? null;
    const key = hostId ? streamKeyFor(hostId, hit.segmentId) : null;
    startStream(hit.sessionId, hit.segmentId, key);
  }

  function copyText() {
    if (!state.readText) return;
    try {
      System.CopyText(state.readText);
      Toast.Success("已复制原文");
    } catch (error) {
      Toast.Error("复制失败", errorText(error) || "剪贴板不可用");
    }
  }

  function closeDetail(sessionId: string) {
    Layout.ClosePanel("detail", { sessionId });
    refresh();
  }

  // ---------- 事件接线 ----------

  editor.Changed.Connect((text) => {
    if (!state.open) return;
    scheduleSearch(text);
  });

  editor.KeyPressed.Connect((key) => {
    if (!state.open) return;
    if (key === "Escape") closeOverlay();
    else if (key === "ArrowDown") moveActive(1);
    else if (key === "ArrowUp") moveActive(-1);
  });

  ctx.Disposing.Connect(() => {
    clearSearchTimer();
    clearSelectTimer();
    clearFocusTimer();
    clearPanelRefreshTimer();
  });

  // ---------- 渲染工具 ----------

  function richNodes(text: string, terms: readonly string[]): UiRichItem[] {
    return highlightParts(text, terms).map((part) =>
      part.hit ? { text: part.text, color: "accent", bold: true } : part.text,
    );
  }

  function lineNode(
    text: string,
    terms: readonly string[],
    key: string,
    props: UiTextProps,
  ): UiNode {
    if (!text) return ui.text(" ", { key, ...props });
    return ui.rich(richNodes(text, terms), { key, ...props });
  }

  function codeTextLines(
    lines: readonly string[],
    terms: readonly string[],
    keyPrefix: string,
  ): UiNode[] {
    return lines.map((line, index) =>
      ui.row({ key: `${keyPrefix}-${index}`, gap: 8, align: "start", w: "full" }, [
        ui.text(String(index + 1).padStart(2, "0"), {
          key: `${keyPrefix}-ln-${index}`,
          size: 11,
          color: "text-faint",
          mono: true,
          w: 28,
          noWrap: true,
        }),
        lineNode(line, terms, `${keyPrefix}-code-${index}`, {
          size: 12,
          color: "text-base",
          mono: true,
          wrap: true,
          grow: 1,
          shrink: true,
          selectable: true,
          lineHeight: 19,
        }),
      ]),
    );
  }

  function infoRow(label: string, value: string): UiNode {
    return ui.row({ key: `info-${label}`, gap: 8, align: "start", w: "full" }, [
      ui.text(label, { size: 11, color: "text-faint", w: 56, noWrap: true }),
      ui.text(value, {
        size: 12,
        color: "text-base",
        wrap: true,
        grow: 1,
        shrink: true,
        selectable: true,
      }),
    ]);
  }

  function loadingNode(text: string): UiNode {
    return ui.row({ gap: 8, align: "center", pad: 12 }, [
      ui.loader({ size: 14 }),
      ui.text(text, { size: 12, color: "text-weak" }),
    ]);
  }

  function errorNode(text: string, retry?: () => void): UiNode {
    return ui.row({ gap: 8, align: "center", wrap: true, pad: 8, w: "full" }, [
      ui.text(text, {
        size: 12,
        color: "status-danger",
        wrap: true,
        grow: 1,
        shrink: true,
        selectable: true,
      }),
      retry
        ? ui.button({ text: "重试", variant: "ghost", size: "small", onPress: retry })
        : null,
    ]);
  }

  function emptyNode(text: string): UiNode {
    return ui.col({ w: "full", pad: 18, align: "center", gap: 4 }, [
      ui.text(text, { size: 12, color: "text-weak", wrap: true, textAlign: "center" }),
    ]);
  }

  // ---------- 搜索浮层 ----------

  function renderOverlay(props: WindowOverlaySlotProps, geometry: ReturnType<typeof overlayLayout>): UiNode | null {
    if (!state.open) return null;
    const list = filteredResults();
    const active = clampIndex(state.active, list.length);
    const terms = termsOf(state.query);
    const trimmed = state.query.trim();
    const total = state.items.length;
    const countText = !trimmed
      ? ""
      : state.searchState === "loading" && total === 0
        ? ""
        : list.length === total
          ? `${list.length} 条`
          : `${list.length} / ${total} 条`;

    const body: UiNode[] = [];
    if (!trimmed) {
      body.push(
        emptyNode("输入关键词，搜索全部会话正文。↑↓ 选择，Enter 回放/打开，Esc 关闭。"),
      );
    } else if (state.searchState === "error") {
      body.push(errorNode(`搜索失败：${state.searchError}`, retrySearch));
    } else if (list.length === 0 && state.searchState === "loading") {
      body.push(loadingNode("正在搜索…"));
    } else if (list.length === 0) {
      body.push(
        emptyNode(
          state.filter !== "all"
            ? `「${filterLabel(state.filter)}」下没有命中，试试「全部」。`
            : "没有命中，换个关键词或更短的词。",
        ),
      );
    } else {
      const listHeight = Math.max(
        56,
        Math.min(geometry.listMaxHeight, list.length * RESULT_ROW_HEIGHT + 8),
      );
      body.push(
        ui.virtualList({
          key: "results",
          w: "full",
          h: listHeight,
          count: list.length,
          estimatedRowHeight: RESULT_ROW_HEIGHT,
          version: `${repaint.Version()}:${list.length}:${state.filter}:${active}`,
          rowKey: (index) => String(list[index]?.segmentId ?? index),
          scrollToIndex: active,
          gap: 2,
          renderRow: (index) => {
            const item = list[index];
            if (!item) return ui.spacer({ key: `empty-${index}` });
            const selected = index === active;
            return ui.col(
              {
                key: `row-${item.segmentId}`,
                w: "full",
                pad: 6,
                px: 8,
                gap: 2,
                radius: 6,
                fill: selected ? "surface-selected" : undefined,
                hover: "surface-hover",
                cursor: "pointer",
                onHover: (event) => {
                  if (event.entered) activateIndex(index);
                },
                onPress: () => onRowPress(index),
              },
              [
                ui.row({ key: `row-top-${item.segmentId}`, gap: 6, align: "center", w: "full" }, [
                  ui.text(formatWhen(item.ts), {
                    size: 11,
                    color: "text-weaker",
                    noWrap: true,
                  }),
                  ui.text(kindLabel(item.kind), {
                    size: 11,
                    color: "text-weak",
                    noWrap: true,
                  }),
                  ui.text(item.title || "(无标题会话)", {
                    size: 12,
                    color: "text-base",
                    truncate: true,
                    noWrap: true,
                    grow: 1,
                    shrink: true,
                  }),
                ]),
                ui.rich(richNodes(item.snippet, terms), {
                  key: `row-snip-${item.segmentId}`,
                  size: 12,
                  color: "text-weak",
                  noWrap: true,
                  truncate: true,
                  w: "full",
                }),
              ],
            );
          },
        }),
      );
    }

    const busy =
      state.searchState === "loading"
        ? ui.row({ gap: 4, align: "center" }, [
            ui.loader({ size: 12 }),
            ui.text("搜索中…", { size: 11, color: "text-faint", noWrap: true }),
          ])
        : null;

    const card = ui.frame(
      {
        key: "card",
        pin: { left: geometry.cardLeft, top: 64 },
        w: geometry.cardWidth,
        maxH: geometry.maxCardHeight,
        fill: "bg-base",
        border: "border-base",
        radius: 8,
        direction: "col",
        gap: 0,
        clip: true,
        shadow: "overlay",
        focusable: true,
        keys: ["Escape", "ArrowUp", "ArrowDown"],
        onKey: (event) => {
          if (event.keyName === "Escape") closeOverlay();
          else if (event.keyName === "ArrowDown") moveActive(1);
          else if (event.keyName === "ArrowUp") moveActive(-1);
        },
      },
      compactNodes([
        ui.row({ key: "search-head", gap: 8, align: "center", px: 12, py: 10, w: "full" }, [
          ui.icon("magnifying-glass", { key: "search-icon", size: 14, color: "text-weak" }),
          ui.field({
            key: "search-field",
            editor,
            placeholder: "搜索全部会话正文…",
            size: "normal",
            icon: "magnifying-glass",
            clearable: true,
            grow: 1,
            shrink: true,
            minW: 0,
            keys: ["ArrowUp", "ArrowDown", "Escape"],
            onSubmit: () => openActive(),
          }),
          busy,
          ui.keybind({ key: "esc-chip", keys: "Esc" }),
        ]),
        ui.divider({ key: "div-head" }),
        ui.row({ key: "search-filters", gap: 8, align: "center", px: 12, py: 8, w: "full", wrap: true }, [
          ui.segmented({
            key: "filter-seg",
            items: FILTERS.map((option) => ({ id: option.id, label: option.label })),
            value: state.filter,
            showLabels: true,
            onChange: (event) => {
              const next = FILTERS.find((option) => option.id === event.value)?.id;
              if (next) setFilter(next);
            },
          }),
          ui.spacer({ key: "filter-spacer" }),
          countText
            ? ui.text(countText, { key: "result-count", size: 11, color: "text-faint", noWrap: true })
            : null,
        ]),
        ui.divider({ key: "div-filters" }),
        ui.col({ key: "search-body", w: "full", gap: 0 }, body),
        ui.divider({ key: "div-foot" }),
        ui.row({ key: "search-foot", gap: 8, align: "center", px: 12, py: 6, w: "full" }, [
          ui.text("↑↓ 预览 · Enter 回放/打开 · Esc 关闭", {
            size: 11,
            color: "text-faint",
            noWrap: true,
            grow: 1,
            shrink: true,
          }),
        ]),
      ]),
    );

    return ui.box(
      {
        key: "overlay",
        w: geometry.viewportWidth,
        h: geometry.viewportHeight,
      },
      [
        ui.box({
          key: "scrim",
          pin: { left: 0, top: 0, right: geometry.panelWidth, bottom: 0 },
          label: "关闭搜索",
          onPress: closeOverlay,
        }),
        card,
      ],
    );
  }

  // ---------- 详情预览 ----------

  function renderSummaryBlock(): UiNode {
    const children: UiNode[] = [];
    children.push(
      ui.row({ key: "summary-label", gap: 8, align: "center", w: "full" }, [
        ui.text("上下文", { size: 11, color: "text-faint", noWrap: true, grow: 1 }),
        state.summary?.source
          ? ui.badge({
              key: "summary-source",
              text: sourceLabel(state.summary.source),
              variant: "subtle",
            })
          : null,
      ]),
    );

    if (state.summaryState === "error") {
      children.push(errorNode(`摘要加载失败：${state.summaryError}`, retrySummary));
    } else if (state.summary) {
      const summary = state.summary;
      children.push(
        ui.col(
          {
            key: "summary-card",
            w: "full",
            gap: 6,
            pad: 10,
            fill: "surface-1",
            border: "border-weak",
            radius: 8,
            opacity: state.summaryState === "loading" ? 0.55 : 1,
          },
          [
            infoRow("大项目", `${summary.project || "(未知项目)"} · ${summary.sessionCount} 个会话`),
            infoRow("当时在做", summary.doing || "（无）"),
            infoRow("解决", summary.solved || "（无）"),
          ],
        ),
      );
    } else {
      children.push(loadingNode("正在加载摘要…"));
    }
    return ui.col({ key: "summary", w: "full", gap: 6 }, compactNodes(children));
  }

  function renderHitText(hit: SearchItem, selection: Selection, terms: readonly string[]): UiNode[] {
    const children: UiNode[] = [];
    children.push(
      ui.row({ key: "hit-label", gap: 8, align: "center", w: "full" }, [
        ui.text("命中原文", { size: 11, color: "text-faint", noWrap: true, grow: 1 }),
        ui.button({
          key: "open-stream",
          text: "展开为只读回放 ›",
          variant: "ghost",
          size: "small",
          onPress: openStreamFromPreview,
        }),
      ]),
    );

    if (state.readState === "error") {
      children.push(errorNode(`原文加载失败：${state.readError}`, retryRead));
    } else {
      const ready =
        state.readState === "ready" && state.readSegmentId === hit.segmentId;
      const loading = state.readState === "loading";
      if (ready) {
        const lines = collapseLines(state.readText, state.expanded, PREVIEW_LINES);
        children.push(
          ui.col(
            {
              key: "hit-box",
              w: "full",
              gap: 2,
              pad: 10,
              fill: "surface-1",
              border: "border-weak",
              radius: 8,
            },
            codeTextLines(lines.visible, terms, "hit-line"),
          ),
        );
        if (lines.canExpand) {
          children.push(
            ui.row({ key: "hit-more", gap: 8, align: "center", w: "full" }, [
              ui.text(state.expanded ? "" : `… 还有 ${lines.hidden} 行`, {
                size: 11,
                color: "text-faint",
                noWrap: true,
                grow: 1,
              }),
              ui.button({
                key: "toggle-expanded",
                text: state.expanded ? "收起" : `展开全部（共 ${lines.total} 行）`,
                variant: "ghost",
                size: "small",
                onPress: toggleExpanded,
              }),
            ]),
          );
        }
      } else if (loading && state.readText) {
        const lines = collapseLines(state.readText, false, PREVIEW_LINES);
        children.push(
          ui.col(
            {
              key: "hit-box-stale",
              w: "full",
              gap: 2,
              pad: 10,
              fill: "surface-1",
              border: "border-weak",
              radius: 8,
              opacity: 0.55,
            },
            codeTextLines(lines.visible, terms, "hit-stale"),
          ),
        );
      } else {
        children.push(loadingNode("正在加载原文…"));
      }
    }

    if (selection.hits.length > 1) {
      const hitIndex = clampIndex(selection.index, selection.hits.length);
      children.push(
        ui.row({ key: "hit-nav", gap: 8, align: "center", w: "full" }, [
          ui.text(`片段 ${hitIndex + 1} / ${selection.hits.length}`, {
            size: 11,
            color: "text-faint",
            noWrap: true,
            grow: 1,
          }),
          ui.button({
            key: "hit-prev",
            text: "↑ 上一条",
            variant: "ghost",
            size: "small",
            disabled: hitIndex <= 0,
            onPress: () => navigateHit(-1),
          }),
          ui.button({
            key: "hit-next",
            text: "↓ 下一条",
            variant: "ghost",
            size: "small",
            disabled: hitIndex >= selection.hits.length - 1,
            onPress: () => navigateHit(1),
          }),
        ]),
      );
    }

    return children;
  }

  // ---------- 只读回放渲染 ----------

  function renderStreamItem(
    item: StreamItem,
    stream: StreamState,
    terms: readonly string[],
  ): UiNode {
    const id = item.segmentId;
    const full = stream.fullText.get(id);
    const preview = previewText(item.text, DISPLAY_CHARS);
    const shown = typeof full === "string" ? full : preview.text;
    const hasFull = typeof full === "string";
    const clipped = !hasFull && (preview.clipped || item.truncated);
    const loading = stream.loadingText.has(id);

    function expandControls(): UiNode[] {
      const nodes: UiNode[] = [];
      if (clipped) {
        nodes.push(
          ui.button({
            key: `expand-${id}`,
            text: loading ? "正在取全文…" : `展开本条（共 ${item.length} 字）`,
            variant: "ghost",
            size: "small",
            disabled: loading,
            onPress: () => void toggleStreamText(item),
          }),
        );
      }
      if (hasFull) {
        nodes.push(
          ui.button({
            key: `collapse-${id}`,
            text: "收起",
            variant: "ghost",
            size: "small",
            onPress: () => void toggleStreamText(item),
          }),
        );
      }
      return nodes.length
        ? [ui.row({ key: `controls-${id}`, gap: 8, align: "center", w: "full" }, nodes)]
        : [];
    }

    function lines(keyPrefix: string, color: SemanticToken, size = 13): UiNode[] {
      return shown.split("\n").map((line, index) => {
        const text = line === "" ? " " : line;
        if (item.kind === "reasoning" || item.kind === "tool") {
          return lineNode(text, terms, `${keyPrefix}-${index}`, {
            size,
            color,
            mono: item.kind === "tool",
            wrap: true,
            selectable: true,
            w: "full",
            lineHeight: item.kind === "tool" ? 19 : 20,
          });
        }
        return lineNode(text, terms, `${keyPrefix}-${index}`, {
          size,
          color,
          wrap: true,
          selectable: true,
          w: "full",
          lineHeight: 21,
        });
      });
    }

    if (item.kind === "reasoning") {
      const open = stream.openThink.has(id);
      const children: UiNode[] = [
        ui.row({ key: `think-row-${id}`, gap: 8, align: "center", w: "full" }, [
          ui.button({
            key: `think-${id}`,
            text: `${open ? "▾" : "▸"} 思考过程 · ${item.length} 字`,
            variant: "ghost",
            size: "small",
            onPress: () => toggleThink(id),
          }),
        ]),
      ];
      if (open) {
        children.push(
          ui.col(
            { key: `think-body-${id}`, w: "full", gap: 0, pad: 4 },
            lines(`think-line-${id}`, "text-weak", 12),
          ),
        );
        children.push(...expandControls());
      }
      return ui.col({ key: `item-${id}`, w: "full", gap: 4 }, compactNodes(children));
    }

    if (item.kind === "user") {
      return ui.col(
        {
          key: `item-${id}`,
          w: "full",
          gap: 4,
          pad: 10,
          fill: "surface-1",
          radius: 8,
        },
        compactNodes([
          ...lines(`user-line-${id}`, "text-base", 13),
          ...expandControls(),
        ]),
      );
    }

    if (item.kind === "tool") {
      return ui.col({ key: `item-${id}`, w: "full", gap: 4 }, compactNodes([
        ui.frame(
          {
            key: `tool-frame-${id}`,
            w: "full",
            direction: "col",
            gap: 0,
            fill: "surface-1",
            border: "border-weak",
            radius: 6,
            clip: true,
          },
          [
            ui.row({ key: `tool-cap-${id}`, gap: 6, align: "center", w: "full", px: 9, py: 5 }, [
              ui.text("工具输出", { size: 11, color: "text-faint", noWrap: true }),
              ui.text(`· ${item.length} 字`, { size: 11, color: "text-faint", noWrap: true }),
            ]),
            ui.divider({ key: `tool-div-${id}` }),
            ui.col({ key: `tool-body-${id}`, w: "full", gap: 0, pad: 8 }, lines(`tool-line-${id}`, "text-weak", 12)),
          ],
        ),
        ...expandControls(),
      ]));
    }

    if (item.kind === "assistant") {
      return ui.col(
        { key: `item-${id}`, w: "full", gap: 4 },
        compactNodes([
          ...lines(`assistant-line-${id}`, "text-base", 13),
          ...expandControls(),
        ]),
      );
    }

    return ui.col(
      { key: `item-${id}`, w: "full", gap: 4 },
      compactNodes([
        ...lines(`other-line-${id}`, "text-weak", 12),
        ...expandControls(),
      ]),
    );
  }

  function renderStreamBlock(
    block: StreamBlock,
    stream: StreamState,
    terms: readonly string[],
  ): UiNode {
    const kind = blockKind(block);
    const hit = block.items.some((item) => item.segmentId === stream.anchorSegmentId);
    const firstTs = block.items[0]?.ts ?? 0;
    const children: UiNode[] = [
      ui.row({ key: `block-head-${block.messageId}`, gap: 8, align: "center", w: "full" }, [
        ui.text(roleLabel(kind), {
          size: 11,
          color: "text-weak",
          weight: "semibold",
          noWrap: true,
        }),
        ui.text(formatWhen(firstTs), { size: 11, color: "text-weaker", noWrap: true }),
        hit ? ui.badge({ key: `block-hit-${block.messageId}`, text: "命中", variant: "accent" }) : null,
      ]),
    ];
    for (const item of block.items) children.push(renderStreamItem(item, stream, terms));

    return ui.col(
      {
        key: `block-${block.messageId}`,
        w: "full",
        gap: 8,
        pad: 12,
        fill: hit ? "surface-1" : undefined,
        border: hit ? "border-focus" : undefined,
        radius: hit ? 8 : 0,
      },
      compactNodes(children),
    );
  }

  function renderStreamList(
    stream: StreamState,
    terms: readonly string[],
  ): UiNode {
    const blocks = groupStreamItems(stream.items);
    const count = blocks.length + 2;
    const lastIndex = count - 1;
    const openThink = [...stream.openThink].sort((a, b) => a - b).join(",");
    const fullText = [...stream.fullText.entries()]
      .map(([id, text]) => `${id}:${text.length}`)
      .join(",");
    const loadingText = [...stream.loadingText].sort((a, b) => a - b).join(",");
    const version = [
      stream.items.length,
      stream.offset,
      stream.total,
      stream.hasMore ? 1 : 0,
      stream.loadingMore,
      stream.error,
      stream.scrollTarget ?? "",
      openThink,
      fullText,
      loadingText,
      terms.join("\u0001"),
    ].join("|");

    function beforeRow(): UiNode {
      return ui.row(
        { key: "stream-before", w: "full", gap: 8, align: "center", px: 12, py: 4 },
        [
          ui.spacer({ key: "stream-before-spacer" }),
          ui.button({
            key: "load-before",
            text: stream.loadingMore === "before" ? "加载中…" : "加载更早",
            variant: "neutral",
            size: "small",
            disabled: stream.offset <= 0 || stream.loadingMore !== "",
            onPress: () => void loadStreamMore("before"),
          }),
        ],
      );
    }

    function afterRow(): UiNode {
      return ui.row(
        { key: "stream-after", w: "full", gap: 8, align: "center", px: 12, py: 4 },
        [
          ui.spacer({ key: "stream-after-spacer" }),
          ui.button({
            key: "load-after",
            text: stream.loadingMore === "after" ? "加载中…" : "加载更多",
            variant: "neutral",
            size: "small",
            disabled: !stream.hasMore || stream.loadingMore !== "",
            onPress: () => void loadStreamMore("after"),
          }),
        ],
      );
    }

    return ui.virtualList({
      key: "stream-list",
      w: "full",
      grow: 1,
      shrink: true,
      minH: 0,
      count,
      estimatedRowHeight: 120,
      version,
      rowKey: (index) => {
        if (index === 0) return "stream-before";
        if (index === lastIndex) return "stream-after";
        return `block-${blocks[index - 1]?.messageId ?? index}`;
      },
      scrollToIndex: stream.scrollTarget ?? undefined,
      gap: 8,
      renderRow: (index) => {
        if (index === 0) return beforeRow();
        if (index === lastIndex) return afterRow();
        const block = blocks[index - 1];
        if (!block) return ui.spacer({ key: `block-empty-${index}` });
        return renderStreamBlock(block, stream, terms);
      },
    });
  }

  function renderStreamBody(
    stream: StreamState,
    props: PanelProps,
    hit: SearchItem,
    terms: readonly string[],
  ): UiNode {
    const topBar = ui.row(
      { key: "stream-bar", gap: 8, align: "center", w: "full", px: 12, py: 8 },
      compactNodes([
        ui.button({
          key: "stream-back-top",
          text: "← 返回预览",
          variant: "neutral",
          size: "small",
          onPress: backToPreview,
        }),
        ui.text(stream.title || hit.title || "(无标题会话)", {
          key: "stream-title",
          size: 12,
          color: "text-base",
          weight: "semibold",
          noWrap: true,
          truncate: true,
          grow: 1,
          shrink: true,
        }),
        ui.badge({ key: "stream-readonly", text: "只读回放", variant: "subtle" }),
        stream.sessionId === props.sessionId
          ? ui.badge({ key: "stream-current", text: "当前会话", variant: "accent" })
          : null,
        ui.text(
          stream.total
            ? `${stream.offset + 1}-${stream.offset + stream.items.length} / ${stream.total}`
            : "0 / 0",
          { key: "stream-progress", size: 11, color: "text-faint", noWrap: true },
        ),
      ]),
    );

    const children: UiNode[] = [topBar];
    if (stream.status === "loading") {
      children.push(loadingNode("正在加载会话回放…"));
    } else if (stream.status === "error") {
      children.push(errorNode(`回放加载失败：${stream.error}`, reloadStream));
    } else {
      if (stream.error) children.push(errorNode(stream.error, reloadStream));
      if (stream.total === 0 || stream.items.length === 0) {
        children.push(emptyNode("这个会话没有可回放的片段。"));
      } else {
        children.push(renderStreamList(stream, terms));
      }
    }

    return ui.col(
      { key: "stream-body", w: "full", grow: 1, shrink: true, minH: 0, gap: 8 },
      compactNodes(children),
    );
  }

  function renderDetail(view: View, props: PanelProps): UiNode {
    void view;
    const selection =
      state.selectionHostId === props.sessionId ? state.selection : null;
    const hit = selectionHit(selection);
    const inStream =
      state.detailMode === "stream" && state.stream !== null && hit !== undefined;
    const terms = termsOf(selection?.query ?? "");

    const header = ui.row(
      { key: "detail-head", gap: 8, align: "center", w: "full", px: 14, py: 10 },
      compactNodes([
        ui.icon("magnifying-glass", { key: "detail-icon", size: 14, color: "text-weak" }),
        ui.text(inStream ? "全文检索 · 回放" : "全文检索 · 详情", {
          key: "detail-title",
          size: 12,
          color: "text-base",
          weight: "semibold",
          noWrap: true,
          grow: 1,
        }),
        selection && selection.hits.length > 1
          ? ui.text(
              `第 ${clampIndex(selection.index, selection.hits.length) + 1} / 共 ${selection.hits.length} 条`,
              { key: "detail-count", size: 11, color: "text-faint", noWrap: true },
            )
          : null,
        ui.button({
          key: "detail-close",
          text: "✕",
          variant: "ghost",
          size: "small",
          label: "关闭详情面板",
          onPress: () => closeDetail(props.sessionId),
        }),
      ]),
    );

    const rootProps: UiFrameProps = {
      key: `detail-root-${props.sessionId}`,
      w: "full",
      h: "full",
      fill: "bg-base",
      direction: "col",
      gap: 0,
      focusable: true,
      keys: ["Escape", "ArrowUp", "ArrowDown"],
      onKey: (event) => {
        if (event.keyName === "Escape") {
          if (state.open) closeOverlay();
          else closeDetail(props.sessionId);
        } else if (event.keyName === "ArrowDown") navigateHit(1);
        else if (event.keyName === "ArrowUp") navigateHit(-1);
      },
    };

    if (!hit || !selection) {
      return ui.frame(rootProps, [
        header,
        ui.divider({ key: "detail-empty-div" }),
        ui.col({ key: "detail-empty", w: "full", pad: 16 }, [
          ui.text(
            "在搜索浮层里选中一条结果，这里会显示项目、当时在做、解决与命中原文。",
            { size: 12, color: "text-weak", wrap: true },
          ),
        ]),
      ]);
    }

    if (inStream && state.stream) {
      const stream = state.stream;
      const streamFoot = ui.row(
        { key: "stream-foot", gap: 8, align: "center", w: "full", px: 14, py: 10 },
        [
          ui.button({
            key: "stream-open",
            text: "在标签页打开",
            variant: "contrast",
            size: "small",
            onPress: () => openSession(hit, false),
          }),
          ui.button({
            key: "stream-back-foot",
            text: "返回预览",
            variant: "neutral",
            size: "small",
            onPress: backToPreview,
          }),
          ui.spacer({ key: "stream-foot-spacer" }),
          ui.text("只读 · 不影响主会话", {
            key: "stream-foot-hint",
            size: 11,
            color: "text-faint",
            noWrap: true,
          }),
        ],
      );
      return ui.frame(rootProps, [
        header,
        ui.divider({ key: "stream-head-div" }),
        renderStreamBody(stream, props, hit, terms),
        ui.divider({ key: "stream-foot-div" }),
        streamFoot,
      ]);
    }

    const project = state.summary?.project || projectName(hit.directory);
    const meta = ui.row({ key: "detail-meta", gap: 8, align: "center", w: "full" }, [
      ui.row(
        {
          key: "project-pill",
          gap: 6,
          align: "center",
          px: 8,
          py: 3,
          fill: "surface-1",
          border: "border-weak",
          radius: 6,
          shrink: true,
        },
        [
          ui.box({ key: "project-dot", w: 8, h: 8, radius: 2, fill: "accent" }),
          ui.text(project, {
            key: "project-name",
            size: 12,
            color: "text-base",
            noWrap: true,
            truncate: true,
            shrink: true,
          }),
        ],
      ),
      ui.spacer({ key: "meta-spacer" }),
      ui.text(formatWhen(hit.ts), {
        key: "hit-time",
        size: 11,
        color: "text-faint",
        noWrap: true,
      }),
    ]);

    const badges = ui.row({ key: "detail-badges", gap: 6, align: "center", wrap: true, w: "full" }, compactNodes([
      ui.badge({ key: "badge-kind", text: kindLabel(hit.kind), variant: "subtle" }),
      hit.kind === "tool"
        ? ui.badge({ key: "badge-tool", text: "tool", variant: "subtle" })
        : null,
      selection.query
        ? ui.row(
            {
              key: "badge-query",
              gap: 0,
              align: "center",
              px: 8,
              py: 2,
              fill: "surface-1",
              border: "border-weak",
              radius: 999,
            },
            [
              ui.rich(["查询：", { text: selection.query, color: "accent", bold: true }], {
                size: 11,
                color: "text-weak",
                noWrap: true,
              }),
            ],
          )
        : null,
    ]));

    const bodyNodes: UiNode[] = compactNodes([
      meta,
      ui.text(hit.title || "(无标题会话)", {
        key: "hit-title",
        size: 15,
        color: "text-strong",
        weight: "semibold",
        wrap: true,
        maxLines: 2,
      }),
      badges,
      renderSummaryBlock(),
      ...renderHitText(hit, selection, terms),
    ]);

    const busy = state.summaryState === "loading" || state.readState === "loading";
    const previewFoot = ui.row(
      { key: "detail-foot", gap: 8, align: "center", w: "full", px: 14, py: 10 },
      compactNodes([
        ui.button({
          key: "open-session",
          text: "打开会话",
          variant: "contrast",
          size: "small",
          onPress: () => openSession(hit, false),
        }),
        ui.button({
          key: "copy-text",
          text: "复制原文",
          variant: "neutral",
          size: "small",
          disabled: !(state.readState === "ready" && state.readText.length > 0),
          onPress: copyText,
        }),
        ui.spacer({ key: "detail-foot-spacer" }),
        ui.text(busy ? "加载中…" : "Esc 关闭", {
          key: "detail-foot-hint",
          size: 11,
          color: "text-faint",
          noWrap: true,
        }),
      ]),
    );

    return ui.frame(rootProps, [
      header,
      ui.divider({ key: "detail-head-div" }),
      ui.col(
        {
          key: "detail-body",
          w: "full",
          grow: 1,
          shrink: true,
          minH: 0,
          scrollY: true,
          gap: 10,
          pad: 14,
        },
        bodyNodes,
      ),
      ui.divider({ key: "detail-foot-div" }),
      previewFoot,
    ]);
  }

  // ---------- 贡献注册 ----------

  ctx.AddSlot({
    id: "search-overlay",
    at: "window.overlay",
    order: 0,
    render: (view, props) => {
      const hostId = Sessions.Routed()?.id ?? "";
      const panelVisible =
        hostId !== "" && Layout.PanelState("detail", hostId) === "visible";
      const panelWidth = panelVisible ? Math.max(0, Layout.SideWidth()) : 0;
      const geometry = overlayLayout({
        viewportWidth: props.width ?? 0,
        viewportHeight: props.height ?? 0,
        panelWidth,
      });
      const version = [
        repaint.Version(),
        geometry.viewportWidth,
        geometry.viewportHeight,
        geometry.panelWidth,
      ].join(":");
      return view.Memo("search-overlay", version, () => renderOverlay(props, geometry));
    },
  });

  ctx.AddPanel({
    id: "detail",
    title: "详情",
    icon: "magnifying-glass",
    order: 20,
    mobile: { title: "详情", order: 20, kind: "drawer", icon: "magnifying-glass" },
    render: (view, props) =>
      view.Memo(
        `detail:${props.sessionId}`,
        `${repaint.Version()}:${state.detailMode}:${state.streamKey ?? ""}`,
        () => renderDetail(view, props),
      ),
  });

  ctx.AddTitlebarItem({
    id: "search",
    alwaysInTitlebar: true,
    show: () => ({
      icon: "magnifying-glass",
      label: "全文",
      title: "全文检索（Ctrl/Cmd+Shift+G）",
      pressed: state.open,
    }),
    run: toggleOverlay,
  });

  ctx.AddCommand({
    id: "search",
    title: "全文检索：搜索全部会话",
    description: "打开非模态搜索浮层，主界面保持可见",
    keywords: "search find 全文 检索 索引 fine overlay",
    group: "搜索",
    section: "general",
    bind: "mod+shift+g",
    featured: true,
    run: toggleOverlay,
  });

  ctx.AddCommand({
    id: "status",
    title: "全文检索：状态与自检",
    description: "检查 sidecar 索引与全文检索状态",
    keywords: "search index 全文 检索 索引 状态 fine",
    group: "搜索",
    section: "general",
    run: async () => {
      try {
        const status = await callRpc<StatusResult>("status", {});
        if (status.ready) {
          Toast.Success(
            "全文检索已就绪",
            `${status.indexedSessions} 个会话 / ${status.indexedSegments} 个片段`,
          );
        } else {
          Toast.Error(
            "全文检索尚未就绪",
            status.reason || status.error || "索引不可用",
          );
        }
      } catch (error) {
        Toast.Error("全文检索不可用", errorText(error) || "sidecar 不可用");
      }
    },
  });
});
