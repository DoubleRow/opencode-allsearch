import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  FILTERS,
  clampIndex,
  collapseLines,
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
  assert.equal(pkg.version, "1.3.0");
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
