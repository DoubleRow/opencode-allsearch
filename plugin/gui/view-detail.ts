import ui from "@opencode/ui";

import {
  PREVIEW_LINES,
  STREAM_LINE_PAGE,
  clampIndex,
  collapseLines,
  formatWhen,
  kindLabel,
  paginateText,
  projectName,
  selectionHit,
  sourceLabel,
  termsOf,
  type SearchItem,
  type Selection,
} from "./model";
import type { GuiState, SummaryEntry } from "./types";
import { renderStreamBody, type StreamActions } from "./view-stream";
import {
  codeTextLines,
  compactNodes,
  errorNode,
  infoRow,
  loadingNode,
} from "./view-shared";

export interface DetailModel {
  state: GuiState;
  summaryFor(sessionId: string): SummaryEntry | null;
}

export interface DetailActions extends StreamActions {
  closeDetail(sessionId: string): void;
  /** Esc：浮层打开时只关浮层，否则关闭详情面板。 */
  escapeRoot(sessionId: string): void;
  retrySummary(sessionId: string): void;
  retryRead(): void;
  toggleExpanded(): void;
  navigateHit(delta: number): void;
  copyText(): void;
  openStreamFromPreview(): void;
}

function renderSummaryBlock(
  sessionId: string,
  entry: SummaryEntry | null,
  narrow: boolean,
  actions: DetailActions,
): UiNode {
  const children: UiNode[] = [];
  children.push(
    ui.row({ key: "summary-label", gap: 8, align: "center", w: "full" }, [
      ui.text("上下文", { size: 11, color: "text-faint", noWrap: true, grow: 1 }),
      entry?.state === "ready" && entry.data?.source
        ? ui.badge({
            key: "summary-source",
            text: sourceLabel(entry.data.source),
            variant: "subtle",
          })
        : null,
    ]),
  );

  if (entry?.state === "error") {
    children.push(
      errorNode(`摘要加载失败：${entry.error}`, () => actions.retrySummary(sessionId)),
    );
  } else if (entry?.state === "ready" && entry.data) {
    const summary = entry.data;
    const labelWidth = narrow ? 46 : 56;
    children.push(
      ui.col(
        {
          key: "summary-card",
          w: "full",
          gap: 6,
          pad: narrow ? 8 : 10,
          fill: "surface-1",
          border: "border-weak",
          radius: 8,
        },
        [
          infoRow(
            "大项目",
            `${summary.project || "(未知项目)"} · ${summary.sessionCount} 个会话`,
            labelWidth,
          ),
          infoRow("当时在做", summary.doing || "（无）", labelWidth),
          infoRow("解决", summary.solved || "（无）", labelWidth),
        ],
      ),
    );
  } else {
    children.push(loadingNode("正在加载摘要…"));
  }
  return ui.col({ key: "summary", w: "full", gap: 6 }, compactNodes(children));
}

