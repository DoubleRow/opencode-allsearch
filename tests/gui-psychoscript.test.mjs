import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  FILTERS,
  blockKind,
  clampIndex,
  collapseLines,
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
  paginateText,
  previewText,
  STREAM_LINE_PAGE,
  wrapLongLines,
  roleLabel,
  selectionFor,
  selectionHit,
  sourceLabel,
  stepIndex,
  termsOf,
} from "../plugin/gui/model.ts";

const item = (overrides = {}) => ({
  segmentId: 1,
  sessionId: "ses_a",
  messageId: "msg_1",
  kind: "assistant",
  ts: 1_700_000_000_000,
  title: "会话标题",
  directory: "/workspace/project",
  snippet: "连接池的实现",
  matchStart: 0,
  matchEnd: 3,
  score: 1,
  ...overrides,
});

const streamItem = (overrides = {}) => ({
  segmentId: 1,
  messageId: "msg_1",
  kind: "assistant",
  ts: 100,
  text: "正文",
  truncated: false,
  length: 2,
  ...overrides,
});

test("Psychoscript 清单与包导出符合 contract 1.22", () => {
  const root = new URL("../", import.meta.url);
  const toml = readFileSync(new URL("plugin/gui/plugin.toml", root), "utf8");
  assert.match(toml, /^id = "opencode-fine-search"$/m);
  assert.match(toml, /^contract = "1\.22"$/m);
  assert.match(toml, /^entry = "init\.ts"$/m);
  assert.match(toml, /^capabilities = \["server-rpc"\]$/m);
  assert.doesNotMatch(toml, /clipboard-read|server-write|network/);

  const pkg = JSON.parse(readFileSync(new URL("plugin/package.json", root), "utf8"));
  assert.equal(pkg.exports["./gui-experimental"], "./gui/plugin.toml");
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("gui"));
  assert.equal(pkg.version, "1.3.1");
});

test("筛选与选择移动到边界停住", () => {
  const items = [
    item({ segmentId: 1, kind: "assistant" }),
    item({ segmentId: 2, kind: "tool" }),
    item({ segmentId: 3, kind: "reasoning" }),
    item({ segmentId: 4, kind: "user" }),
  ];
  assert.deepEqual(
    FILTERS.map((option) => option.id),
    ["all", "assistant", "tool", "reasoning", "user"],
  );
  assert.equal(filterItems(items, "all").length, 4);
  assert.deepEqual(
    filterItems(items, "tool").map((entry) => entry.segmentId),
    [2],
  );
  assert.equal(filterLabel("user"), "提问");
  assert.equal(clampIndex(9, 4), 3);
  assert.equal(clampIndex(-2, 4), 0);
  assert.equal(clampIndex(0, 0), 0);
  assert.equal(stepIndex(3, 1, 4), 3);
  assert.equal(stepIndex(0, -1, 4), 0);
  assert.equal(stepIndex(1, 2, 4), 3);
});

test("同会话命中一起进 selection，并定位当前条", () => {
  const first = item({ segmentId: 1 });
  const second = item({ segmentId: 2 });
  const third = item({ segmentId: 3 });
  const other = item({ segmentId: 9, sessionId: "ses_b" });
  const selection = selectionFor("连接池", second, 1000, [first, second, third, other]);
  assert.equal(selection.query, "连接池");
  assert.equal(selection.at, 1000);
  assert.equal(selection.index, 1);
  assert.deepEqual(
    selection.hits.map((entry) => entry.segmentId),
    [1, 2, 3],
  );
  assert.equal(selectionHit(selection)?.segmentId, 2);
  assert.equal(selectionHit({ ...selection, index: 99 })?.segmentId, 3);
  assert.equal(selectionHit(null), undefined);
});

test("高亮、折叠、预览截断与标签口径", () => {
  const parts = highlightParts("OpenCode open code 连接池", ["open", "opencode", "连接"]);
  assert.equal(parts[0].text, "OpenCode");
  assert.equal(parts[0].hit, true);
  assert.ok(parts.some((part) => part.text === "连接" && part.hit));
  assert.equal(parts.map((part) => part.text).join(""), "OpenCode open code 连接池");

  const lines = Array.from({ length: 21 }, (_, index) => `line ${index + 1}`).join("\n");
  const collapsed = collapseLines(lines, false, 20);
  assert.equal(collapsed.total, 21);
  assert.equal(collapsed.visible.length, 20);
  assert.equal(collapsed.canExpand, true);
  assert.equal(collapsed.hidden, 1);
  assert.equal(collapseLines(lines, true, 20).visible.length, 21);

  const clipped = previewText("x".repeat(2500), 2000);
  assert.equal(clipped.clipped, true);
  assert.equal(clipped.text.length, 2000);
  assert.equal(previewText("abc").clipped, false);

  assert.deepEqual(termsOf("  连接池  向量 "), ["连接池", "向量"]);
  assert.equal(kindLabel("tool"), "工具输出");
  assert.equal(roleLabel("assistant"), "助手");
  assert.equal(sourceLabel("llm"), "LLM");
  assert.equal(sourceLabel("memory"), "记忆");
  assert.equal(sourceLabel("auto"), "自动");
  assert.match(formatWhen(1_700_000_000_000), /^\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatWhen(0), "");
});

