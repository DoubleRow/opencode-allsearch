import ui from "@opencode/ui";

import {
  FILTERS,
  RESULT_ROW_HEIGHT,
  clampIndex,
  effectiveSearchTerms,
  filterItems,
  filterLabel,
  formatWhen,
  kindLabel,
  type OverlayFilter,
  type OverlayLayout,
  type SearchMode,
  type SmartModelChrome,
} from "./model";
import type { GuiState } from "./types";
import { compactNodes, emptyNode, errorNode, loadingNode, richNodes } from "./view-shared";

export interface OverlayActions {
  close(): void;
  moveActive(delta: number): void;
  hoverIndex(index: number): void;
  rowPress(index: number): void;
  submitActive(): void;
  /** 输入框/卡片上的回车：智能模式未出结果时提交搜索，否则执行两段式打开。 */
  submitField(): void;
  /** 智能模式「搜索」按钮：显式提交当前输入。 */
  submitSearch(): void;
  setFilter(next: OverlayFilter): void;
  setSearchMode(next: SearchMode): void;
  setSmartModel(value: string): void;
  retrySearch(): void;
}

const SMART_MODES: readonly { id: SearchMode; label: string }[] = [
  { id: "exact", label: "精确" },
  { id: "smart", label: "智能模糊" },
];

