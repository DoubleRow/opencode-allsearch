/**
 * AllSearch — Psychoscript Desktop GUI（contract 1.22）。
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
 * 数据统一经 Server.RpcAsync("opencode-allsearch", …, { timeout }) 调 server 侧索引；
 * 视图渲染拆在同目录 view-*.ts（plugin.toml 所在目录内自包含，零构建）。
 */

import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

import {
  SEARCH_DEBOUNCE_MS,
  SEARCH_LIMIT,
  SEARCH_SNIPPET_LIMIT,
  SMART_SEARCH_LIMIT,
  STREAM_LINE_PAGE,
  STREAM_PAGE,
  buildModelOptions,
  clampIndex,
  effectiveSearchTerms,
  errorText,
  filterItems,
  hasMoreAfter,
  mergeStreamItems,
  nextOffset,
  overlayLayout,
  resolveSmartModelChoice,
  selectionFor,
  selectionHit,
  smartModelUsedLabel,
  stepIndex,
  type CatalogModel,
  type ComposerModel,
  type OverlayFilter,
  type ReadResult,
  type SearchItem,
  type SearchMode,
  type SearchResult,
  type SmartModelChrome,
  type SmartModelInfo,
  type SmartSearchResult,
  type StatusResult,
  type StreamItem,
  type StreamResult,
  type SummaryResult,
} from "./model";
import type { GuiState, StreamState, SummaryEntry } from "./types";
import { renderDetail, type DetailActions } from "./view-detail";
import { renderOverlay, type OverlayActions } from "./view-overlay";

const RPC_ID = "opencode-allsearch";
const SELECT_DEBOUNCE_MS = 120;
const OPEN_FOCUS_RETRY_MS = 20;
const PANEL_POLL_MS = 150;
// sidecar 单次调用上限 30s；GUI 留 5s 余量，让 sidecar 超时/错误信息先回到界面，
// 同时避免原先 10s 直接切断冷盘上的首次摘要/原文请求。
const RPC_TIMEOUT_SECONDS = {
  search: 35,
  // 最坏猜词 20s + 精筛 45s + 本地候选/扩段 10s×2，留余量让 sidecar/降级结果先回界面。
  smartSearch: 130,
  stream: 35,
  summary: 35,
  read: 35,
  status: 35,
} as const;