test("回放分页合并与偏移", () => {
  const merged = mergeStreamItems(
    [
      streamItem({ segmentId: 900, ts: 100 }),
      streamItem({ segmentId: 3, ts: 300 }),
    ],
    [
      streamItem({ segmentId: 5, ts: 200 }),
      streamItem({ segmentId: 900, ts: 100 }),
    ],
  );
  assert.deepEqual(
    merged.map((entry) => entry.segmentId),
    [900, 5, 3],
  );
  assert.equal(nextOffset(40, 40, "before"), 0);
  assert.equal(nextOffset(80, 40, "before"), 40);
  assert.equal(nextOffset(40, 10, "after"), 50);
});

test("回放按消息分组、主角色与是否还有更后", () => {
  const blocks = groupStreamItems([
    streamItem({ segmentId: 1, messageId: "m1", kind: "reasoning", ts: 10 }),
    streamItem({ segmentId: 2, messageId: "m1", kind: "assistant", ts: 11 }),
    streamItem({ segmentId: 3, messageId: "m2", kind: "user", ts: 20 }),
    streamItem({ segmentId: 4, messageId: "m2", kind: "assistant", ts: 21 }),
    streamItem({ segmentId: 5, messageId: "m3", kind: "tool", ts: 30 }),
  ]);
  assert.deepEqual(
    blocks.map((block) => block.messageId),
    ["m1", "m2", "m3"],
  );
  assert.deepEqual(blocks[1].items.map((entry) => entry.segmentId), [3, 4]);
  assert.equal(blockKind(blocks[0]), "assistant");
  assert.equal(blockKind(blocks[1]), "user");
  assert.equal(blockKind(blocks[2]), "tool");

  assert.equal(hasMoreAfter(0, 40, 100), true);
  assert.equal(hasMoreAfter(40, 60, 100), false);
  assert.equal(hasMoreAfter(80, 20, 100), false);
});

test("浮层卡片避让右侧详情栏并限制最大高度", () => {
  const wide = overlayLayout({ viewportWidth: 1600, viewportHeight: 1000, panelWidth: 480 });
  assert.equal(wide.panelWidth, 480);
  assert.equal(wide.cardWidth, 720);
  assert.ok(wide.cardLeft >= 8);
  assert.ok(wide.cardLeft + wide.cardWidth <= 1600 - 480);
  assert.ok(wide.maxCardHeight <= 760);
  assert.ok(wide.listMaxHeight > 0);

  assert.equal(wide.filtersWrap, false);
  assert.ok(wide.cardTop > 0 && wide.cardTop <= 64);
  assert.equal(wide.listMaxHeight, wide.maxCardHeight - wide.chromeHeight);

  const narrow = overlayLayout({ viewportWidth: 800, viewportHeight: 600, panelWidth: 560 });
  assert.equal(narrow.panelWidth, 560);
  assert.ok(narrow.cardWidth <= 800 - 560 - 16);
  assert.ok(narrow.cardLeft + narrow.cardWidth <= 800 - 560);
  assert.ok(narrow.maxCardHeight <= 600 - 88);
  assert.equal(narrow.filtersWrap, true);
  assert.ok(narrow.chromeHeight > wide.chromeHeight);

  // 未开详情栏时按整窗居中。
  const full = overlayLayout({ viewportWidth: 1200, viewportHeight: 800, panelWidth: 0 });
  assert.equal(full.cardLeft, Math.round((1200 - 720) / 2));
  assert.equal(full.cardWidth, 720);
});

test("回放长文本按行与超长行分页，避免单个虚拟行节点过大", () => {
  const chunks = wrapLongLines("a".repeat(4500), 2000);
  assert.deepEqual(
    chunks.map((line) => line.length),
    [2000, 2000, 500],
  );
  assert.equal(chunks.join("").length, 4500);

  const many = Array.from({ length: 130 }, (_, index) => `line-${index}`).join("\n");
  const first = paginateText(many, 0, STREAM_LINE_PAGE);
  assert.equal(first.total, 130);
  assert.equal(first.lines.length, 120);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 120);
  const second = paginateText(many, first.nextOffset, STREAM_LINE_PAGE);
  assert.equal(second.lines.length, 10);
  assert.equal(second.hasMore, false);
  assert.equal(second.lines[9], "line-129");

  const single = paginateText("x".repeat(5000), 0, STREAM_LINE_PAGE);
  assert.equal(single.total, 3);
  assert.equal(single.lines.join("").length, 5000);
  assert.equal(single.hasMore, false);
});
