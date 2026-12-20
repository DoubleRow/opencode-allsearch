import ui from "@opencode/ui";

import {
  DISPLAY_CHARS,
  STREAM_LINE_PAGE,
  blockKind,
  formatWhen,
  groupStreamItems,
  paginateText,
  previewText,
  roleLabel,
  type SearchItem,
  type StreamBlock,
  type StreamItem,
} from "./model";
import type { StreamState } from "./types";
import {
  compactNodes,
  emptyNode,
  errorNode,
  lineNode,
  loadingNode,
} from "./view-shared";

export interface StreamActions {
  backToPreview(): void;
  openSession(item: SearchItem): void;
  reloadStream(): void;
  retryStreamPage(): void;
  loadStreamMore(direction: "before" | "after"): void;
  toggleThink(segmentId: number): void;
  toggleStreamText(item: StreamItem): void;
  showMoreLines(segmentId: number): void;
  setVisibleFirst(index: number): void;
}

function renderStreamItem(
  item: StreamItem,
  stream: StreamState,
  terms: readonly string[],
  actions: StreamActions,
): UiNode {
  const id = item.segmentId;
  const full = stream.fullText.get(id);
  const hasFull = typeof full === "string";
  const preview = previewText(item.text, DISPLAY_CHARS);
  const clipped = !hasFull && (preview.clipped || item.truncated);
  const loading = stream.loadingText.has(id);
  const limit = stream.fullLimit.get(id) ?? STREAM_LINE_PAGE;
  const page = hasFull
    ? paginateText(full, 0, limit)
    : paginateText(preview.text, 0, Number.MAX_SAFE_INTEGER);
  const shownLines = page.lines;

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
          onPress: () => actions.toggleStreamText(item),
        }),
      );
    }
    if (hasFull) {
      if (page.hasMore) {
        nodes.push(
          ui.button({
            key: `more-${id}`,
            text: `继续显示（已显示 ${page.nextOffset} / ${page.total} 段）`,
            variant: "ghost",
            size: "small",
            onPress: () => actions.showMoreLines(id),
          }),
        );
      }
      nodes.push(
        ui.button({
          key: `collapse-${id}`,
          text: "收起",
          variant: "ghost",
          size: "small",
          onPress: () => actions.toggleStreamText(item),
        }),
      );
    }
    return nodes.length
      ? [
          ui.row(
            { key: `controls-${id}`, gap: 8, align: "center", wrap: true, w: "full" },
            nodes,
          ),
        ]
      : [];
  }

  function lines(keyPrefix: string, color: SemanticToken, size = 13): UiNode[] {
    return shownLines.map((line, index) => {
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
          onPress: () => actions.toggleThink(id),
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
    return ui.col(
      { key: `item-${id}`, w: "full", gap: 4 },
      compactNodes([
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
            ui.col(
              { key: `tool-body-${id}`, w: "full", gap: 0, pad: 8 },
              lines(`tool-line-${id}`, "text-weak", 12),
            ),
          ],
        ),
        ...expandControls(),
      ]),
    );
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
  actions: StreamActions,
): UiNode {
  const kind = blockKind(block);
  const hit = block.items.some((item) => item.segmentId === stream.anchorSegmentId);
  const firstTs = block.items[0]?.ts ?? 0;
  const children: UiNode[] = [
    ui.row({ key: `block-head-${block.messageId}`, gap: 8, align: "center", wrap: true, w: "full" }, [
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
  for (const item of block.items) children.push(renderStreamItem(item, stream, terms, actions));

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
  actions: StreamActions,
): UiNode {
  const blocks = groupStreamItems(stream.items);
  const count = blocks.length + 2;
  const lastIndex = count - 1;
  const termsKey = terms.join("\u0001");

  function blockVersion(block: StreamBlock): string {
    const parts = block.items.map((item) => {
      const full = stream.fullText.get(item.segmentId);
      return [
        item.segmentId,
        item.kind,
        item.text.length,
        typeof full === "string" ? full.length : 0,
        stream.fullLimit.get(item.segmentId) ?? "",
        stream.loadingText.has(item.segmentId) ? 1 : 0,
        stream.openThink.has(item.segmentId) ? 1 : 0,
      ].join(":");
    });
    return `${parts.join(",")}|${termsKey}`;
  }

  const rowVersions: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (index === 0) rowVersions.push(`before:${stream.loadingMore}:${stream.offset}`);
    else if (index === lastIndex) {
      rowVersions.push(`after:${stream.loadingMore}:${stream.hasMore ? 1 : 0}`);
    } else {
      const block = blocks[index - 1];
      rowVersions.push(block ? blockVersion(block) : `empty-${index}`);
    }
  }

  function beforeRow(): UiNode {
    return ui.row(
      { key: "stream-before", w: "full", gap: 8, align: "center", wrap: true, px: 12, py: 4 },
      [
        ui.spacer({ key: "stream-before-spacer" }),
        ui.button({
          key: "load-before",
          text: stream.loadingMore === "before" ? "加载中…" : "加载更早",
          variant: "neutral",
          size: "small",
          disabled: stream.offset <= 0 || stream.loadingMore !== "",
          onPress: () => actions.loadStreamMore("before"),
        }),
      ],
    );
  }

  function afterRow(): UiNode {
    return ui.row(
      { key: "stream-after", w: "full", gap: 8, align: "center", wrap: true, px: 12, py: 4 },
      [
        ui.spacer({ key: "stream-after-spacer" }),
        ui.button({
          key: "load-after",
          text: stream.loadingMore === "after" ? "加载中…" : "加载更多",
          variant: "neutral",
          size: "small",
          disabled: !stream.hasMore || stream.loadingMore !== "",
          onPress: () => actions.loadStreamMore("after"),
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
    version: [
      stream.gen,
      stream.items.length,
      stream.offset,
      stream.total,
      stream.hasMore ? 1 : 0,
      stream.loadingMore,
      termsKey,
    ].join("|"),
    rowVersions,
    rowKey: (index) => {
      if (index === 0) return "stream-before";
      if (index === lastIndex) return "stream-after";
      return `block-${blocks[index - 1]?.messageId ?? index}`;
    },
    scrollToIndex: stream.scrollTarget ?? undefined,
    gap: 8,
    onVisibleRows: (event) => {
      if (typeof event.first === "number") actions.setVisibleFirst(event.first);
    },
    renderRow: (index) => {
      if (index === 0) return beforeRow();
      if (index === lastIndex) return afterRow();
      const block = blocks[index - 1];
      if (!block) return ui.spacer({ key: `block-empty-${index}` });
      return renderStreamBlock(block, stream, terms, actions);
    },
  });
}

export function renderStreamBody(
  stream: StreamState,
  props: PanelProps,
  hit: SearchItem,
  terms: readonly string[],
  actions: StreamActions,
): UiNode {
  const narrow = props.width < 380 || props.placement === "mobile";
  const topBar = ui.row(
    { key: "stream-bar", gap: 8, align: "center", wrap: true, w: "full", px: narrow ? 10 : 12, py: 8 },
    compactNodes([
      ui.button({
        key: "stream-back-top",
        text: "← 返回预览",
        variant: "neutral",
        size: "small",
        onPress: actions.backToPreview,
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
        minW: 0,
      }),
      ui.badge({ key: "stream-readonly", text: "只读回放", variant: "subtle" }),
      !narrow && stream.sessionId === props.sessionId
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
    children.push(errorNode(`回放加载失败：${stream.error}`, actions.reloadStream));
  } else {
    if (stream.pageError) {
      children.push(
        errorNode(`分页加载失败：${stream.pageError}`, actions.retryStreamPage),
      );
    }
    if (stream.total === 0 || stream.items.length === 0) {
      children.push(emptyNode("这个会话没有可回放的片段。"));
    } else {
      children.push(renderStreamList(stream, terms, actions));
    }
  }

  return ui.col(
    { key: "stream-body", w: "full", grow: 1, shrink: true, minH: 0, gap: 8 },
    compactNodes(children),
  );
}