function renderHitText(
  hit: SearchItem,
  selection: Selection,
  terms: readonly string[],
  state: GuiState,
  narrow: boolean,
  actions: DetailActions,
): UiNode[] {
  const children: UiNode[] = [];
  children.push(
    ui.row({ key: "hit-label", gap: 8, align: "center", wrap: true, w: "full" }, [
      ui.text("命中原文", { size: 11, color: "text-faint", noWrap: true, grow: 1 }),
      ui.button({
        key: "open-stream",
        text: "展开为只读回放 ›",
        variant: "ghost",
        size: "small",
        onPress: actions.openStreamFromPreview,
      }),
    ]),
  );

  const readError = state.readState === "error" && state.readTargetId === hit.segmentId;
  if (readError) {
    children.push(errorNode(`原文加载失败：${state.readError}`, actions.retryRead));
  } else {
    const ready = state.readState === "ready" && state.readSegmentId === hit.segmentId;
    const loading = state.readState === "loading";
    if (ready) {
      const collapsed = collapseLines(state.readText, false, PREVIEW_LINES);
      const page = state.expanded
        ? paginateText(state.readText, 0, STREAM_LINE_PAGE)
        : null;
      const visibleLines = page ? page.lines : collapsed.visible;
      children.push(
        ui.col(
          {
            key: "hit-box",
            w: "full",
            gap: 2,
            pad: narrow ? 8 : 10,
            fill: "surface-1",
            border: "border-weak",
            radius: 8,
          },
          codeTextLines(visibleLines, terms, "hit-line"),
        ),
      );
      if (collapsed.canExpand) {
        children.push(
          ui.row({ key: "hit-more", gap: 8, align: "center", wrap: true, w: "full" }, [
            ui.text(
              state.expanded
                ? page?.hasMore
                  ? `已展开前 ${page.nextOffset} / 共 ${page.total} 段，完整内容请进只读回放`
                  : `共 ${page?.total ?? collapsed.total} 段`
                : `… 还有 ${collapsed.hidden} 行`,
              {
                size: 11,
                color: "text-faint",
                noWrap: true,
                grow: 1,
              },
            ),
            ui.button({
              key: "toggle-expanded",
              text: state.expanded ? "收起" : `展开全部（共 ${collapsed.total} 行）`,
              variant: "ghost",
              size: "small",
              onPress: actions.toggleExpanded,
            }),
          ]),
        );
      }
    } else if (loading && state.readText && state.readSessionId === hit.sessionId) {
      // 同会话切换命中时保留上一份原文淡化过渡；换会话不显示旧内容，避免误认。
      const lines = collapseLines(state.readText, false, PREVIEW_LINES);
      children.push(
        ui.col(
          {
            key: "hit-box-stale",
            w: "full",
            gap: 2,
            pad: narrow ? 8 : 10,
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
      ui.row({ key: "hit-nav", gap: 8, align: "center", wrap: true, w: "full" }, [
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
          onPress: () => actions.navigateHit(-1),
        }),
        ui.button({
          key: "hit-next",
          text: "↓ 下一条",
          variant: "ghost",
          size: "small",
          disabled: hitIndex >= selection.hits.length - 1,
          onPress: () => actions.navigateHit(1),
        }),
      ]),
    );
  }

  return children;
}

export function renderDetail(
  model: DetailModel,
  props: PanelProps,
  actions: DetailActions,
): UiNode {
  const state = model.state;
  const narrow = props.width < 380 || props.placement === "mobile";
  const selection =
    state.selectionHostId === props.sessionId ? state.selection : null;
  const hit = selectionHit(selection);
  const inStream =
    state.detailMode === "stream" && state.stream !== null && hit !== undefined;
  const terms = selection?.terms?.length
    ? selection.terms
    : termsOf(selection?.query ?? "");
  const bodyPad = narrow ? 10 : 14;

  const header = ui.row(
    {
      key: "detail-head",
      gap: 8,
      align: "center",
      w: "full",
      px: bodyPad,
      py: narrow ? 8 : 10,
    },
    compactNodes([
      ui.icon("magnifying-glass", { key: "detail-icon", size: 14, color: "text-weak" }),
      ui.text(inStream ? "全文检索 · 回放" : "全文检索 · 详情", {
        key: "detail-title",
        size: 12,
        color: "text-base",
        weight: "semibold",
        noWrap: true,
        truncate: true,
        grow: 1,
        shrink: true,
        minW: 0,
      }),
      !narrow && selection && selection.hits.length > 1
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
        onPress: () => actions.closeDetail(props.sessionId),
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
    // 回放模式不拦截上下键：把方向键留给滚动容器，避免一按就退出回放并跳命中。
    keys: inStream ? ["Escape"] : ["Escape", "ArrowUp", "ArrowDown"],
    onKey: (event) => {
      if (event.keyName === "Escape") actions.escapeRoot(props.sessionId);
      else if (!inStream && event.keyName === "ArrowDown") actions.navigateHit(1);
      else if (!inStream && event.keyName === "ArrowUp") actions.navigateHit(-1);
    },
  };

  if (!hit || !selection) {
    return ui.frame(rootProps, [
      header,
      ui.divider({ key: "detail-empty-div" }),
      ui.col({ key: "detail-empty", w: "full", pad: narrow ? 10 : 16 }, [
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
      {
        key: "stream-foot",
        gap: 8,
        align: "center",
        wrap: true,
        w: "full",
        px: bodyPad,
        py: narrow ? 8 : 10,
      },
      compactNodes([
        ui.button({
          key: "stream-open",
          text: "在标签页打开",
          variant: "contrast",
          size: "small",
          onPress: () => actions.openSession(hit),
        }),
        ui.button({
          key: "stream-back-foot",
          text: "返回预览",
          variant: "neutral",
          size: "small",
          onPress: actions.backToPreview,
        }),
        !narrow ? ui.spacer({ key: "stream-foot-spacer" }) : null,
        !narrow
          ? ui.text("只读 · 不影响主会话", {
              key: "stream-foot-hint",
              size: 11,
              color: "text-faint",
              noWrap: true,
            })
          : null,
      ]),
    );
    return ui.frame(rootProps, [
      header,
      ui.divider({ key: "stream-head-div" }),
      renderStreamBody(stream, props, hit, terms, actions),
      ui.divider({ key: "stream-foot-div" }),
      streamFoot,
    ]);
  }

  const summaryEntry = model.summaryFor(hit.sessionId);
  const project = summaryEntry?.data?.project || projectName(hit.directory);
  const projectPill = ui.row(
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
  );
  const timeNode = ui.text(formatWhen(hit.ts), {
    key: "hit-time",
    size: 11,
    color: "text-faint",
    noWrap: true,
  });
  const meta = narrow
    ? ui.col({ key: "detail-meta", gap: 4, w: "full" }, [projectPill, timeNode])
    : ui.row({ key: "detail-meta", gap: 8, align: "center", w: "full" }, [
        projectPill,
        ui.spacer({ key: "meta-spacer" }),
        timeNode,
      ]);

  const badges = ui.row(
    { key: "detail-badges", gap: 6, align: "center", wrap: true, w: "full" },
    compactNodes([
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
    ]),
  );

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
    hit.reason
      ? ui.row({ key: "hit-reason", gap: 6, align: "start", w: "full" }, [
          ui.text("AI 理由", {
            key: "hit-reason-label",
            size: 11,
            color: "text-faint",
            noWrap: true,
          }),
          ui.text(hit.reason, {
            key: "hit-reason-text",
            size: 12,
            color: "text-weak",
            wrap: true,
            grow: 1,
            shrink: true,
          }),
        ])
      : null,
    renderSummaryBlock(hit.sessionId, summaryEntry, narrow, actions),
    ...renderHitText(hit, selection, terms, state, narrow, actions),
  ]);

  const busy = state.readState === "loading" || state.summaryCache.get(hit.sessionId)?.state === "loading";
  const previewFoot = ui.row(
    {
      key: "detail-foot",
      gap: 8,
      align: "center",
      wrap: true,
      w: "full",
      px: bodyPad,
      py: narrow ? 8 : 10,
    },
    compactNodes([
      ui.button({
        key: "open-session",
        text: "打开会话",
        variant: "contrast",
        size: "small",
        onPress: () => actions.openSession(hit),
      }),
      ui.button({
        key: "copy-text",
        text: "复制原文",
        variant: "neutral",
        size: "small",
        disabled: !(state.readState === "ready" && state.readText.length > 0),
        onPress: actions.copyText,
      }),
      !narrow ? ui.spacer({ key: "detail-foot-spacer" }) : null,
      !narrow
        ? ui.text(busy ? "加载中…" : "Esc 关闭", {
            key: "detail-foot-hint",
            size: 11,
            color: "text-faint",
            noWrap: true,
          })
        : null,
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
        gap: narrow ? 8 : 10,
        pad: bodyPad,
      },
      bodyNodes,
    ),
    ui.divider({ key: "detail-foot-div" }),
    previewFoot,
  ]);
}
