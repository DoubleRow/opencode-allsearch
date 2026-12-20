import ui from "@opencode/ui";

import {
  FILTERS,
  RESULT_ROW_HEIGHT,
  clampIndex,
  filterItems,
  filterLabel,
  formatWhen,
  kindLabel,
  termsOf,
  type OverlayFilter,
  type OverlayLayout,
} from "./model";
import type { GuiState } from "./types";
import { compactNodes, emptyNode, errorNode, loadingNode, richNodes } from "./view-shared";

export interface OverlayActions {
  close(): void;
  moveActive(delta: number): void;
  hoverIndex(index: number): void;
  rowPress(index: number): void;
  submitActive(): void;
  setFilter(next: OverlayFilter): void;
  retrySearch(): void;
}

export function renderOverlay(
  state: GuiState,
  editor: Editor,
  geometry: OverlayLayout,
  actions: OverlayActions,
): UiNode | null {
  if (!state.open) return null;
  const list = filterItems(state.items, state.filter);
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
    body.push(errorNode(`搜索失败：${state.searchError}`, actions.retrySearch));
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
          ui.text("搜索中…", { size: 11, color: "text-faint", noWrap: true }),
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
        else if (event.keyName === "Enter") actions.submitActive();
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
          placeholder: "搜索全部会话正文…",
          size: "normal",
          icon: "magnifying-glass",
          clearable: true,
          grow: 1,
          shrink: true,
          minW: 0,
          keys: ["ArrowUp", "ArrowDown", "Escape"],
          onSubmit: () => actions.submitActive(),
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
            if (next) actions.setFilter(next);
          },
        }),
        geometry.filtersWrap ? null : ui.spacer({ key: "filter-spacer" }),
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
