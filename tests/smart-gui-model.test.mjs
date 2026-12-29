import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  buildModelOptions,
  effectiveSearchTerms,
  encodeModelChoice,
  overlayChromeHeight,
  parseModelChoice,
  resolveSmartModelChoice,
  selectionFor,
  smartModelUsedLabel,
} from "../plugin/gui/model.ts";

const catalog = [
  {
    providerId: "opencode-go",
    modelId: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    providerName: "OpenCode Go",
  },
  {
    providerId: "deepseek",
    modelId: "deepseek-flash",
    name: "DeepSeek Flash",
    providerName: "DeepSeek",
  },
  {
    providerId: "openrouter",
    modelId: "anthropic/claude-x",
    name: "Claude X",
    providerName: "OpenRouter",
  },
];

test("模型选择编码与解析支持带斜杠的模型 id", () => {
  assert.equal(
    encodeModelChoice({ providerID: "openrouter", id: "anthropic/claude-x" }),
    "openrouter/anthropic/claude-x",
  );
  assert.deepEqual(parseModelChoice("openrouter/anthropic/claude-x"), {
    providerID: "openrouter",
    id: "anthropic/claude-x",
  });
  assert.equal(parseModelChoice(""), null);
  assert.equal(parseModelChoice("/broken"), null);
  assert.equal(parseModelChoice("noprovider/"), null);
});

test("模型优先级：设置固定覆盖 > 当前会话模型 > 宿主默认", () => {
  const composer = {
    providerId: "opencode-go",
    modelId: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    variant: "high",
  };
  const fixed = resolveSmartModelChoice("deepseek/deepseek-flash", composer, catalog);
  assert.equal(fixed.source, "fixed");
  assert.deepEqual(fixed.request, { providerID: "deepseek", id: "deepseek-flash" });
  assert.equal(fixed.choiceValue, "deepseek/deepseek-flash");
  assert.equal(fixed.label, "DeepSeek Flash · DeepSeek");

  const followed = resolveSmartModelChoice("", composer, catalog);
  assert.equal(followed.source, "composer");
  assert.deepEqual(followed.request, {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
  });
  // 不继承 composer 的 reasoning 档位。
  assert.equal("variant" in followed.request, false);
  assert.equal(followed.choiceValue, "");
  assert.equal(followed.label, "DeepSeek V4.1 Flash · OpenCode Go");

  const fallback = resolveSmartModelChoice("", null, catalog);
  assert.equal(fallback.source, "default");
  assert.equal(fallback.request, null);
  assert.equal(fallback.choiceValue, "");
  assert.equal(fallback.label, "宿主默认模型");

  const savedUnknown = resolveSmartModelChoice("custom/pro-model", null, catalog);
  assert.equal(savedUnknown.source, "fixed");
  assert.deepEqual(savedUnknown.request, { providerID: "custom", id: "pro-model" });
  assert.equal(savedUnknown.label, "custom/pro-model");
});

test("模型下拉选项：跟随项固定首项，补上已保存但不在目录中的模型", () => {
  const options = buildModelOptions(catalog, "openrouter/anthropic/claude-x");
  assert.deepEqual(options[0], { value: "", label: "跟随当前会话模型（自动）" });
  assert.equal(options.length, catalog.length + 1);
  assert.deepEqual(
    options.slice(1).map((entry) => entry.value),
    [
      "opencode-go/deepseek-v4.1-flash",
      "deepseek/deepseek-flash",
      "openrouter/anthropic/claude-x",
    ],
  );
  assert.equal(options[1].label, "DeepSeek V4.1 Flash · OpenCode Go");

  const withSaved = buildModelOptions(catalog, "custom/pro-model");
  assert.equal(withSaved.length, catalog.length + 2);
  assert.deepEqual(withSaved[withSaved.length - 1], {
    value: "custom/pro-model",
    label: "custom/pro-model（已保存）",
  });
  // 目录重复项去重。
  const deduped = buildModelOptions([...catalog, catalog[0]], "");
  assert.equal(deduped.length, catalog.length + 1);
});

test("实际使用模型标签与高亮词：智能模式用本地检索词", () => {
  assert.equal(
    smartModelUsedLabel(
      { providerID: "deepseek", id: "deepseek-flash", name: "deepseek/deepseek-flash" },
      catalog,
    ),
    "DeepSeek Flash · DeepSeek",
  );
  assert.equal(
    smartModelUsedLabel({ providerID: "p", id: "m", name: "模型 M" }, catalog),
    "模型 M",
  );
  assert.equal(smartModelUsedLabel({ providerID: "p", id: "m", name: "p/m" }, catalog), "p/m");
  assert.equal(smartModelUsedLabel(null, catalog), "");

  assert.deepEqual(effectiveSearchTerms("exact", ["旧词"], "连接池 向量"), [
    "连接池",
    "向量",
  ]);
  assert.deepEqual(effectiveSearchTerms("smart", ["索引重建", "慢"], "上次那个问题"), [
    "索引重建",
    "慢",
  ]);
  assert.deepEqual(effectiveSearchTerms("smart", [], "连接池 向量"), ["连接池", "向量"]);
  // 实际命中词（含派生词）也参与高亮，且按大小写去重保持先本地后命中。
  assert.deepEqual(
    effectiveSearchTerms("smart", ["索引重建"], "上次那个问题", [
      "撤销",
      "索引重建",
      "后台任务",
    ]),
    ["索引重建", "撤销", "后台任务"],
  );

  const item = {
    segmentId: 1,
    sessionId: "ses_a",
    messageId: "m",
    kind: "assistant",
    ts: 1,
    title: "t",
    directory: "/p",
    snippet: "索引重建很慢",
    matchStart: 0,
    matchEnd: 4,
    score: 1,
  };
  const selection = selectionFor("上次那个问题", item, 1000, [item], ["索引重建", "慢"]);
  assert.deepEqual(selection.terms, ["索引重建", "慢"]);
  assert.equal(selection.query, "上次那个问题");
  const exactSelection = selectionFor("连接池", item, 1000, [item]);
  assert.equal("terms" in exactSelection, false);
});

test("浮层高度：智能模式为模型栏与元信息行预留空间，精确模式不变", () => {
  const exact = overlayChromeHeight(720);
  const smart = overlayChromeHeight(720, { smart: true });
  const smartMeta = overlayChromeHeight(720, { smart: true, smartMeta: true });
  assert.ok(smart.height > exact.height);
  assert.ok(smartMeta.height > smart.height);
  assert.equal(exact.filtersWrap, false);
  assert.equal(exact.height, 44 + 40 + 30 + 3 + 8);
});

test("GUI 清单声明 smart-model 全局 Store", () => {
  const toml = readFileSync(new URL("../plugin/gui/plugin.toml", import.meta.url), "utf8");
  assert.match(toml, /\[\[stores\]\]\s*\nname = "smart-model"\s*\nscope = "global"/);
});