export function renderOverlay(
  state: GuiState,
  editor: Editor,
  geometry: OverlayLayout,
  actions: OverlayActions,
  modelChrome?: SmartModelChrome,
): UiNode | null {
  if (!state.open) return null;
  const smart = state.searchMode === "smart";
  const list = filterItems(state.items, state.filter);
  const active = clampIndex(state.active, list.length);
  const terms = effectiveSearchTerms(
    state.searchMode,
    state.smartTerms,
    state.query,
    state.smartHitTerms,
  );
  const trimmed = state.query.trim();
  const total = state.items.length;
  const chrome: SmartModelChrome = modelChrome ?? {
    value: "",
    options: [{ value: "", label: "跟随当前会话模型（自动）" }],
    effectiveLabel: "",
  };
  const countText = !trimmed
    ? ""
    : state.searchState === "loading" && total === 0
      ? ""
      : list.length === total
        ? `${list.length} 条`
        : `${list.length} / ${total} 条`;

  const hasSmartMeta =
    smart &&
    state.searchState === "ready" &&
    (state.smartTerms.length > 0 ||
      state.smartRewritten.length > 0 ||
      state.smartHitTerms.length > 0 ||
      state.smartHitGroups.length > 0 ||
      state.smartReason.length > 0 ||
      state.smartModelLabel.length > 0);

  const body: UiNode[] = [];
  if (hasSmartMeta) {
    const metaParts: string[] = [];
    const localTerms = state.smartTerms.length ? state.smartTerms : terms;
    if (localTerms.length) metaParts.push(`检索词：${localTerms.join(" · ")}`);
    const usedModel = state.smartModelLabel || chrome.effectiveLabel;
    if (usedModel) metaParts.push(`模型：${usedModel}`);
    const hitTextParts: string[] = [];
    if (state.smartHitGroups.length) {
      hitTextParts.push(
        `分组：${state.smartHitGroups
          .map((group) => `${group.name}(${group.terms.join("、")})`)
          .join(" / ")}`,
      );
    }
    if (state.smartHitTerms.length) {
      hitTextParts.push(`词：${state.smartHitTerms.join(" · ")}`);
    }
    body.push(
      ui.col(
        { key: "smart-meta", w: "full", px: 12, py: 4, gap: 2 },
        compactNodes([
          metaParts.length
            ? ui.text(metaParts.join("  ·  "), {
                key: "smart-meta-line",
                size: 11,
                color: "text-weak",
                wrap: true,
              })
            : null,
          hitTextParts.length
            ? ui.text(`实际命中：${hitTextParts.join("  ")}`, {
                key: "smart-hits",
                size: 11,
                color: "text-faint",
                noWrap: true,
                truncate: true,
                w: "full",
              })
            : null,
          state.smartRewritten.length
            ? ui.text(`改写：${state.smartRewritten.join(" / ")}`, {
                key: "smart-rewritten",
                size: 11,
                color: "text-faint",
                noWrap: true,
                truncate: true,
                w: "full",
              })
            : null,
          state.smartReason
            ? ui.text(state.smartReason, {
                key: "smart-reason",
                size: 11,
                color: state.smartDegraded ? "status-warning" : "text-faint",
                wrap: true,
              })
            : null,
        ]),
      ),
    );
  }
  if (!trimmed) {
    body.push(
      emptyNode(
        smart
          ? "用一句话描述你要找的内容（如：上次那个索引重建很慢的问题后来怎么解决的）。先在本地索引检索，再由 AI 筛选并精读。↑↓ 选择，Enter 回放/打开，Esc 关闭。"
          : "输入关键词，搜索全部会话正文。↑↓ 选择，Enter 回放/打开，Esc 关闭。",
      ),
    );
  } else if (state.searchState === "error") {
    body.push(
      errorNode(
        `${smart ? "智能搜索失败" : "搜索失败"}：${state.searchError}`,
        actions.retrySearch,
      ),
    );
  } else if (list.length === 0 && state.searchState === "loading") {
    body.push(loadingNode(smart ? "AI 正在筛选并精读候选（最多 2 次模型调用）…" : "正在搜索…"));
  } else if (list.length === 0 && smart && state.searchState === "idle") {
    body.push(emptyNode("输入完成后按 Enter 或点击「搜索」按钮开始智能检索。"));
  } else if (list.length === 0) {
    body.push(
      emptyNode(
        state.filter !== "all"
          ? `「${filterLabel(state.filter)}」下没有命中，试试「全部」。`
          : smart
            ? state.smartReason || "AI 没有找到相关片段，换个说法再试。"
            : "没有命中，换个关键词或更短的词。",
      ),
    );
  } else {
    const listHeight = Math.max(
      24,
      Math.min(geometry.listMaxHeight, list.length * RESULT_ROW_HEIGHT + 8),
    );
    // 键盘导航/新搜索/筛选才滚动（scrollTarget）；悬停只改 active 与选中底色。
    // virtualList 的内容版本不含预览加载；行版本只随 active 归属变化，避免整列表重建。
    body.push(
      ui.virtualList({
        key: "results",
        w: "full",
        h: listHeight,
        count: list.length,
        estimatedRowHeight: RESULT_ROW_HEIGHT,
        version: `${state.itemsRev}:${state.filter}:${terms.join("\u0001")}`,
        rowVersions: list.map((_, index) => (index === active ? "active" : "plain")),
        rowKey: (index) => String(list[index]?.segmentId ?? index),
        scrollToIndex: state.scrollTarget ?? undefined,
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
                if (event.entered) actions.hoverIndex(index);
              },
              onPress: () => actions.rowPress(index),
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
              item.snippet
                ? ui.rich(richNodes(item.snippet, terms), {
                    key: `row-snip-${item.segmentId}`,
                    size: 12,
                    color: "text-weak",
                    noWrap: true,
                    truncate: true,
                    w: "full",
                  })
                : ui.text("选中查看命中上下文", {
                    key: `row-snip-${item.segmentId}`,
                    size: 11,
                    color: "text-faint",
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
          ui.text(smart ? "AI 检索中…" : "搜索中…", {
            size: 11,
            color: "text-faint",
            noWrap: true,
          }),
        ])
      : null;

  const card = ui.frame(
    {
      key: "card",
      pin: { left: geometry.cardLeft, top: geometry.cardTop },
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
      keys: ["Enter", "Escape", "ArrowUp", "ArrowDown"],
      onKey: (event) => {
        if (event.keyName === "Escape") actions.close();
        else if (event.keyName === "Enter") actions.submitField();
        else if (event.keyName === "ArrowDown") actions.moveActive(1);
        else if (event.keyName === "ArrowUp") actions.moveActive(-1);
      },
    },
    compactNodes([
      ui.row({ key: "search-head", gap: 8, align: "center", px: 12, py: 10, w: "full" }, [
        ui.icon("magnifying-glass", { key: "search-icon", size: 14, color: "text-weak" }),
        ui.field({
          key: "search-field",
          editor,
          placeholder: smart
            ? "用一句话描述你要找的内容，按 Enter 或点「搜索」…"
            : "搜索全部会话正文…",
          size: "normal",
          icon: "magnifying-glass",
          clearable: true,
          grow: 1,
          shrink: true,
          minW: 0,
          keys: ["ArrowUp", "ArrowDown", "Escape"],
          onSubmit: () => actions.submitField(),
        }),
        smart
          ? ui.button({
              key: "smart-search-button",
              text: "搜索",
              variant: "contrast",
              size: "small",
              onPress: actions.submitSearch,
            })
          : null,
        busy,
        ui.keybind({ key: "esc-chip", keys: "Esc" }),
      ]),
      ui.divider({ key: "div-head" }),
      ui.row({ key: "search-filters", gap: 8, align: "center", px: 12, py: 8, w: "full", wrap: true }, [
        ui.segmented({
          key: "mode-seg",
          items: SMART_MODES.map((option) => ({ id: option.id, label: option.label })),
          value: state.searchMode,
          showLabels: true,
          onChange: (event) => {
            const next = SMART_MODES.find((option) => option.id === event.value)?.id;
            if (next) actions.setSearchMode(next);
          },
        }),
        ui.segmented({
          key: "filter-seg",
          items: FILTERS.map((option) => ({ id: option.id, label: option.label })),
          value: state.filter,
          showLabels: true,
          onChange: (event) => {
            const next = FILTERS.find((option) => option.id === event.value)?.id;
            if (next) actions.setFilter(next);
          },
        }),
        geometry.filtersWrap ? null : ui.spacer({ key: "filter-spacer" }),
        countText
          ? ui.text(countText, { key: "result-count", size: 11, color: "text-faint", noWrap: true })
          : null,
      ]),
      smart
        ? ui.row(
            { key: "smart-bar", gap: 8, align: "center", px: 12, pb: 8, w: "full", wrap: true },
            compactNodes([
              ui.text("模型", {
                key: "smart-model-label",
                size: 11,
                color: "text-faint",
                noWrap: true,
              }),
              ui.select({
                key: "smart-model-select",
                w: Math.max(110, Math.min(210, geometry.cardWidth - 96)),
                value: chrome.value,
                options: chrome.options,
                onChange: (event) => actions.setSmartModel(String(event.value ?? "")),
              }),
              ui.text(`生效：${chrome.effectiveLabel}`, {
                key: "smart-model-effective",
                size: 11,
                color: "text-faint",
                noWrap: true,
                truncate: true,
                grow: 1,
                shrink: true,
              }),
            ]),
          )
        : null,
      ui.divider({ key: "div-filters" }),
      ui.col({ key: "search-body", w: "full", gap: 0 }, body),
      ui.divider({ key: "div-foot" }),
      ui.row({ key: "search-foot", gap: 8, align: "center", px: 12, py: 6, w: "full" }, [
        ui.text(
          smart
            ? "Enter 提交/打开 · ↑↓ 预览 · 搜索按钮触发智能检索 · Esc 关闭"
            : "↑↓ 预览 · Enter 回放/打开 · Esc 关闭",
          {
          size: 11,
          color: "text-faint",
          noWrap: true,
          truncate: true,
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
        onPress: actions.close,
      }),
      card,
    ],
  );
}