/** Node 测试环境下让未清理的定时器不阻止进程退出；Desktop 下 setTimeout 返回 number，不受影响。 */
function later(callback: () => void, ms: number): number {
  const handle = setTimeout(callback, ms) as unknown as { unref?: () => void };
  if (handle && typeof handle === "object" && typeof handle.unref === "function") {
    handle.unref();
  }
  return handle as unknown as number;
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Servers = ctx.GetService("Servers");
  const Layout = ctx.GetService("Layout");
  const Tabs = ctx.GetService("Tabs");
  const System = ctx.GetService("System");
  const Toast = ctx.GetService("Toast");
  const Composer = ctx.GetService("Composer");
  const Models = ctx.GetService("Models");
  const Store = ctx.GetService("Store");
  const smartModelStore = Store.Value<string>("smart-model", "");

  const repaint = ctx.CreateSignal();
  const refresh = () => repaint.Fire();
  const editor = ctx.CreateEditor("");

  const state: GuiState = {
    open: false,
    query: "",
    filter: "all",
    searchMode: "exact",
    searchState: "idle",
    searchError: "",
    items: [],
    itemsRev: 0,
    smartTerms: [],
    smartRewritten: [],
    smartHitTerms: [],
    smartHitGroups: [],
    smartModelUsed: null,
    smartModelLabel: "",
    smartDegraded: false,
    smartReason: "",
    active: 0,
    scrollTarget: null,

    selection: null,
    selectionHostId: null,

    readText: "",
    readSessionId: "",
    readSegmentId: 0,
    readTargetId: 0,
    readState: "idle",
    readError: "",
    expanded: false,

    detailMode: "preview",
    streamKey: null,
    stream: null,
    summaryCache: new Map<string, SummaryEntry>(),
  };

  let searchTimer: number | null = null;
  let selectTimer: number | null = null;
  let focusTimer: number | null = null;
  let panelPollTimer: number | null = null;

  let searchSeq = 0;
  let selectSeq = 0;
  let focusSeq = 0;
  let summarySeq = 0;
  let readSeq = 0;
  let streamSeq = 0;
  let streamGen = 0;
  let modelsRev = 0;

  // ---------- 智能模糊搜索：模型选择（固定 > 当前会话 > 宿主默认） ----------

  function readStoredSmartModel(): string {
    try {
      const value = smartModelStore.Get();
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  }

  let lastSmartModelValue = readStoredSmartModel();

  function readComposerModel(): ComposerModel | null {
    try {
      const current = Composer.Model();
      if (!current || typeof current !== "object") return null;
      const providerId =
        typeof current.providerId === "string" ? current.providerId.trim() : "";
      const modelId = typeof current.modelId === "string" ? current.modelId.trim() : "";
      if (!providerId || !modelId) return null;
      return {
        providerId,
        modelId,
        name: typeof current.name === "string" ? current.name : undefined,
        variant: typeof current.variant === "string" ? current.variant : undefined,
      };
    } catch {
      return null;
    }
  }

  function readCatalogModels(): CatalogModel[] {
    try {
      const list = Models.List();
      if (!Array.isArray(list)) return [];
      const result: CatalogModel[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const providerId =
          typeof entry.providerId === "string" ? entry.providerId.trim() : "";
        const modelId = typeof entry.modelId === "string" ? entry.modelId.trim() : "";
        if (!providerId || !modelId) continue;
        result.push({
          providerId,
          modelId,
          name:
            typeof entry.name === "string" && entry.name.trim()
              ? entry.name.trim()
              : modelId,
          providerName:
            typeof entry.providerName === "string" && entry.providerName.trim()
              ? entry.providerName.trim()
              : undefined,
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  function smartModelChrome(): SmartModelChrome {
    const stored = readStoredSmartModel();
    const catalog = readCatalogModels();
    const resolved = resolveSmartModelChoice(stored, readComposerModel(), catalog);
    return {
      value: resolved.choiceValue,
      options: buildModelOptions(catalog, stored),
      effectiveLabel: resolved.label,
    };
  }

  function clearSmartMeta() {
    state.smartTerms = [];
    state.smartRewritten = [];
    state.smartHitTerms = [];
    state.smartHitGroups = [];
    state.smartModelUsed = null;
    state.smartModelLabel = "";
    state.smartDegraded = false;
    state.smartReason = "";
  }

  function onSmartModelChanged(value: string) {
    const next = String(value ?? "");
    if (next === lastSmartModelValue) {
      refresh();
      return;
    }
    lastSmartModelValue = next;
    if (
      state.open &&
      state.searchMode === "smart" &&
      state.query.trim() &&
      state.searchState !== "idle"
    ) {
      restartSearchNow();
    }
    refresh();
  }

  function setSmartModel(value: string) {
    const next = String(value ?? "");
    if (next === readStoredSmartModel()) return;
    try {
      smartModelStore.Set(next);
    } catch (error) {
      Toast.Error("保存模型设置失败", errorText(error) || "无法写入设置");
      return;
    }
    const stored = readStoredSmartModel();
    if (stored !== lastSmartModelValue) onSmartModelChanged(stored);
    refresh();
  }

  smartModelStore.Changed.Connect((value) => {
    onSmartModelChanged(typeof value === "string" ? value : readStoredSmartModel());
  });
  Models.Changed.Connect(() => {
    modelsRev += 1;
    refresh();
  });

  function buildModelOptionsFromServices(): { value: string; label: string }[] {
    return buildModelOptions(readCatalogModels(), readStoredSmartModel());
  }

  // ---------- 基础与 RPC ----------

  async function callRpc<T>(
    method: string,
    input: Record<string, unknown> = {},
    timeoutSeconds: number = RPC_TIMEOUT_SECONDS.status,
  ): Promise<T> {
    const res = await Server.RpcAsync<T>(RPC_ID, method, input, {
      timeout: timeoutSeconds,
    });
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

  function clearFocusTimer() {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  }

  /** 清掉待触发的预览选中，并递增 selectSeq 使已排队的旧回调失效。 */
  function invalidateSelectTimer() {
    if (selectTimer !== null) {
      clearTimeout(selectTimer);
      selectTimer = null;
    }
    selectSeq += 1;
  }

  function clearPanelPoll() {
    if (panelPollTimer !== null) {
      clearTimeout(panelPollTimer);
      panelPollTimer = null;
    }
  }

  function panelSignature(): string {
    const hostId = Sessions.Routed()?.id ?? "";
    if (!hostId) return "none";
    const visible = Layout.PanelState("detail", hostId) === "visible";
    const width = visible ? Math.max(0, Math.round(Layout.SideWidth())) : 0;
    return `${hostId}:${visible ? 1 : 0}:${width}`;
  }

  /**
   * 浮层打开期间轮询详情栏状态/宽度：面板展开动画、收起、用户拖宽都会改变签名，
   * 变化时才 refresh 重算浮层几何，替代原先单次 360ms 定时假设。
   */
  function startPanelWatch() {
    if (panelPollTimer !== null) return;
    let last = panelSignature();
    const tick = () => {
      panelPollTimer = null;
      if (!state.open) return;
      const next = panelSignature();
      if (next !== last) {
        last = next;
        refresh();
      }
      panelPollTimer = later(tick, PANEL_POLL_MS);
    };
    panelPollTimer = later(tick, 40);
  }

  // ---------- 打开浮层与焦点 ----------

  /**
   * 有界重试地请求输入框聚焦：首次立即尝试；若宿主尚未挂载字段或面板打开抢走焦点，
   * 按 20/60/140ms 重试，任何关闭/新请求都会通过 focusSeq 作废旧尝试。
   */
  function requestEditorFocus(selectAll = false) {
    if (!state.open) return;
    clearFocusTimer();
    const seq = ++focusSeq;
    const delays = [0, OPEN_FOCUS_RETRY_MS, 60, 140];
    let step = 0;
    let selected = false;
    const attempt = () => {
      if (!state.open || seq !== focusSeq) return;
      if (!editor.Focused()) editor.Focus();
      if (editor.Focused()) {
        if (selectAll && !selected && editor.Text().length > 0) {
          editor.SelectAll();
          selected = true;
        } else if (!selectAll) {
          selected = true;
        }
        if (!selectAll || selected || editor.Text().length === 0) return;
      }
      step += 1;
      if (step < delays.length) {
        focusTimer = later(attempt, delays[step]);
      }
    };
    attempt();
  }

  function clearPreview() {
    invalidateSelectTimer();
    readSeq += 1;
    streamSeq += 1;
    state.selection = null;
    state.selectionHostId = null;
    state.readText = "";
    state.readSessionId = "";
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
      current.segmentId === item.segmentId &&
      (state.detailMode === "preview" || state.detailMode === "stream")
    ) {
      return;
    }
    scheduleSelectForActive();
  }

  function closeOverlay() {
    if (!state.open) return;
    state.open = false;
    clearSearchTimer();
    searchSeq += 1;
    if (state.searchState === "loading") {
      state.searchState = "idle";
      state.searchError = "";
    }
    invalidateSelectTimer();
    clearFocusTimer();
    focusSeq += 1;
    clearPanelPoll();
    editor.Blur();
    refresh();
  }

  function openOverlay() {
    if (state.open) return;
    state.open = true;
    const text = editor.Text();
    state.query = text;
    const trimmed = text.trim();
    startPanelWatch();

    if (!trimmed) {
      clearSearchTimer();
      searchSeq += 1;
      clearSmartMeta();
      state.searchState = "idle";
      state.searchError = "";
      if (state.items.length) state.itemsRev += 1;
      state.items = [];
      state.active = 0;
      state.scrollTarget = null;
      if (state.selection || state.stream) clearPreview();
      refresh();
      requestEditorFocus(true);
      return;
    }

    if (state.searchState === "ready") {
      const hostId = Sessions.Routed()?.id ?? null;
      const list = filteredResults();
      if (list.length) state.scrollTarget = clampIndex(state.active, list.length);
      if (hostId && list.length) ensurePreviewForActive(hostId);
      refresh();
      requestEditorFocus(true);
      return;
    }
    if (state.searchState === "error") {
      // 错误结果保留给用户重试或改词，不自动重发。
      refresh();
      requestEditorFocus(true);
      return;
    }
    if (state.searchState === "idle") {
      refresh();
      requestEditorFocus(true);
      // 精确模式保持输入即搜；智能模糊必须按 Enter 或点击「搜索」才发模型请求。
      if (state.searchMode !== "smart") scheduleSearch(text);
      return;
    }
    // loading 状态：等待进行中的防抖/RPC 完成（正常关闭时会重置为 idle）。
    refresh();
    requestEditorFocus(true);
  }

  function toggleOverlay() {
    if (state.open) closeOverlay();
    else openOverlay();
  }

  // ---------- 搜索 ----------

  /** 智能模式输入变化：只更新查询并作废旧结果，不自动发模型请求。 */
  function updateSmartInput(text: string) {
    state.query = text;
    clearSearchTimer();
    invalidateSelectTimer();
    searchSeq += 1;
    clearSmartMeta();
    const hadItems = state.items.length > 0;
    state.searchState = "idle";
    state.searchError = "";
    if (hadItems) {
      state.items = [];
      state.itemsRev += 1;
      state.active = 0;
      state.scrollTarget = null;
      clearPreview();
    }
    refresh();
  }

  function scheduleSearch(text: string) {
    if (state.searchMode === "smart") {
      updateSmartInput(text);
      return;
    }
    state.query = text;
    clearSearchTimer();
    invalidateSelectTimer();
    const seq = ++searchSeq;
    const trimmed = text.trim();
    if (!trimmed) {
      clearSmartMeta();
      state.searchState = "idle";
      state.searchError = "";
      state.items = [];
      state.itemsRev += 1;
      state.active = 0;
      state.scrollTarget = null;
      clearPreview();
      return;
    }
    // 新查询发起时立刻清空旧结果与旧预览：防抖/RPC 期间旧结果不可再被 Enter/点击/悬停操作。
    clearSmartMeta();
    state.searchState = "loading";
    state.searchError = "";
    state.items = [];
    state.itemsRev += 1;
    state.active = 0;
    state.scrollTarget = null;
    clearPreview();
    searchTimer = later(() => {
      searchTimer = null;
      void runSearch(trimmed, seq);
    }, SEARCH_DEBOUNCE_MS);
  }

  /** 立即按当前模式重跑已有查询（切模式/固定模型变更/retry），作废旧序号与旧结果。 */
  function startSearchNow(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    clearSearchTimer();
    invalidateSelectTimer();
    const seq = ++searchSeq;
    clearSmartMeta();
    state.searchState = "loading";
    state.searchError = "";
    state.items = [];
    state.itemsRev += 1;
    state.active = 0;
    state.scrollTarget = null;
    clearPreview();
    void runSearch(trimmed, seq);
    refresh();
  }

  function restartSearchNow() {
    const text = state.query.trim();
    if (!text) return;
    startSearchNow(text);
  }

  async function runSearch(text: string, seq: number) {
    if (state.searchMode === "smart") {
      await runSmartSearch(text, seq);
      return;
    }
    await runExactSearch(text, seq);
  }

  async function runExactSearch(text: string, seq: number) {
    try {
      const result = await callRpc<SearchResult>(
        "search",
        {
          query: text,
          limit: SEARCH_LIMIT,
          includeReasoning: true,
          includeTools: true,
          snippetLimit: SEARCH_SNIPPET_LIMIT,
        },
        RPC_TIMEOUT_SECONDS.search,
      );
      if (seq !== searchSeq) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("搜索结果格式异常");
      }
      state.items = result.items;
      state.itemsRev += 1;
      state.active = 0;
      state.scrollTarget = 0;
      state.searchState = "ready";
      state.searchError = "";
      const hostId = state.open ? Sessions.Routed()?.id ?? null : null;
      const list = filteredResults();
      if (state.open && hostId && list.length) {
        scheduleSelectForActive();
      } else if (list.length === 0) {
        clearPreview();
        return;
      }
      refresh();
    } catch (error) {
      if (seq !== searchSeq) return;
      state.items = [];
      state.itemsRev += 1;
      state.active = 0;
      state.scrollTarget = null;
      state.searchState = "error";
      state.searchError = errorText(error) || "搜索失败";
      clearPreview();
    }
  }

  async function runSmartSearch(text: string, seq: number) {
    try {
      const catalog = readCatalogModels();
      const choice = resolveSmartModelChoice(
        readStoredSmartModel(),
        readComposerModel(),
        catalog,
      );
      const input: Record<string, unknown> = {
        query: text,
        limit: SMART_SEARCH_LIMIT,
        includeReasoning: true,
        includeTools: true,
        snippetLimit: SEARCH_SNIPPET_LIMIT,
      };
      if (choice.request) input.model = choice.request;
      const result = await callRpc<SmartSearchResult>(
        "smartSearch",
        input,
        RPC_TIMEOUT_SECONDS.smartSearch,
      );
      if (seq !== searchSeq) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("智能搜索结果格式异常");
      }
      state.items = result.items;
      state.itemsRev += 1;
      state.active = 0;
      state.scrollTarget = 0;
      state.searchState = "ready";
      state.searchError = "";
      state.smartTerms = Array.isArray(result.terms)
        ? result.terms.filter((term): term is string => typeof term === "string" && Boolean(term))
        : [];
      state.smartRewritten = Array.isArray(result.rewritten)
        ? result.rewritten.filter(
            (term): term is string => typeof term === "string" && Boolean(term),
          )
        : [];
      state.smartHitTerms = Array.isArray(result.hitTerms)
        ? result.hitTerms.filter(
            (term): term is string => typeof term === "string" && Boolean(term),
          )
        : [];
      state.smartHitGroups = Array.isArray(result.hitGroups)
        ? result.hitGroups
            .filter(
              (group): group is { name: string; terms: string[] } =>
                Boolean(group) &&
                typeof group === "object" &&
                typeof (group as { name?: unknown }).name === "string" &&
                Boolean((group as { name?: string }).name) &&
                Array.isArray((group as { terms?: unknown }).terms),
            )
            .map((group) => ({
              name: group.name,
              terms: group.terms.filter(
                (term): term is string => typeof term === "string" && Boolean(term),
              ),
            }))
            .filter((group) => group.terms.length > 0)
        : [];
      const rawModel = result.modelUsed as unknown;
      let modelUsed: SmartModelInfo | null = null;
      if (rawModel && typeof rawModel === "object") {
        const record = rawModel as Record<string, unknown>;
        if (typeof record.providerID === "string" && typeof record.id === "string") {
          modelUsed = {
            providerID: record.providerID,
            id: record.id,
            name:
              typeof record.name === "string" && record.name
                ? record.name
                : `${record.providerID}/${record.id}`,
            ...(typeof record.variant === "string" && record.variant
              ? { variant: record.variant }
              : {}),
          };
        }
      }
      state.smartModelUsed = modelUsed;
      state.smartModelLabel =
        smartModelUsedLabel(modelUsed, catalog) || smartModelChrome().effectiveLabel;
      state.smartDegraded = result.degraded === true;
      state.smartReason = typeof result.reason === "string" ? result.reason : "";
      const hostId = state.open ? Sessions.Routed()?.id ?? null : null;
      const list = filteredResults();
      if (state.open && hostId && list.length) {
        scheduleSelectForActive();
      } else if (list.length === 0) {
        clearPreview();
        return;
      }
      refresh();
    } catch (error) {
      if (seq !== searchSeq) return;
      state.items = [];
      state.itemsRev += 1;
      state.active = 0;
      state.scrollTarget = null;
      state.searchState = "error";
      state.searchError = errorText(error) || "智能搜索失败";
      clearSmartMeta();
      clearPreview();
    }
  }

  function submitField() {
    if (state.searchMode === "smart" && state.searchState !== "ready") {
      submitSmartSearch();
      return;
    }
    openActive();
  }

  /** 智能模式手动提交当前输入（Enter / 搜索按钮）。 */
  function submitSmartSearch() {
    if (state.searchMode !== "smart" || state.searchState === "loading") return;
    const text = (state.query || editor.Text()).trim();
    if (!text) return;
    if (state.query !== text) state.query = text;
    startSearchNow(text);
    requestEditorFocus(false);
  }

  function setSearchMode(next: SearchMode) {
    if (state.searchMode === next) return;
    state.searchMode = next;
    clearSmartMeta();
    clearSearchTimer();
    invalidateSelectTimer();
    searchSeq += 1;
    state.searchError = "";
    state.items = [];
    state.itemsRev += 1;
    state.active = 0;
    state.scrollTarget = null;
    clearPreview();
    if (!state.query.trim()) {
      state.searchState = "idle";
      refresh();
      requestEditorFocus(false);
      return;
    }
    if (next === "smart") {
      // 切到智能化不自动发请求；等用户按 Enter 或点击「搜索」。
      state.searchState = "idle";
      refresh();
      requestEditorFocus(true);
      return;
    }
    startSearchNow(state.query.trim());
    requestEditorFocus(false);
  }

  function retrySearch() {
    const text = state.query.trim();
    if (!text) return;
    startSearchNow(text);
  }

  // ---------- 选中项与详情预览 ----------

  function scheduleSelectForActive() {
    invalidateSelectTimer();
    const item = activeItem();
    if (!item || !state.open) return;
    const hostId = Sessions.Routed()?.id ?? null;
    if (!hostId) return;
    const seq = selectSeq;
    const query = state.query.trim();
    const filter = state.filter;
    const mode = state.searchMode;
    const terms = effectiveSearchTerms(
      state.searchMode,
      state.smartTerms,
      state.query,
      state.smartHitTerms,
    );
    const segmentId = item.segmentId;
    selectTimer = later(() => {
      selectTimer = null;
      if (seq !== selectSeq || !state.open) return;
      if (state.query.trim() !== query || state.filter !== filter) return;
      if (state.searchMode !== mode) return;
      if ((Sessions.Routed()?.id ?? null) !== hostId) return;
      const cur = activeItem();
      if (!cur || cur.segmentId !== segmentId) return;
      applySelection(cur, query, hitsFor(cur), hostId, terms);
    }, SELECT_DEBOUNCE_MS);
  }

  function startSummaryLoad(sessionId: string, notify = true) {
    const token = ++summarySeq;
    state.summaryCache.set(sessionId, {
      state: "loading",
      data: null,
      error: "",
      token,
    });
    if (notify) refresh();
    void loadSummary(sessionId, token);
  }

  async function loadSummary(sessionId: string, token: number) {
    try {
      const result = await callRpc<SummaryResult>(
        "summary",
        { sessionId },
        RPC_TIMEOUT_SECONDS.summary,
      );
      const entry = state.summaryCache.get(sessionId);
      if (!entry || entry.token !== token) return;
      if (!result || typeof result.source !== "string") {
        throw new Error("摘要数据格式异常");
      }
      state.summaryCache.set(sessionId, {
        state: "ready",
        data: result,
        error: "",
        token,
      });
      refresh();
    } catch (error) {
      const entry = state.summaryCache.get(sessionId);
      if (!entry || entry.token !== token) return;
      state.summaryCache.set(sessionId, {
        state: "error",
        data: null,
        error: errorText(error) || "摘要加载失败",
        token,
      });
      refresh();
    }
  }

  function ensureDetailPanel(hostId: string) {
    if (Layout.PanelState("detail", hostId) !== "visible") {
      Layout.OpenPanel("detail", { sessionId: hostId, mode: "select" });
      task.defer(() => {
        if (state.open) requestEditorFocus(false);
      });
    }
    startPanelWatch();
  }

  function retrySummary(sessionId: string) {
    startSummaryLoad(sessionId);
  }

  function applySelection(
    item: SearchItem,
    query: string,
    hits: SearchItem[],
    hostId: string | null,
    terms?: readonly string[],
  ) {
    invalidateSelectTimer();

    if (hostId) {
      state.selectionHostId = hostId;
      state.selection = selectionFor(query, item, Date.now(), hits, terms);
      ensureDetailPanel(hostId);
    } else {
      state.selectionHostId = null;
      state.selection = selectionFor(query, item, Date.now(), hits, terms);
    }

    state.expanded = false;
    state.detailMode = "preview";
    if (state.streamKey !== null || state.stream !== null) streamSeq += 1;
    state.streamKey = null;
    state.stream = null;

    // 摘要按会话缓存：同会话切命中/切回已缓存会话都不重复请求；新会话只显示自己的加载态。
    const summaryEntry = state.summaryCache.get(item.sessionId);
    if (!summaryEntry || summaryEntry.state === "idle") {
      startSummaryLoad(item.sessionId, false);
    }

    // 原文按片段请求；同会话切命中时保留上一份文本淡化显示，换会话不显示旧会话原文。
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

  async function loadRead(item: SearchItem, token: number) {
    try {
      const result = await callRpc<ReadResult>(
        "read",
        { segmentId: item.segmentId },
        RPC_TIMEOUT_SECONDS.read,
      );
      if (token !== readSeq) return;
      if (!result || typeof result.text !== "string") {
        throw new Error("原文数据格式异常");
      }
      state.readText = result.text;
      state.readSessionId = item.sessionId;
      state.readSegmentId = item.segmentId;
      state.readTargetId = item.segmentId;
      state.readState = "ready";
      state.readError = "";
      refresh();
    } catch (error) {
      if (token !== readSeq) return;
      state.readText = "";
      state.readSessionId = item.sessionId;
      state.readSegmentId = item.segmentId;
      state.readTargetId = item.segmentId;
      state.readState = "error";
      state.readError = errorText(error) || "原文加载失败";
      refresh();
    }
  }

  function retryRead() {
    const item = currentHit();
    if (!item) return;
    const token = ++readSeq;
    state.readTargetId = item.segmentId;
    state.readText = "";
    state.readSessionId = item.sessionId;
    state.readSegmentId = item.segmentId;
    state.readState = "loading";
    state.readError = "";
    refresh();
    void loadRead(item, token);
  }

  function moveActive(delta: number) {
    const list = filteredResults();
    if (!list.length) return;
    const current = clampIndex(state.active, list.length);
    const next = stepIndex(current, delta, list.length);
    if (next === current) return;
    state.active = next;
    state.scrollTarget = next;
    if (state.open) scheduleSelectForActive();
    refresh();
  }

  /** 鼠标悬停只切换选中与预览，不触发列表自动滚动（scrollTarget 置空）。 */
  function hoverIndex(index: number) {
    const list = filteredResults();
    if (!list.length) return;
    const next = clampIndex(index, list.length);
    if (next === state.active) return;
    state.active = next;
    state.scrollTarget = null;
    if (state.open) scheduleSelectForActive();
    refresh();
  }

  function setFilter(next: OverlayFilter) {
    if (state.filter === next) return;
    state.filter = next;
    state.active = 0;
    state.scrollTarget = 0;
    invalidateSelectTimer();
    const list = filteredResults();
    if (!list.length) {
      clearPreview();
    } else {
      if (state.open && Sessions.Routed()) scheduleSelectForActive();
      refresh();
    }
    requestEditorFocus(false);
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
    if (listIndex >= 0) {
      state.active = listIndex;
      state.scrollTarget = listIndex;
    }
    applySelection(
      hit,
      selection.query,
      selection.hits,
      state.selectionHostId,
      selection.terms,
    );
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

  /** 打开会话标签后关闭浮层并清掉旧选中，避免浮层盖在新会话上或详情栏残留旧会话选择。 */
  function openSession(item: SearchItem) {
    try {
      const server = serverForSession(item.sessionId);
      const spec: { sessionId: string; focus: boolean; server?: string } = {
        sessionId: item.sessionId,
        focus: true,
      };
      if (server) spec.server = server;
      const tabId = Tabs.Open(spec);
      if (!tabId) throw new Error("未找到可打开的会话");
      closeOverlay();
      clearPreview();
    } catch (error) {
      Toast.Error("无法打开会话", errorText(error) || "未知错误");
    }
  }

  // ---------- 只读回放 ----------

  function createStreamState(sessionId: string, anchorSegmentId: number): StreamState {
    return {
      sessionId,
      anchorSegmentId,
      gen: ++streamGen,
      status: "loading",
      error: "",
      title: "",
      directory: "",
      total: 0,
      offset: 0,
      hasMore: false,
      items: [],
      loadingMore: "",
      pageError: "",
      pageErrorDirection: "",
      openThink: new Set<number>(),
      fullText: new Map<number, string>(),
      fullLimit: new Map<number, number>(),
      loadingText: new Set<number>(),
      scrollTarget: null,
      visibleFirst: null,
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
      const result = await callRpc<StreamResult>(
        "stream",
        {
          sessionId: stream.sessionId,
          anchorSegmentId: stream.anchorSegmentId,
          limit: STREAM_PAGE,
        },
        RPC_TIMEOUT_SECONDS.stream,
      );
      if (token !== streamSeq || state.stream !== stream) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("回放数据格式异常");
      }
      stream.title = result.title || "";
      stream.directory = result.directory || "";
      stream.total = Number(result.total) || 0;
      stream.offset = Number(result.offset) || 0;
      stream.items = result.items;
      stream.hasMore = hasMoreAfter(stream.offset, stream.items.length, stream.total);
      stream.pageError = "";
      stream.pageErrorDirection = "";
      stream.status = "ready";
      // 命中本身是思考片段时自动展开，避免回放初始把命中内容折叠隐藏。
      for (const entry of result.items) {
        if (entry.kind === "reasoning" && entry.segmentId === stream.anchorSegmentId) {
          stream.openThink.add(entry.segmentId);
        }
      }
      const blocks = groupBlocks(result.items);
      const anchorBlock = blocks.findIndex((block) =>
        block.some((item) => item.segmentId === stream.anchorSegmentId),
      );
      // 虚拟列表第一行是「加载更早」工具条，消息块从下标 1 开始。
      stream.scrollTarget = anchorBlock >= 0 ? anchorBlock + 1 : null;
      stream.visibleFirst = stream.scrollTarget;
      refresh();
    } catch (error) {
      if (token !== streamSeq || state.stream !== stream) return;
      stream.status = "error";
      stream.error = errorText(error) || "回放加载失败";
      refresh();
    }
  }

  function groupBlocks(items: readonly StreamItem[]): StreamItem[][] {
    const blocks: StreamItem[][] = [];
    for (const item of items) {
      const last = blocks[blocks.length - 1];
      if (last && last[0]?.messageId === item.messageId) last.push(item);
      else blocks.push([item]);
    }
    return blocks;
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

  function setVisibleFirst(index: number) {
    const stream = state.stream;
    if (!stream) return;
    const value = Math.trunc(Number(index));
    if (!Number.isFinite(value) || value < 0) return;
    stream.visibleFirst = value;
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
    stream.pageError = "";
    stream.pageErrorDirection = "";
    refresh();
    try {
      const result = await callRpc<StreamResult>(
        "stream",
        {
          sessionId: stream.sessionId,
          offset: target,
          limit: STREAM_PAGE,
        },
        RPC_TIMEOUT_SECONDS.stream,
      );
      if (token !== streamSeq || state.stream !== stream) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error("回放分页格式异常");
      }
      const oldBlockCount = groupBlocks(stream.items).length;
      const oldVisibleFirst = stream.visibleFirst;
      const oldAnchor = stream.anchorSegmentId;
      const merged = mergeStreamItems(stream.items, result.items);
      const newBlocks = groupBlocks(merged);
      const prepended = Math.max(0, newBlocks.length - oldBlockCount);

      stream.items = merged;
      stream.total = Number(result.total) || stream.total;
      if (direction === "before") {
        stream.offset = Number.isFinite(Number(result.offset))
          ? Math.max(0, Number(result.offset))
          : target;
      }
      stream.hasMore = hasMoreAfter(stream.offset, stream.items.length, stream.total);
      stream.loadingMore = "";
      stream.pageError = "";
      stream.pageErrorDirection = "";

      if (direction === "before") {
        // prepend 后保持阅读位置：把原首可见行按新增块数平移（或回落到命中锚点）。
        let nextFirst: number;
        if (oldVisibleFirst !== null) {
          nextFirst =
            oldVisibleFirst <= 0
              ? 0
              : Math.min(oldVisibleFirst + prepended, newBlocks.length + 1);
        } else {
          const anchorBlock = newBlocks.findIndex((block) =>
            block.some((item) => item.segmentId === oldAnchor),
          );
          nextFirst = anchorBlock >= 0 ? anchorBlock + 1 : 0;
        }
        stream.scrollTarget = nextFirst;
        stream.visibleFirst = nextFirst;
      }
      refresh();
    } catch (error) {
      if (token !== streamSeq || state.stream !== stream) return;
      stream.loadingMore = "";
      stream.pageError = errorText(error) || "分页加载失败";
      stream.pageErrorDirection = direction;
      refresh();
    }
  }

  function retryStreamPage() {
    const stream = state.stream;
    if (!stream || stream.status !== "ready" || stream.loadingMore) return;
    const direction = stream.pageErrorDirection;
    if (!direction) return;
    void loadStreamMore(direction);
  }

  async function toggleStreamText(item: StreamItem) {
    const stream = state.stream;
    if (!stream) return;
    if (stream.fullText.has(item.segmentId)) {
      stream.fullText.delete(item.segmentId);
      stream.fullLimit.delete(item.segmentId);
      refresh();
      return;
    }
    if (!item.truncated && item.text.length >= item.length) {
      stream.fullText.set(item.segmentId, item.text);
      stream.fullLimit.set(item.segmentId, STREAM_LINE_PAGE);
      refresh();
      return;
    }
    if (stream.loadingText.has(item.segmentId)) return;

    const token = streamSeq;
    stream.loadingText.add(item.segmentId);
    refresh();
    try {
      const result = await callRpc<ReadResult>(
        "read",
        { segmentId: item.segmentId },
        RPC_TIMEOUT_SECONDS.read,
      );
      if (token !== streamSeq || state.stream !== stream) return;
      if (!result || typeof result.text !== "string") {
        throw new Error("原文数据格式异常");
      }
      stream.fullText.set(item.segmentId, result.text);
      stream.fullLimit.set(item.segmentId, STREAM_LINE_PAGE);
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

  function showMoreLines(segmentId: number) {
    const stream = state.stream;
    if (!stream || !stream.fullText.has(segmentId)) return;
    const current = stream.fullLimit.get(segmentId) ?? STREAM_LINE_PAGE;
    stream.fullLimit.set(segmentId, current + STREAM_LINE_PAGE);
    refresh();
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
      openSession(item);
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
      openSession(item);
      return "open";
    }

    applySelection(
      item,
      query,
      hits,
      hostId,
      effectiveSearchTerms(
        state.searchMode,
        state.smartTerms,
        state.query,
        state.smartHitTerms,
      ),
    );
    startStream(item.sessionId, item.segmentId, key);
    if (state.open) requestEditorFocus(false);
    return "stream";
  }

  function openActive() {
    if (state.searchState !== "ready") return;
    const item = activeItem();
    if (!item) return;
    enterResult(item, state.query.trim(), hitsFor(item));
  }

  function onRowPress(index: number) {
    if (state.searchState !== "ready") return;
    const list = filteredResults();
    if (!list.length) return;
    const safe = clampIndex(index, list.length);
    const item = list[safe];
    if (!item) return;
    state.active = safe;
    state.scrollTarget = null;
    invalidateSelectTimer();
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

  function escapeRoot(sessionId: string) {
    if (state.open) closeOverlay();
    else closeDetail(sessionId);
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
    invalidateSelectTimer();
    clearFocusTimer();
    clearPanelPoll();
  });

  // ---------- 动作对象与贡献注册 ----------

  const overlayActions: OverlayActions = {
    close: closeOverlay,
    moveActive,
    hoverIndex,
    rowPress: onRowPress,
    submitActive: openActive,
    submitField,
    submitSearch: submitSmartSearch,
    setFilter,
    setSearchMode,
    setSmartModel,
    retrySearch,
  };

  const detailActions: DetailActions = {
    backToPreview,
    openSession,
    reloadStream,
    retryStreamPage,
    loadStreamMore: (direction) => void loadStreamMore(direction),
    toggleThink,
    toggleStreamText: (item) => void toggleStreamText(item),
    showMoreLines,
    setVisibleFirst,
    closeDetail,
    escapeRoot,
    retrySummary,
    retryRead,
    toggleExpanded,
    navigateHit,
    copyText,
    openStreamFromPreview,
  };

  ctx.AddSlot({
    id: "search-overlay",
    at: "window.overlay",
    order: 0,
    render: (view, props) => {
      const hostId = Sessions.Routed()?.id ?? "";
      const panelVisible =
        hostId !== "" && Layout.PanelState("detail", hostId) === "visible";
      const panelWidth = panelVisible ? Math.max(0, Layout.SideWidth()) : 0;
      const smart = state.searchMode === "smart";
      const smartMeta =
        smart &&
        state.searchState === "ready" &&
        (state.smartTerms.length > 0 ||
          state.smartRewritten.length > 0 ||
          state.smartHitTerms.length > 0 ||
          state.smartHitGroups.length > 0 ||
          state.smartReason.length > 0 ||
          state.smartModelLabel.length > 0);
      const geometry = overlayLayout({
        viewportWidth: props.width ?? 0,
        viewportHeight: props.height ?? 0,
        panelWidth,
        smart,
        smartMeta,
      });
      const chrome = smart ? smartModelChrome() : undefined;
      // 只用浮层自身状态作版本：预览摘要/原文加载引发的 refresh 不应重建浮层列表。
      const version = [
        state.open ? 1 : 0,
        state.query,
        state.filter,
        state.searchMode,
        state.active,
        state.searchState,
        state.searchError,
        state.itemsRev,
        state.smartTerms.join("\u0001"),
        state.smartRewritten.join("\u0001"),
        state.smartHitTerms.join("\u0001"),
        state.smartHitGroups
          .map((group) => `${group.name}:${group.terms.join(",")}`)
          .join("\u0002"),
        state.smartModelLabel,
        state.smartDegraded ? 1 : 0,
        state.smartReason,
        chrome?.value ?? "",
        chrome?.effectiveLabel ?? "",
        modelsRev,
        geometry.viewportWidth,
        geometry.viewportHeight,
        geometry.panelWidth,
        geometry.cardLeft,
        geometry.cardTop,
        geometry.cardWidth,
        geometry.maxCardHeight,
        geometry.listMaxHeight,
        geometry.filtersWrap ? 1 : 0,
      ].join("|");
      return view.Memo("search-overlay", version, () =>
        renderOverlay(state, editor, geometry, overlayActions, chrome),
      );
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
        [
          repaint.Version(),
          state.detailMode,
          state.streamKey ?? "",
          props.width,
          props.height,
          props.placement,
        ].join("|"),
        () =>
          renderDetail(
            {
              state,
              summaryFor: (sessionId) => state.summaryCache.get(sessionId) ?? null,
            },
            props,
            detailActions,
          ),
      ),
  });

  // 入口放在会话顶部标题行动作区（session.header），与原生查找/上下文/详情按钮同排；
  // 不使用 AddTitlebarItem：Desktop 2.6.7 垂直布局标题栏缓存指纹漏掉插件表面版本，
  // 会导致图标加载/重载后消失。
  ctx.AddSlot({
    id: "search-header",
    at: "session.header",
    order: 5,
    render: (view) => {
      const version = [repaint.Version(), state.open ? 1 : 0].join("|");
      return view.Memo("search-header", version, () =>
        ui.row({ key: "search-header-action", align: "center" }, [
          ui.button({
            key: "search-header-button",
            text: "全文",
            icon: "glasses",
            help: "全文检索全部会话（Ctrl/Cmd+Shift+G）",
            variant: state.open ? "ghost" : "ghost-muted",
            size: "small",
            pressed: state.open,
            onPress: toggleOverlay,
          }),
        ]),
      );
    },
  });

  ctx.AddCommand({
    id: "search",
    title: "全文检索：搜索全部会话",
    description: "打开非模态搜索浮层，主界面保持可见",
    keywords: "search find 全文 检索 索引 allsearch overlay",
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
    keywords: "search index 全文 检索 索引 状态 allsearch",
    group: "搜索",
    section: "general",
    run: async () => {
      try {
        const status = await callRpc<StatusResult>("status", {}, RPC_TIMEOUT_SECONDS.status);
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

  ctx.AddSetting({
    id: "smart-model",
    title: "大模型模糊搜索所用模型",
    description:
      "搜索浮层开启「智能模糊」时使用；默认跟随当前会话模型，固定后重启仍保留。",
    keywords: "smart llm model 模糊 智能 模型",
    render: (view) => {
      const version = [
        repaint.Version(),
        smartModelStore.Version(),
        readStoredSmartModel(),
        modelsRev,
        smartModelChrome().effectiveLabel,
      ].join("|");
      return view.Memo("smart-model-setting", version, () => {
        const chrome = smartModelChrome();
        const options = chrome.options.length
          ? chrome.options
          : buildModelOptionsFromServices();
        // AddSetting 的 render 只画右侧控件；标题/说明由宿主设置行渲染，避免嵌套 settingsList 撑坏布局。
        // view.Memo 会把返回的根节点 key 改成 memo key；必须包一层容器，
        // 否则 select 的 key 被覆盖，下拉菜单找不到 `<key>-trigger` 锚点而无法展开。
        return ui.row(
          { key: "smart-model-setting-control", align: "center" },
          [
            ui.select({
              key: "smart-model-setting-select",
              w: 260,
              value: chrome.value,
              options,
              onChange: (event) => setSmartModel(String(event.value ?? "")),
            }),
          ],
        );
      });
    },
  });
});
