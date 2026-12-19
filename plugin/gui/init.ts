/**
 * OpenCode Fine Search — Psychoscript Desktop GUI（contract 1.22）。
 *
 * 入口：标题栏「全文」/ 命令面板 / mod+shift+g 打开非模态搜索浮层；
 * 选中命中把 selection 交给右侧「详情」面板（摘要 / 原文 / 只读回放）。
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
  clampIndex,
  collapseLines,
  errorText,
  filterItems,
  filterLabel,
  formatWhen,
  highlightParts,
  kindLabel,
  mergeStreamItems,
  nextOffset,
  previewText,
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
  type StreamItem,
  type StreamResult,
  type SummaryResult,
} from "./model";

const RPC_ID = "opencode-fine.search";
const PREVIEW_DEBOUNCE_MS = 90;
const STREAM_PAGE_SIZE = STREAM_PAGE;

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
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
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
    detailMode: "preview" as "preview" | "stream",
    summary: null as SummaryResult | null,
    summaryState: "idle" as LoadState,
    summaryError: "",
    readText: "",
    readState: "idle" as LoadState,
    readError: "",
    expanded: false,
    stream: null as StreamState | null,
  };

  let searchTimer: number | null = null;
  let previewTimer: number | null = null;
  let openTimer: number | null = null;
  let searchSeq = 0;
  let summarySeq = 0;
  let readSeq = 0;
  let streamSeq = 0;

  // ---------- 基础 ----------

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

  function filteredResults(): SearchItem[] {
    return filterItems(state.items, state.filter);
  }

  function currentHit(): SearchItem | undefined {
    return selectionHit(state.selection);
  }

  function focusEditor() {
    if (!state.open) return;
    editor.Focus();
    if (editor.Text().length > 0) editor.SelectAll();
  }

  function clearTimersForQuery() {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
  }

  function clearPreview() {
    if (previewTimer !== null) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    summarySeq += 1;
    readSeq += 1;
    streamSeq += 1;
    state.selection = null;
    state.summary = null;
    state.summaryState = "idle";
    state.summaryError = "";
    state.readText = "";
    state.readState = "idle";
    state.readError = "";
    state.expanded = false;
    state.detailMode = "preview";
    state.stream = null;
  }

  function closeOverlay() {
    if (!state.open) return;
    state.open = false;
    clearTimersForQuery();
    refresh();
  }

  function openOverlay() {
    if (state.open) return;
    state.open = true;
    refresh();
    if (openTimer !== null) clearTimeout(openTimer);
    openTimer = setTimeout(() => {
      openTimer = null;
      focusEditor();
    }, 50);
  }

  function toggleOverlay() {
    if (state.open) closeOverlay();
    else openOverlay();
  }

  // ---------- 搜索 ----------

  function scheduleSearch(text: string) {
    state.query = text;
    clearTimersForQuery();
    const trimmed = text.trim();
    const seq = ++searchSeq;
    if (!trimmed) {
      state.searchState = "idle";
      state.searchError = "";
      state.items = [];
      state.active = 0;
      clearPreview();
      refresh();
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
      state.searchState = "ready";
      state.searchError = "";
      state.active = 0;
      if (!state.open) {
        refresh();
        return;
      }
      const list = filteredResults();
      if (list.length) syncSelection(list[0]);
      else clearPreview();
      refresh();
    } catch (error) {
      if (seq !== searchSeq) return;
      state.items = [];
      state.searchState = "error";
      state.searchError = errorText(error) || "搜索失败";
      clearPreview();
      refresh();
    }
  }

  // ---------- 选中 / 详情加载 ----------

  function resetPreviewState(item: SearchItem) {
    if (previewTimer !== null) clearTimeout(previewTimer);
    const sToken = ++summarySeq;
    const rToken = ++readSeq;
    state.summary = null;
    state.summaryState = "loading";
    state.summaryError = "";
    state.readText = "";
    state.readState = "loading";
    state.readError = "";
    state.expanded = false;
    state.detailMode = "preview";
    streamSeq += 1;
    state.stream = null;
    previewTimer = setTimeout(() => {
      previewTimer = null;
      void loadSummary(item, sToken);
      void loadRead(item, rToken);
    }, PREVIEW_DEBOUNCE_MS);
    void item;
  }



  async function loadSummary(item: SearchItem, token: number) {
    try {
      const result = await callRpc<SummaryResult>("summary", { sessionId: item.sessionId });
      if (token !== summarySeq) return;
      if (!result || typeof result.source !== "string") throw new Error("摘要数据格式异常");
      state.summary = result;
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
      if (!result || typeof result.text !== "string") throw new Error("原文数据格式异常");
      state.readText = result.text;
      state.readState = "ready";
      state.readError = "";
      refresh();
    } catch (error) {
      if (token !== readSeq) return;
      state.readText = "";
      state.readState = "error";
      state.readError = errorText(error) || "原文加载失败";
      refresh();
    }
  }

  function retrySummary() {
    const item = currentHit();
    if (!item) return;
    const token = ++summarySeq;
    state.summaryState = "loading";
    state.summaryError = "";
    refresh();
    void loadSummary(item, token);
  }

  function retryRead() {
    const item = currentHit();
    if (!item) return;
    const token = ++readSeq;
    state.readState = "loading";
    state.readError = "";
    refresh();
    void loadRead(item, token);
  }

  function ensureDetailPanel() {
    const routed = Sessions.Routed();
    if (!routed) return;
    if (Layout.PanelState("detail", routed.id) !== "visible") {
      Layout.OpenPanel("detail", { sessionId: routed.id, mode: "select" });
      task.defer(() => {
        if (state.open) editor.Focus();
      });
    }
  }

  function syncSelection(item: SearchItem) {
    const list = filteredResults();
    const hits = list.filter((entry) => entry.sessionId === item.sessionId);
    state.selection = selectionFor(state.query.trim(), item, Date.now(), hits);
    resetPreviewState(item);
    ensureDetailPanel();
  }

  function selectIndex(index: number) {
    const list = filteredResults();
    if (!list.length) return;
    const next = clampIndex(index, list.length);
    const current = list[clampIndex(state.active, list.length)];
    const target = list[next];
    if (current?.segmentId === target?.segmentId && state.selection) return;
    state.active = next;
    syncSelection(target);
    refresh();
  }

  function moveActive(delta: number) {
    const list = filteredResults();
    if (!list.length) return;
    const current = clampIndex(state.active, list.length);
    const next = stepIndex(current, delta, list.length);
    if (next === current) return;
    selectIndex(next);
  }

  function setFilter(next: OverlayFilter) {
    if (state.filter === next) return;
    state.filter = next;
    state.active = 0;
    const list = filteredResults();
    if (list.length) syncSelection(list[0]);
    else clearPreview();
    refresh();
    setTimeout(() => {
      if (state.open) editor.Focus();
    }, 0);
  }

  function navigateHit(delta: number) {
    const selection = state.selection;
    if (!selection || selection.hits.length < 2) return;
    const next = clampIndex(selection.index + delta, selection.hits.length);
    if (next === selection.index) return;
    state.selection = { ...selection, index: next };
    const item = selection.hits[next];
    resetPreviewState(item);
    refresh();
  }

  function openSession(item: SearchItem, closeOverlayAfter: boolean) {
    try {
      const session =
        Sessions.Get(item.sessionId) ?? Sessions.Get(item.sessionId, "local");
      const spec: TabOpenSpec = { sessionId: item.sessionId, focus: true };
      if (session?.serverId) spec.server = session.serverId;
      const tabId = Tabs.Open(spec);
      if (!tabId) throw new Error("未找到可打开的会话");
      if (closeOverlayAfter) closeOverlay();
    } catch (error) {
      Toast.Error("无法打开会话", errorText(error) || "未知错误");
    }
  }

  function openActive() {
    const list = filteredResults();
    if (!list.length) return;
    const item = list[clampIndex(state.active, list.length)];
    if (item) openSession(item, true);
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

  function closeDetail() {
    Layout.ClosePanel("detail");
  }

  function toggleExpanded() {
    state.expanded = !state.expanded;
    refresh();
  }

  // ---------- 只读回放 ----------

  function backToPreview() {
    streamSeq += 1;
    state.detailMode = "preview";
    state.stream = null;
    refresh();
  }

  async function loadStreamInitial(sessionId: string, anchorSegmentId: number) {
    const token = ++streamSeq;
    state.detailMode = "stream";
    state.stream = {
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
    };
    refresh();
    try {
      const result = await callRpc<StreamResult>("stream", {
        sessionId,
        anchorSegmentId,
        limit: STREAM_PAGE_SIZE,
      });
      if (token !== streamSeq) return;
      const stream = state.stream;
      if (!stream) return;
      if (!result || !Array.isArray(result.items)) throw new Error("回放数据格式异常");
      stream.title = result.title || "";
      stream.directory = result.directory || "";
      stream.total = Number(result.total) || 0;
      stream.offset = Number(result.offset) || 0;
      stream.hasMore = result.hasMore === true;
      stream.items = result.items;
      stream.status = "ready";
      refresh();
    } catch (error) {
      if (token !== streamSeq) return;
      const stream = state.stream;
      if (!stream) return;
      stream.status = "error";
      stream.error = errorText(error) || "回放加载失败";
      refresh();
    }
  }

  function openStream() {
    const hit = currentHit();
    if (!hit) return;
    void loadStreamInitial(hit.sessionId, hit.segmentId);
  }

  async function loadStreamMore(direction: "before" | "after") {
    const stream = state.stream;
    if (!stream || stream.status !== "ready" || stream.loadingMore) return;
    if (direction === "before" && stream.offset <= 0) return;
    if (direction === "after" && !stream.hasMore) return;
    const token = streamSeq;
    const target =
      direction === "before"
        ? nextOffset(stream.offset, STREAM_PAGE_SIZE, "before")
        : nextOffset(stream.offset, stream.items.length, "after");
    if (direction === "before" && target >= stream.offset) return;
    stream.loadingMore = direction;
    refresh();
    try {
      const result = await callRpc<StreamResult>("stream", {
        sessionId: stream.sessionId,
        offset: target,
        limit: STREAM_PAGE_SIZE,
      });
      if (token !== streamSeq) return;
      const current = state.stream;
      if (!current) return;
      current.items = mergeStreamItems(current.items, Array.isArray(result?.items) ? result.items : []);
      current.total = Number(result?.total) || current.total;
      current.hasMore = result?.hasMore === true;
      if (direction === "before") current.offset = Number(result?.offset) || 0;
      current.loadingMore = "";
      refresh();
    } catch (error) {
      if (token !== streamSeq) return;
      const current = state.stream;
      if (current) current.loadingMore = "";
      refresh();
      Toast.Error("分页加载失败", errorText(error) || "未知错误");
    }
  }

  function toggleThink(segmentId: number) {
    const stream = state.stream;
    if (!stream) return;
    if (stream.openThink.has(segmentId)) stream.openThink.delete(segmentId);
    else stream.openThink.add(segmentId);
    refresh();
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
    const token = streamSeq;
    stream.loadingText.add(item.segmentId);
    refresh();
    try {
      const result = await callRpc<ReadResult>("read", { segmentId: item.segmentId });
      if (token !== streamSeq) return;
      const current = state.stream;
      if (!current) return;
      current.fullText.set(item.segmentId, typeof result?.text === "string" ? result.text : "");
      refresh();
    } catch (error) {
      if (token !== streamSeq) return;
      Toast.Error("展开失败", errorText(error) || "取全文失败");
    } finally {
      if (token === streamSeq) {
        const current = state.stream;
        if (current) {
          current.loadingText.delete(item.segmentId);
          refresh();
        }
      }
    }
  }

  // ---------- 事件接线 ----------

  editor.Changed.Connect((text) => {
    state.query = text;
    if (!state.open) return;
    scheduleSearch(text);
  });

  editor.KeyPressed.Connect((key) => {
    if (!state.open) return;
    if (key === "Escape") closeOverlay();
    else if (key === "ArrowDown") moveActive(1);
    else if (key === "ArrowUp") moveActive(-1);
  });

  const disposeTimer = () => {
    clearTimersForQuery();
    if (previewTimer !== null) clearTimeout(previewTimer);
    if (openTimer !== null) clearTimeout(openTimer);
  };
  ctx.Disposing.Connect(disposeTimer);

  // ---------- 渲染工具 ----------

  function richNodes(text: string, terms: readonly string[]): UiRichItem[] {
    return highlightParts(text, terms).map((part) =>
      part.hit ? { text: part.text, color: "accent", bold: true } : part.text,
    );
  }

  function infoRow(label: string, value: string): UiNode {
    return ui.row({ gap: 8, align: "start", w: "full" }, [
      ui.text(label, { size: 11, color: "text-faint", w: 54, noWrap: true }),
      ui.text(value, { size: 12, color: "text-base", wrap: true, grow: 1, selectable: true }),
    ]);
  }

  function loadingNode(text: string): UiNode {
    return ui.row({ gap: 8, align: "center", pad: 12 }, [
      ui.loader({ size: 14 }),
      ui.text(text, { size: 12, color: "text-weak" }),
    ]);
  }

  function errorNode(text: string, retry?: () => void): UiNode {
    return ui.row({ gap: 8, align: "center", wrap: true, pad: 8 }, [
      ui.text(text, { size: 12, color: "status-danger", wrap: true, grow: 1, selectable: true }),
      retry
        ? ui.button({ text: "重试", variant: "ghost", size: "small", onPress: retry })
        : null,
    ]);
  }

  function emptyNode(text: string): UiNode {
    return ui.box({ w: "full", pad: 18, align: "center" }, [
      ui.text(text, { size: 12, color: "text-weak", wrap: true }),
    ]);
  }

  // ---------- 搜索浮层 ----------

  function renderOverlay(view: View, props: WindowOverlaySlotProps): UiNode | null {
    if (!state.open) return null;
    const list = filteredResults();
    const active = clampIndex(state.active, list.length);
    const terms = termsOf(state.query);
    const width = props.width && props.width > 0 ? props.width : 1200;
    const height = props.height && props.height > 0 ? props.height : 800;
    const cardWidth = Math.max(320, Math.min(720, Math.round(width) - 96));
    const listHeight = Math.max(160, Math.min(520, Math.round(height * 0.48)));
    const rootW: UiSize = props.width && props.width > 0 ? props.width : "full";
    const rootH: UiSize = props.height && props.height > 0 ? props.height : "full";

    const total = state.items.length;
    const countText = !state.query.trim()
      ? ""
      : list.length === total
        ? `${list.length} 条`
        : `${list.length} / ${total} 条`;

    let body: UiNode[];
    if (!state.query.trim()) {
      body = [emptyNode("输入关键词，搜索全部会话正文。↑↓ 选择，Enter 打开会话，Esc 关闭。")];
    } else if (state.searchState === "error") {
      body = [
        errorNode(`搜索失败：${state.searchError}`, () => {
          const seq = ++searchSeq;
          state.searchState = "loading";
          state.searchError = "";
          refresh();
          void runSearch(state.query.trim(), seq);
        }),
      ];
    } else if (list.length === 0 && state.searchState === "loading") {
      body = [loadingNode("正在搜索…")];
    } else if (list.length === 0) {
      body = [
        emptyNode(
          state.filter !== "all"
            ? `「${filterLabel(state.filter)}」下没有命中，试试「全部」。`
            : "没有命中，换个关键词或更短的词。",
        ),
      ];
    } else {
      body = [
        ui.virtualList({
          key: "results",
          w: "full",
          h: listHeight,
          count: list.length,
          estimatedRowHeight: 48,
          version: `${repaint.Version()}:${list.length}:${state.filter}`,
          rowKey: (index) => String(list[index]?.segmentId ?? index),
          scrollToIndex: active,
          gap: 2,
          renderRow: (index) => {
            const item = list[index];
            if (!item) return ui.spacer({ key: `empty-${index}` });
            const selected = index === active;
            return ui.box(
              {
                key: `row-${item.segmentId}`,
                w: "full",
                pad: 6,
                px: 8,
                gap: 2,
                radius: 6,
                fill: selected ? "surface-selected" : undefined,
                hover: "surface-hover",
                onPress: () => {
                  state.active = index;
                  syncSelection(item);
                  refresh();
                  openSession(item, true);
                },
              },
              [
                ui.row({ gap: 6, align: "center", w: "full" }, [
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
                  }),
                ]),
                ui.rich(richNodes(item.snippet, terms), {
                  size: 12,
                  color: "text-weak",
                  noWrap: true,
                  truncate: true,
                }),
              ],
            );
          },
        }),
      ];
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
        w: cardWidth,
        fill: "bg-base",
        border: "border-base",
        radius: 8,
        direction: "col",
        gap: 0,
        keys: ["Escape", "ArrowUp", "ArrowDown"],
        onKey: (event) => {
          if (event.keyName === "Escape") closeOverlay();
          else if (event.keyName === "ArrowDown") moveActive(1);
          else if (event.keyName === "ArrowUp") moveActive(-1);
        },
      },
      [
        ui.row({ gap: 8, align: "center", px: 12, py: 10, w: "full" }, [
          ui.field({
            editor,
            placeholder: "搜索全部会话正文…",
            size: "normal",
            icon: "magnifying-glass",
            clearable: true,
            grow: 1,
            keys: ["ArrowUp", "ArrowDown", "Escape"],
            onSubmit: () => openActive(),
          }),
          busy,
          ui.keybind({ keys: "Esc" }),
        ]),
        ui.divider(),
        ui.row({ gap: 8, align: "center", px: 12, py: 8, w: "full" }, [
          ui.segmented({
            items: FILTERS.map((option) => ({ id: option.id, label: option.label })),
            value: state.filter,
            showLabels: true,
            onChange: (event) => {
              setFilter((event.value as OverlayFilter) || "all");
            },
          }),
          ui.spacer(),
          countText ? ui.text(countText, { size: 11, color: "text-faint", noWrap: true }) : null,
        ]),
        ui.divider(),
        ...body,
        ui.divider(),
        ui.row({ gap: 8, align: "center", px: 12, py: 6, w: "full" }, [
          ui.text("↑↓ 选择 · Enter 打开会话 · Esc 关闭", {
            size: 11,
            color: "text-faint",
            noWrap: true,
            grow: 1,
          }),
          state.filter !== "all"
            ? ui.text(`筛选：${filterLabel(state.filter)}`, {
                size: 11,
                color: "text-faint",
                noWrap: true,
              })
            : null,
        ]),
      ],
    );

    return ui.box(
      {
        key: "overlay",
        w: rootW,
        h: rootH,
        align: "center",
        justify: "start",
        pt: 64,
      },
      [card],
    );
  }

  // ---------- 详情面板 ----------

  function renderSummaryBlock(terms: readonly string[]): UiNode {
    void terms;
    const body: UiNode[] = [];
    if (state.summaryState === "loading" || state.summaryState === "idle") {
      body.push(loadingNode("正在加载摘要…"));
    } else if (state.summaryState === "error") {
      body.push(errorNode(`摘要加载失败：${state.summaryError}`, retrySummary));
    } else if (state.summary) {
      const summary = state.summary;
      body.push(
        ui.row({ gap: 8, align: "center", w: "full" }, [
          ui.text("上下文", { size: 11, color: "text-faint", noWrap: true }),
          ui.spacer(),
          ui.badge({ text: sourceLabel(summary.source), variant: "subtle" }),
        ]),
        infoRow("大项目", `${summary.project} · ${summary.sessionCount} 个会话`),
        infoRow("当时在做", summary.doing || "（无）"),
        infoRow("解决", summary.solved || "（无）"),
      );
    }
    return ui.col(
      {
        key: "summary",
        w: "full",
        gap: 6,
        pad: 10,
        fill: "surface-1",
        border: "border-weak",
        radius: 8,
      },
      body,
    );
  }

  function renderHitText(terms: readonly string[]): UiNode {
    const children: UiNode[] = [
      ui.row({ gap: 8, align: "center", w: "full" }, [
        ui.text("命中原文", { size: 11, color: "text-faint", noWrap: true, grow: 1 }),
        ui.button({
          text: "展开为只读回放 ›",
          variant: "ghost",
          size: "small",
          onPress: openStream,
        }),
      ]),
    ];

    if (state.readState === "loading" || state.readState === "idle") {
      children.push(loadingNode("正在加载原文…"));
    } else if (state.readState === "error") {
      children.push(errorNode(`原文加载失败：${state.readError}`, retryRead));
    } else if (!state.readText) {
      children.push(ui.text("（无正文）", { size: 12, color: "text-weak" }));
    } else {
      const lines = collapseLines(state.readText, state.expanded, PREVIEW_LINES);
      lines.visible.forEach((line, index) => {
        children.push(
          ui.row({ key: `line-${index}`, gap: 8, align: "start", w: "full" }, [
            ui.text(String(index + 1).padStart(2, "0"), {
              size: 11,
              color: "text-faint",
              mono: true,
              w: 28,
              noWrap: true,
            }),
            ui.rich(richNodes(line, terms), {
              size: 12,
              color: "text-base",
              mono: true,
              wrap: true,
              grow: 1,
              selectable: true,
            }),
          ]),
        );
      });
      if (lines.canExpand) {
        children.push(
          ui.row({ gap: 8, align: "center", w: "full" }, [
            ui.text(
              state.expanded ? "" : `… 还有 ${lines.hidden} 行`,
              { size: 11, color: "text-faint", noWrap: true, grow: 1 },
            ),
            ui.button({
              text: state.expanded ? "收起" : `展开全部（共 ${lines.total} 行）`,
              variant: "ghost",
              size: "small",
              onPress: toggleExpanded,
            }),
          ]),
        );
      }
    }

    return ui.col(
      {
        key: "hit",
        w: "full",
        gap: 4,
        pad: 10,
        fill: "surface-1",
        border: "border-weak",
        radius: 8,
      },
      children,
    );
  }

  function renderStreamItem(item: StreamItem, anchorId: number, terms: readonly string[]): UiNode {
    const stream = state.stream;
    if (!stream) return ui.spacer({ key: `s-${item.segmentId}` });
    const isHit = item.segmentId === anchorId;
    const children: UiNode[] = [
      ui.row({ gap: 6, align: "center", w: "full" }, [
        ui.text(formatWhen(item.ts), { size: 11, color: "text-weaker", noWrap: true }),
        ui.text(roleLabel(item.kind), { size: 11, color: "text-weak", noWrap: true }),
        ui.text(`片段 ${item.segmentId}`, { size: 11, color: "text-faint", noWrap: true }),
        isHit ? ui.badge({ text: "命中", variant: "accent" }) : null,
      ]),
    ];

    if (item.kind === "reasoning" && !stream.openThink.has(item.segmentId)) {
      children.push(
        ui.button({
          text: `▸ 思考过程 · ${item.length} 字`,
          variant: "ghost",
          size: "small",
          onPress: () => toggleThink(item.segmentId),
        }),
      );
    } else {
      if (item.kind === "reasoning") {
        children.push(
          ui.button({
            text: "▾ 思考过程",
            variant: "ghost",
            size: "small",
            onPress: () => toggleThink(item.segmentId),
          }),
        );
      }
      const full = stream.fullText.get(item.segmentId);
      const preview = previewText(item.text, DISPLAY_CHARS);
      const shown = typeof full === "string" ? full : preview.text;
      const clipped = typeof full !== "string" && (preview.clipped || item.truncated);
      const lines = shown.split("\n");
      lines.forEach((line, index) => {
        children.push(
          ui.rich(richNodes(line, terms), {
            key: `sline-${item.segmentId}-${index}`,
            size: 12,
            color: item.kind === "reasoning" ? "text-weak" : "text-base",
            mono: item.kind === "tool",
            wrap: true,
            selectable: true,
            w: "full",
          }),
        );
      });
      if (clipped) {
        const loading = stream.loadingText.has(item.segmentId);
        children.push(
          ui.button({
            text: loading ? "正在取全文…" : `展开本条（共 ${item.length} 字）`,
            variant: "ghost",
            size: "small",
            disabled: loading,
            onPress: () => void toggleStreamText(item),
          }),
        );
      }
      if (typeof full === "string") {
        children.push(
          ui.button({
            text: "收起",
            variant: "ghost",
            size: "small",
            onPress: () => void toggleStreamText(item),
          }),
        );
      }
    }

    return ui.col(
      {
        key: `stream-item-${item.segmentId}`,
        w: "full",
        gap: 4,
        pad: 8,
        fill: isHit ? "surface-selected" : "surface-1",
        border: "border-weak",
        radius: 6,
      },
      children,
    );
  }

  function renderDetail(view: View, props: PanelProps): UiNode {
    void view;
    void props;
    const selection = state.selection;
    const hit = currentHit();
    const terms = termsOf(selection?.query);

    const rootProps: UiFrameProps = {
      key: "detail-root",
      w: "full",
      h: "full",
      fill: "bg-base",
      direction: "col",
      focusable: true,
      keys: ["Escape", "ArrowUp", "ArrowDown"],
      onKey: (event) => {
        if (event.keyName === "Escape") closeDetail();
        else if (event.keyName === "ArrowDown") navigateHit(1);
        else if (event.keyName === "ArrowUp") navigateHit(-1);
      },
    };

    const header = ui.row(
      { gap: 8, align: "center", px: 14, py: 10, w: "full" },
      [
        ui.icon("magnifying-glass", { size: 14, color: "text-weak" }),
        ui.text("全文检索 · 详情", { size: 12, color: "text-base", noWrap: true, grow: 1 }),
        selection && selection.hits.length > 1
          ? ui.text(`第 ${clampIndex(selection.index, selection.hits.length) + 1} / 共 ${selection.hits.length} 条`, {
              size: 11,
              color: "text-faint",
              noWrap: true,
            })
          : null,
        ui.button({
          text: "✕",
          variant: "ghost",
          size: "small",
          label: "关闭详情面板",
          onPress: closeDetail,
        }),
      ],
    );

    if (!hit) {
      return ui.frame(rootProps, [
        header,
        ui.divider(),
        ui.box({ w: "full", pad: 16 }, [
          ui.text(
            "在搜索浮层里选中一条结果，这里会显示项目、当时在做、解决与命中原文。",
            { size: 12, color: "text-weak", wrap: true },
          ),
        ]),
      ]);
    }

    if (state.detailMode === "stream") {
      const stream = state.stream;
      const body: UiNode[] = [];
      if (!stream || stream.status === "loading") {
        body.push(loadingNode("正在加载会话回放…"));
      } else if (stream.status === "error") {
        body.push(
          errorNode(`回放加载失败：${stream.error}`, () => {
            const anchor = stream.anchorSegmentId;
            const sessionId = stream.sessionId;
            void loadStreamInitial(sessionId, anchor);
          }),
        );
      } else if (stream.status === "ready") {
        body.push(
          ui.row({ gap: 8, align: "center", w: "full" }, [
            ui.text(
              `${stream.title || hit.title || "(无标题会话)"} · ${stream.total ? `已载 ${stream.offset + 1}–${stream.offset + stream.items.length} / 共 ${stream.total}` : "0 / 0"}`,
              { size: 11, color: "text-faint", wrap: true, grow: 1 },
            ),
            ui.badge({ text: "只读回放", variant: "subtle" }),
          ]),
        );
        if (stream.total === 0) {
          body.push(emptyNode("这个会话没有可回放的片段。"));
        } else {
          body.push(
            ui.row({ gap: 8, align: "center", w: "full" }, [
              ui.button({
                text: stream.loadingMore === "before" ? "加载中…" : "加载更早",
                variant: "neutral",
                size: "small",
                disabled: stream.offset <= 0 || stream.loadingMore !== "",
                onPress: () => void loadStreamMore("before"),
              }),
            ]),
          );
          for (const item of stream.items) {
            body.push(renderStreamItem(item, hit.segmentId, terms));
          }
          body.push(
            ui.row({ gap: 8, align: "center", w: "full" }, [
              ui.spacer(),
              ui.button({
                text: stream.loadingMore === "after" ? "加载中…" : "加载更多",
                variant: "neutral",
                size: "small",
                disabled: !stream.hasMore || stream.loadingMore !== "",
                onPress: () => void loadStreamMore("after"),
              }),
            ]),
          );
        }
      }

      return ui.frame(rootProps, [
        header,
        ui.divider(),
        ui.col({ key: "stream-body", w: "full", grow: 1, shrink: true, minH: 0, scrollY: true, gap: 8, pad: 12 }, body),
        ui.divider(),
        ui.row({ gap: 8, align: "center", px: 14, py: 10, w: "full" }, [
          ui.button({
            text: "← 返回预览",
            variant: "neutral",
            size: "small",
            onPress: backToPreview,
          }),
          ui.spacer(),
          ui.button({
            text: "在标签页打开",
            variant: "contrast",
            size: "small",
            onPress: () => openSession(hit, false),
          }),
        ]),
      ]);
    }

    const project = state.summary?.project || projectOf(hit);
    const contextNodes: UiNode[] = [
      ui.row({ gap: 8, align: "center", w: "full" }, [
        ui.badge({ text: project, variant: "neutral" }),
        ui.spacer(),
        ui.text(formatWhen(hit.ts), { size: 11, color: "text-faint", noWrap: true }),
      ]),
      ui.text(hit.title || "(无标题会话)", {
        size: 15,
        color: "text-strong",
        wrap: true,
        maxLines: 2,
      }),
      ui.row({ gap: 6, align: "center", wrap: true, w: "full" }, [
        ui.badge({ text: kindLabel(hit.kind), variant: "subtle" }),
        hit.kind === "tool" ? ui.badge({ text: "tool", variant: "subtle" }) : null,
        selection?.query
          ? ui.box(
              { fill: "surface-1", border: "border-weak", radius: 999, px: 8, py: 2 },
              [
                ui.rich(
                  [
                    "查询：",
                    { text: selection.query, color: "accent", bold: true },
                  ],
                  { size: 11, color: "text-weak" },
                ),
              ],
            )
          : null,
      ]),
      renderSummaryBlock(terms),
      renderHitText(terms),
    ];

    if (selection && selection.hits.length > 1) {
      contextNodes.push(
        ui.row({ gap: 8, align: "center", w: "full" }, [
          ui.text(
            `片段 ${clampIndex(selection.index, selection.hits.length) + 1} / ${selection.hits.length}`,
            { size: 11, color: "text-faint", noWrap: true, grow: 1 },
          ),
          ui.button({
            text: "↑ 上一条",
            variant: "ghost",
            size: "small",
            disabled: selection.index <= 0,
            onPress: () => navigateHit(-1),
          }),
          ui.button({
            text: "↓ 下一条",
            variant: "ghost",
            size: "small",
            disabled: selection.index >= selection.hits.length - 1,
            onPress: () => navigateHit(1),
          }),
        ]),
      );
    }

    return ui.frame(rootProps, [
      header,
      ui.divider(),
      ui.col(
        { key: "detail-body", w: "full", grow: 1, shrink: true, minH: 0, scrollY: true, gap: 10, pad: 14 },
        contextNodes,
      ),
      ui.divider(),
      ui.row({ gap: 8, align: "center", px: 14, py: 10, w: "full" }, [
        ui.button({
          text: "打开会话",
          variant: "contrast",
          size: "small",
          onPress: () => openSession(hit, false),
        }),
        ui.button({
          text: "复制原文",
          variant: "neutral",
          size: "small",
          disabled: !state.readText,
          onPress: copyText,
        }),
        ui.spacer(),
        ui.text(state.readState === "loading" ? "加载中…" : "Esc 关闭", {
          size: 11,
          color: "text-faint",
          noWrap: true,
        }),
      ]),
    ]);
  }

  function projectOf(item: SearchItem): string {
    const directory = String(item.directory || "").replace(/[\\/]+$/, "");
    if (!directory) return "(未知项目)";
    const parts = directory.split(/[\\/]/);
    return parts[parts.length - 1] || "(未知项目)";
  }

  // ---------- 贡献注册 ----------

  ctx.AddSlot({
    id: "search-overlay",
    at: "window.overlay",
    order: 0,
    render: (view, props) =>
      view.Memo(
        "search-overlay",
        `${repaint.Version()}:${props.width ?? 0}:${props.height ?? 0}`,
        () => renderOverlay(view, props),
      ),
  });

  ctx.AddPanel({
    id: "detail",
    title: "详情",
    icon: "magnifying-glass",
    order: 20,
    mobile: { title: "详情", order: 20, kind: "drawer", icon: "magnifying-glass" },
    render: (view, props) =>
      view.Memo(`detail:${props.sessionId}`, repaint.Version(), () => renderDetail(view, props)),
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
