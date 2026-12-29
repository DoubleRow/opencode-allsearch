import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  expandSmartCandidates,
  openIndex,
  readSegment,
  replaceIndexMessage,
  searchSegments,
  setMeta,
  smartCandidates,
  smartGroupedCandidates,
  upsertSession,
} from "../lib/index-db.mjs";

const WORKER = fileURLToPath(new URL("../plugin/worker.mjs", import.meta.url));

function withIndex(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-smart-candidates-"));
  const db = openIndex(join(dir, "index.db"));
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function addSession(db, id, title, ts) {
  upsertSession(db, {
    id,
    title,
    directory: `/workspace/${id}`,
    time_created: ts,
    time_updated: ts,
  });
}

function addMessage(db, { id, sessionId, type = "assistant", time, segments }) {
  replaceIndexMessage(
    db,
    {
      id,
      sessionId,
      type,
      timeCreated: time,
      timeUpdated: time,
      dataLength: 100,
    },
    segments.map((segment) => ({ kind: segment.kind, text: segment.text })),
  );
}

function seed(db) {
  addSession(db, "ses_a", "索引重建复盘", 1000);
  addSession(db, "ses_b", "向量检索接入", 2000);
  addSession(db, "ses_c", "老会话", 500);

  addMessage(db, {
    id: "msg_a1",
    sessionId: "ses_a",
    time: 1000,
    segments: [
      { kind: "assistant", text: "索引重建很慢时先检查磁盘占用，再切换到增量同步。" },
      { kind: "reasoning", text: "思考：索引重建为什么慢" },
      { kind: "tool", text: "rg 索引重建" },
    ],
  });
  addMessage(db, {
    id: "msg_a2",
    sessionId: "ses_a",
    time: 3000,
    segments: [
      { kind: "assistant", text: "后来把同步改成后台任务，连接池超时也一起解决。" },
    ],
  });
  addMessage(db, {
    id: "msg_a3",
    sessionId: "ses_a",
    time: 3500,
    segments: [
      {
        kind: "assistant",
        text: `索引重建第二次复盘：向量检索与连接池 ${"正文".repeat(120)}`,
      },
    ],
  });
  addMessage(db, {
    id: "msg_b1",
    sessionId: "ses_b",
    type: "user",
    time: 2000,
    segments: [{ kind: "user", text: "向量化检索怎么接入" }],
  });
  addMessage(db, {
    id: "msg_c1",
    sessionId: "ses_c",
    time: 500,
    segments: [{ kind: "assistant", text: "很久以前讨论过连接池" }],
  });
}

test("smartCandidates 多词 OR 与精确 AND 隔离", () =>
  withIndex((db) => {
    seed(db);
    // 没有任何片段同时含「增量」和「向量」，精确 AND 应为空。
    const exact = searchSegments(db, "增量 向量");
    assert.equal(exact.items.length, 0);

    const smart = smartCandidates(db, ["增量", "向量"], { limit: 24 });
    assert.equal(smart.matched > 0, true);
    const sessions = new Set(smart.candidates.map((item) => item.sessionId));
    assert.ok(sessions.has("ses_a"));
    assert.ok(sessions.has("ses_b"));
    assert.ok(smart.candidates.some((item) => item.snippet.includes("增量")));
    assert.ok(smart.candidates.some((item) => item.snippet.includes("向量")));
  }));

test("smartCandidates 兼容 1–2 字短词索引与混合词", () =>
  withIndex((db) => {
    seed(db);
    const shortOnly = smartCandidates(db, ["向量"], { limit: 24 });
    assert.ok(shortOnly.candidates.length >= 2);
    assert.ok(shortOnly.candidates.every((item) => item.snippet.includes("向量")));

    const mixed = smartCandidates(db, ["向量", "增量"], { limit: 24 });
    const sessions = new Set(mixed.candidates.map((item) => item.sessionId));
    assert.ok(sessions.has("ses_b"));
    assert.ok(sessions.has("ses_a"));
  }));

test("smartCandidates 时间范围过滤与类型过滤", () =>
  withIndex((db) => {
    seed(db);
    const ranged = smartCandidates(db, ["索引重建", "连接池"], {
      limit: 24,
      since: 2500,
      until: 3200,
    });
    assert.ok(ranged.candidates.length >= 1);
    for (const item of ranged.candidates) {
      assert.ok(item.ts >= 2500 && item.ts <= 3200);
    }
    assert.ok(ranged.candidates.some((item) => item.sessionId === "ses_a" && item.kind === "assistant"));

    const withoutReasoning = smartCandidates(db, ["索引重建"], { limit: 24 });
    assert.ok(withoutReasoning.candidates.every((item) => item.kind !== "reasoning"));
    const withReasoning = smartCandidates(db, ["索引重建"], {
      limit: 24,
      includeReasoning: true,
    });
    assert.ok(withReasoning.candidates.some((item) => item.kind === "reasoning"));

    const withoutTools = smartCandidates(db, ["索引重建"], {
      limit: 24,
      includeTools: false,
    });
    assert.ok(withoutTools.candidates.every((item) => item.kind !== "tool"));
    const withTools = smartCandidates(db, ["索引重建"], { limit: 24, includeTools: true });
    assert.ok(withTools.candidates.some((item) => item.kind === "tool"));
  }));

test("smartCandidates 每会话最多两条保证多样性", () =>
  withIndex((db) => {
    seed(db);
    const dbCandidates = smartCandidates(db, ["索引重建"], {
      limit: 24,
      maxPerSession: 2,
      includeReasoning: true,
    });
    const bySession = new Map();
    for (const item of dbCandidates.candidates) {
      bySession.set(item.sessionId, (bySession.get(item.sessionId) ?? 0) + 1);
    }
    for (const count of bySession.values()) assert.ok(count <= 2);
    assert.ok(dbCandidates.matched >= 4, "匹配总数应大于多样性截断后的候选数");
    assert.ok(dbCandidates.candidates.length <= 2);

    const limited = smartCandidates(db, ["索引重建"], {
      limit: 1,
      maxPerSession: 2,
    });
    assert.equal(limited.candidates.length, 1);
  }));

test("smartCandidates 候选不足时用 overflowMaxPerSession 放宽单会话上限", () =>
  withIndex((db) => {
    seed(db);
    const strict = smartCandidates(db, ["索引重建"], {
      limit: 24,
      maxPerSession: 2,
      includeReasoning: true,
    });
    assert.ok(strict.candidates.length <= 2);

    const widened = smartCandidates(db, ["索引重建"], {
      limit: 24,
      maxPerSession: 2,
      overflowMaxPerSession: 4,
      includeReasoning: true,
    });
    const bySession = new Map();
    for (const item of widened.candidates) {
      bySession.set(item.sessionId, (bySession.get(item.sessionId) ?? 0) + 1);
    }
    assert.ok((bySession.get("ses_a") ?? 0) >= 3);
    for (const count of bySession.values()) assert.ok(count <= 4);
  }));

test("smartCandidates 多 lane 融合可召回主词未命中的稀有段落", () =>
  withIndex((db) => {
    seed(db);
    addSession(db, "ses_rare", "稀有主题", 4000);
    addMessage(db, {
      id: "msg_rare",
      sessionId: "ses_rare",
      time: 4000,
      segments: [{ kind: "assistant", text: "这里记录了唯一一次量子锚点的验证结论。" }],
    });
    const result = smartCandidates(db, ["连接池"], {
      limit: 24,
      lanes: [
        { terms: ["连接池"], weight: 1 },
        { terms: ["量子锚点"], weight: 0.8 },
      ],
    });
    assert.ok(result.candidates.some((item) => item.sessionId === "ses_rare"));
    assert.ok(
      result.candidates.some(
        (item) => item.sessionId === "ses_rare" && item.snippet.includes("量子锚点"),
      ),
    );
  }));

test("expandSmartCandidates 围绕命中截取较长正文并保留回放原文", () =>
  withIndex((db) => {
    addSession(db, "ses_expand", "长文扩段", 100);
    const fullText = `${"前缀内容".repeat(150)}关键命中词${"中间内容".repeat(150)}远端命中词${"后缀内容".repeat(150)}`;
    addMessage(db, {
      id: "msg_expand",
      sessionId: "ses_expand",
      time: 100,
      segments: [{ kind: "assistant", text: fullText }],
    });
    const segmentId = db
      .prepare("SELECT id FROM segment WHERE session_id = ? LIMIT 1")
      .get("ses_expand").id;
    const expanded = expandSmartCandidates(
      db,
      [{ segmentId }],
      ["关键命中词", "远端命中词"],
      { maxChars: 300 },
    );
    assert.equal(expanded.candidates.length, 1);
    const item = expanded.candidates[0];
    assert.equal(item.segmentId, Number(segmentId));
    assert.ok(item.snippet.length <= 300);
    assert.ok(item.snippet.includes("关键命中词") || item.snippet.includes("远端命中词"));
    assert.ok(item.matchStart >= 0 && item.matchEnd > item.matchStart);
    assert.equal(readSegment(db, segmentId).text, fullText);
  }));

test("smartCandidates 对零命中检索词做拆分兜底召回", () =>
  withIndex((db) => {
    addSession(db, "ses_fallback", "撤销记录", 100);
    addMessage(db, {
      id: "msg_fallback",
      sessionId: "ses_fallback",
      time: 100,
      segments: [{ kind: "assistant", text: "已撤销全部变更，目录恢复为空。" }],
    });
    const result = smartCandidates(db, ["撤销集成"], {
      limit: 24,
      includeReasoning: true,
    });
    assert.equal(result.matched, 0);
    assert.ok(result.candidates.length >= 1);
    assert.ok(result.candidates.some((item) => item.sessionId === "ses_fallback"));
    assert.match(result.candidates[0].snippet, /撤销/);
  }));

test("smartCandidates 候选正文受 maxChars 限制，回放仍读完整正文", () =>
  withIndex((db) => {
    addSession(db, "ses_long", "长文本", 100);
    const fullText = `${"前缀内容".repeat(300)}关键命中词${"后缀内容".repeat(300)}`;
    addMessage(db, {
      id: "msg_long",
      sessionId: "ses_long",
      time: 100,
      segments: [{ kind: "assistant", text: fullText }],
    });
    const result = smartCandidates(db, ["关键命中词"], { maxChars: 100 });
    assert.equal(result.candidates.length, 1);
    const item = result.candidates[0];
    assert.ok(item.snippet.length <= 100, `snippet 长度 ${item.snippet.length} 应 ≤100`);
    assert.match(item.snippet, /关键命中词/);
    assert.ok(item.matchStart >= 0 && item.matchEnd > item.matchStart);
    assert.equal(readSegment(db, item.segmentId).text, fullText);
  }));

test("smartCandidates 空词/非法入参安全返回空", () =>
  withIndex((db) => {
    seed(db);
    assert.deepEqual(smartCandidates(db, [], {}), {
      terms: [],
      matched: 0,
      hitTerms: [],
      candidates: [],
    });
    const weird = smartCandidates(db, ["   ", null, 12], { limit: -1 });
    assert.ok(Array.isArray(weird.candidates));
  }));

test("smartGroupedCandidates：索引过滤 df=0/泛词 + 分组加权 RRF 召回猜词命中", () =>
  withIndex((db) => {
    seed(db);
    addSession(db, "ses_guess", "猜词锚点命中", 4500);
    addMessage(db, {
      id: "msg_guess",
      sessionId: "ses_guess",
      time: 4500,
      segments: [{ kind: "assistant", text: "这是唯一一次记录量子锚点的验证结论。" }],
    });
    for (let index = 0; index < 22; index += 1) {
      addSession(db, `ses_noise_${index}`, `噪声 ${index}`, 6000 + index);
      addMessage(db, {
        id: `msg_noise_${index}`,
        sessionId: `ses_noise_${index}`,
        time: 6000 + index,
        segments: [{ kind: "assistant", text: `第 ${index} 条常见噪声记录` }],
      });
    }
    const groups = [
      { name: "base", terms: ["连接池"], weight: 2, base: true },
      {
        name: "must_guess",
        terms: ["量子锚点", "不存在词", "连接池"],
        weight: 0.9,
      },
      { name: "synonym_guess", terms: ["常见噪声"], weight: 0.8 },
    ];
    const result = smartGroupedCandidates(db, groups, {
      limit: 96,
      groupCap: 24,
      sessionCap: 4,
      commonRatio: 0.02,
      maxChars: 200,
      includeReasoning: true,
    });
    assert.ok(result.candidates.some((item) => item.sessionId === "ses_guess"));
    assert.ok(result.terms.includes("量子锚点"));
    assert.equal(result.terms.includes("不存在词"), false);
    assert.equal(result.terms.includes("常见噪声"), false);
    assert.equal(result.terms.includes("连接池"), true);
    assert.equal(
      result.candidates.some((item) => item.sessionId.startsWith("ses_noise_")),
      false,
    );
    // 实际命中组/词只记录真正进入最终候选的分组与词。
    assert.ok(result.hitTerms.includes("量子锚点"));
    assert.ok(result.hitTerms.includes("连接池"));
    assert.equal(result.hitTerms.includes("不存在词"), false);
    assert.equal(result.hitTerms.includes("常见噪声"), false);
    assert.deepEqual(
      result.hitGroups.map((group) => group.name),
      ["base", "must_guess"],
    );
    const mustHit = result.hitGroups.find((group) => group.name === "must_guess");
    assert.ok(mustHit.terms.includes("量子锚点"));
    // 融合分数按 RRF 重算，不再使用旧 matched 累加分。
    assert.ok(result.candidates.every((item) => item.score > 0 && item.score < 1));
  }));

test("smartGroupedCandidates：共享词项缓存、df 去重且只为最终候选读取正文", () =>
  withIndex((db) => {
    seed(db);
    const stats = {};
    const groups = [
      { name: "base", terms: ["连接池"], weight: 2, base: true },
      { name: "must_guess", terms: ["索引重建"], weight: 0.9 },
      { name: "synonym_guess", terms: ["索引重建", "增量"], weight: 0.8 },
    ];
    const result = smartGroupedCandidates(db, groups, {
      limit: 2,
      groupCap: 24,
      sessionCap: 4,
      commonRatio: 0.02,
      maxChars: 200,
      stats,
    });
    assert.equal(result.candidates.length, 2);
    assert.ok(result.candidates.every((item) => item.snippet.length > 0));
    // 重复出现在 must/synonym 的「索引重建」只做一次 df 与一次正式召回。
    assert.equal(stats.dfQueries, 2);
    assert.equal(stats.termQueries, 3);
    assert.equal(stats.hydratedCandidates, 2);
    assert.equal(stats.snippetChars > 0, true);
  }));

test("smartGroupedCandidates：扩展词全被过滤时回退 base 召回，保持原顺序", () =>
  withIndex((db) => {
    seed(db);
    const baseOnly = smartGroupedCandidates(
      db,
      [{ name: "base", terms: ["连接池"], weight: 2, base: true }],
      { limit: 24, maxChars: 200 },
    );
    const direct = smartCandidates(db, ["连接池"], { limit: 24, maxChars: 200 });
    assert.deepEqual(
      baseOnly.candidates.map((item) => item.segmentId),
      direct.candidates.map((item) => item.segmentId),
    );

    const fallback = smartGroupedCandidates(
      db,
      [
        { name: "base", terms: ["连接池"], weight: 2, base: true },
        { name: "must_guess", terms: ["完全不存在词xyz"], weight: 0.9 },
      ],
      { limit: 24, maxChars: 200, commonRatio: 0.02 },
    );
    assert.deepEqual(fallback.matched, direct.matched);
    assert.deepEqual(
      fallback.candidates.map((item) => item.segmentId),
      direct.candidates.map((item) => item.segmentId),
    );
  }));

test("base-only 召回上限统一为 96 条（单组与分组路径）", () =>
  withIndex((db) => {
    for (let index = 0; index < 75; index += 1) {
      addSession(db, `ses_quota_${index}`, `配额会话 ${index}`, 1000 + index);
      addMessage(db, {
        id: `msg_quota_${index}`,
        sessionId: `ses_quota_${index}`,
        time: 1000 + index,
        segments: [{ kind: "assistant", text: `配额测试词 第 ${index} 条` }],
      });
    }
    const direct = smartCandidates(db, ["配额测试词"], {
      limit: 96,
      maxPerSession: 4,
      overflowMaxPerSession: 4,
      maxChars: 120,
    });
    assert.equal(direct.candidates.length, 75);
    assert.ok(direct.hitTerms.includes("配额测试词"));

    const grouped = smartGroupedCandidates(
      db,
      [{ name: "base", terms: ["配额测试词"], weight: 2, base: true }],
      { limit: 96, maxPerSession: 4, overflowMaxPerSession: 4, maxChars: 120 },
    );
    assert.equal(grouped.candidates.length, 75);
    assert.deepEqual(grouped.hitGroups, [
      { name: "base", terms: ["配额测试词"] },
    ]);
  }));

test("零命中拆分派生词参与 excerpt 定位、高亮与命中词输出", () =>
  withIndex((db) => {
    addSession(db, "ses_derived", "派生词命中", 100);
    addMessage(db, {
      id: "msg_derived",
      sessionId: "ses_derived",
      time: 100,
      segments: [
        {
          kind: "assistant",
          text: "这是一段很长的前文说明，后来已撤销全部变更，目录恢复为空。",
        },
      ],
    });
    const result = smartCandidates(db, ["撤销集成"], { limit: 10, maxChars: 200 });
    assert.equal(result.matched, 0);
    assert.ok(result.candidates.length >= 1);
    const item = result.candidates[0];
    assert.match(item.snippet, /撤销/);
    assert.equal(item.snippet.slice(item.matchStart, item.matchEnd), "撤销");
    assert.ok(item.matchedTerms.includes("撤销"));
    assert.deepEqual(result.hitTerms, ["撤销"]);
    assert.equal(result.hitTerms.includes("撤销集成"), false);
  }));

test("expandSmartCandidates 做有界消息邻域扩段：同消息片段、前用户提问、后助手结论", () =>
  withIndex((db) => {
    addSession(db, "ses_hood", "邻域扩段", 1000);
    addMessage(db, {
      id: "msg_u1",
      sessionId: "ses_hood",
      type: "user",
      time: 1000,
      segments: [{ kind: "user", text: "更早的无关问题" }],
    });
    addMessage(db, {
      id: "msg_u2",
      sessionId: "ses_hood",
      type: "user",
      time: 2000,
      segments: [{ kind: "user", text: "索引重建为什么慢？" }],
    });
    addMessage(db, {
      id: "msg_a1",
      sessionId: "ses_hood",
      type: "assistant",
      time: 3000,
      segments: [
        {
          kind: "assistant",
          text: `${"前文".repeat(80)}索引重建很慢，先检查磁盘占用${"后文".repeat(80)}`,
        },
        { kind: "assistant", text: "同消息补充：顺便清空缓存" },
      ],
    });
    addMessage(db, {
      id: "msg_a2",
      sessionId: "ses_hood",
      type: "assistant",
      time: 4000,
      segments: [{ kind: "assistant", text: "结论：改成增量同步后已恢复" }],
    });
    addMessage(db, {
      id: "msg_a3",
      sessionId: "ses_hood",
      type: "assistant",
      time: 5000,
      segments: [{ kind: "assistant", text: "更晚的无关结论" }],
    });
    const anchorId = db
      .prepare("SELECT id FROM segment WHERE message_id = 'msg_a1' ORDER BY ordinal, id LIMIT 1")
      .get().id;

    const expanded = expandSmartCandidates(
      db,
      [{ segmentId: anchorId }],
      ["索引重建"],
      { maxChars: 500 },
    );
    assert.equal(expanded.candidates.length, 1);
    const item = expanded.candidates[0];
    assert.equal(item.segmentId, Number(anchorId));
    assert.ok(item.snippet.length <= 500);
    assert.ok(item.snippet.includes("索引重建很慢"));
    assert.ok(item.snippet.includes("索引重建为什么慢"));
    assert.ok(item.snippet.includes("同消息补充"));
    assert.ok(item.snippet.includes("结论：改成增量同步"));
    assert.match(item.snippet, /\[用户/);
    assert.match(item.snippet, /\[助手/);
    assert.equal(item.snippet.includes("更早的无关问题"), false);
    assert.equal(item.snippet.includes("更晚的无关结论"), false);
    assert.equal(item.snippet.slice(item.matchStart, item.matchEnd), "索引重建");
    const prevAt = item.snippet.indexOf("索引重建为什么慢");
    const anchorAt = item.snippet.indexOf("索引重建很慢");
    const siblingAt = item.snippet.indexOf("同消息补充");
    const nextAt = item.snippet.indexOf("结论：改成增量同步");
    assert.ok(prevAt < anchorAt && anchorAt < siblingAt && siblingAt < nextAt);

    const tight = expandSmartCandidates(
      db,
      [anchorId],
      ["索引重建"],
      { maxChars: 180 },
    );
    assert.ok(tight.candidates[0].snippet.length <= 180);
    assert.match(tight.candidates[0].snippet, /索引重建/);
    assert.equal(
      tight.candidates[0].snippet.slice(
        tight.candidates[0].matchStart,
        tight.candidates[0].matchEnd,
      ),
      "索引重建",
    );
  }));

test("worker --serve 分发 smartCandidates，队列与现有 search 互不破坏", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-smart-worker-"));
  const indexPath = join(dir, "index.db");
  const db = openIndex(indexPath);
  seed(db);
  setMeta(db, "last_sync_at", Date.now());
  const sampleSegmentId = Number(
    db
      .prepare("SELECT id FROM segment WHERE session_id = 'ses_a' ORDER BY id LIMIT 1")
      .get().id,
  );
  db.close();
  try {
    const env = {
      ...process.env,
      OPENCODE_DB: join(dir, "unused-source.db"),
      OC_ALLSEARCH_INDEX: indexPath,
    };
    const payloads = [
      {
        id: 1,
        method: "smartCandidates",
        params: { terms: ["增量", "向量"], limit: 5, maxPerSession: 2, maxChars: 120 },
      },
      { id: 2, method: "search", params: { query: "连接池", limit: 5 } },
      {
        id: 3,
        method: "smartExpand",
        params: {
          items: [{ segmentId: sampleSegmentId }],
          terms: ["索引重建"],
          maxChars: 300,
        },
      },
      {
        id: 4,
        method: "smartCandidates",
        params: {
          groups: [
            { name: "base", terms: ["增量", "向量"], weight: 2, base: true },
            { name: "must_guess", terms: ["不存在词xyz"], weight: 0.9 },
          ],
          limit: 16,
          groupCap: 12,
          sessionCap: 4,
          commonRatio: 0.02,
          maxChars: 120,
        },
      },
    ];
    const res = spawnSync(process.execPath, [WORKER, "--serve"], {
      input: `${payloads.map((payload) => JSON.stringify(payload)).join("\n")}\n`,
      encoding: "utf8",
      env,
      timeout: 10_000,
    });
    assert.equal(res.status, 0, res.stderr);
    const replies = new Map(
      res.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .map((reply) => [reply.id, reply]),
    );
    const smartReply = replies.get(1);
    assert.equal(smartReply.ok, true, JSON.stringify(smartReply));
    assert.ok(smartReply.result.candidates.length > 0);
    assert.ok(smartReply.result.candidates.some((item) => item.sessionId === "ses_b"));
    assert.ok(smartReply.result.candidates.every((item) => item.snippet.length <= 120));
    assert.ok(smartReply.result.stats.termQueries > 0);
    assert.equal(
      smartReply.result.stats.hydratedCandidates,
      smartReply.result.candidates.length,
    );
    assert.equal(typeof smartReply.result.stats.queueWaitMs, "number");
    assert.equal(typeof smartReply.result.stats.execMs, "number");

    const exactReply = replies.get(2);
    assert.equal(exactReply.ok, true, JSON.stringify(exactReply));
    assert.equal(exactReply.result.mode, "fts");
    assert.ok(exactReply.result.items.length > 0);

    const expandReply = replies.get(3);
    assert.equal(expandReply.ok, true, JSON.stringify(expandReply));
    assert.equal(expandReply.result.candidates.length, 1);
    assert.ok(expandReply.result.candidates[0].snippet.includes("索引重建"));
    assert.ok(expandReply.result.candidates[0].snippet.length <= 300);

    const groupedReply = replies.get(4);
    assert.equal(groupedReply.ok, true, JSON.stringify(groupedReply));
    assert.ok(groupedReply.result.candidates.length > 0);
    assert.ok(groupedReply.result.candidates.every((item) => item.snippet.length <= 120));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("smartCandidates 时间/类型过滤下推到 LIMIT 之前，旧时间段命中不被新片段挤出", () =>
  withIndex((db) => {
    addSession(db, "ses_new", "新会话", 9000);
    addSession(db, "ses_old", "旧会话", 1000);
    // 先写入超过 perTermLimit(500) 条新片段，再写一条旧片段：过滤若在 LIMIT 之后会漏掉旧命中。
    addMessage(db, {
      id: "msg_new_bulk",
      sessionId: "ses_new",
      time: 9000,
      segments: Array.from({ length: 520 }, (_, index) => ({
        kind: "reasoning",
        text: `向量 新片段 ${index}`,
      })),
    });
    addMessage(db, {
      id: "msg_old_one",
      sessionId: "ses_old",
      time: 1000,
      segments: [{ kind: "assistant", text: "向量 旧片段唯一命中" }],
    });
    const ranged = smartCandidates(db, ["向量"], { limit: 24, since: 500, until: 1500 });
    assert.equal(ranged.candidates.length, 1);
    assert.equal(ranged.candidates[0].sessionId, "ses_old");
    const noReasoning = smartCandidates(db, ["向量"], { limit: 24, includeReasoning: false });
    assert.equal(noReasoning.candidates.some((item) => item.sessionId === "ses_old"), true);
    assert.equal(noReasoning.candidates.some((item) => item.kind === "reasoning"), false);
  }));
