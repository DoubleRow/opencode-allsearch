/**
 * 索引 v5：空洞（gap）落库与可观测性。
 *
 * 全部用临时目录里的合成源库，绝不连真实 opencode.db。
 * 覆盖：存量计数、补 part 后清除、格式哨兵分类、v4→v5 迁移。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  getMeta,
  openIndex,
  replaceIndexMessage,
  SCHEMA_VERSION,
  setMeta,
  upsertSession,
} from "../lib/index-db.mjs";

const WORKER = fileURLToPath(new URL("../plugin/worker.mjs", import.meta.url));

const SOURCE_DDL = `
CREATE TABLE IF NOT EXISTS session_v2 (
  id TEXT PRIMARY KEY,
  title TEXT,
  directory TEXT NOT NULL,
  parent_id TEXT,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  seq INTEGER NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_part (
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  call_id TEXT,
  time_created INTEGER NOT NULL DEFAULT 0,
  time_updated INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  PRIMARY KEY (message_id, ordinal)
);
`;

function withEnv(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-gap-observability-"));
  const env = {
    ...process.env,
    OPENCODE_DB: join(dir, "source.db"),
    OC_ALLSEARCH_INDEX: join(dir, "index.db"),
    NO_COLOR: "1",
  };
  try {
    return fn({ dir, env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(env, args) {
  return spawnSync(process.execPath, [WORKER, ...args], { encoding: "utf8", env });
}

function sync(env) {
  const res = run(env, ["sync", "--json"]);
  assert.equal(res.status, 0, `sync 失败: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function status(env) {
  const res = run(env, ["status", "--json"]);
  assert.equal(res.status, 0, `status 失败: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function openSource(env) {
  const db = new DatabaseSync(env.OPENCODE_DB);
  db.exec(SOURCE_DDL);
  return db;
}

function addSession(db, id) {
  db.prepare(
    `INSERT INTO session_v2(id, title, directory, parent_id, time_created, time_updated)
     VALUES (?, ?, '/w/project', NULL, 1000, 1000)`,
  ).run(id, `会话 ${id}`);
}

function addMessage(db, { id, sessionId, type = "assistant", seq, ts = 1000, data }) {
  db.prepare(
    `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, sessionId, type, seq, ts, ts, data);
}

function addPart(db, { messageId, sessionId, ordinal, type, ts = 1000, data }) {
  db.prepare(
    `INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(messageId, sessionId, ordinal, type, ts, ts, JSON.stringify(data));
}

/** 索引里 message.gap 的值（不存在时 -1）。 */
function gapFlag(env, messageId) {
  const db = new DatabaseSync(env.OC_ALLSEARCH_INDEX, { readOnly: true });
  try {
    const row = db.prepare("SELECT gap FROM message WHERE message_id = ?").get(messageId);
    return row ? Number(row.gap) : -1;
  } finally {
    db.close();
  }
}

const EMPTY_ASSISTANT = JSON.stringify({ content: [] });

test("空洞消息落库：status 存量与上次新增分列，样本带原因", () =>
  withEnv(({ env }) => {
    const db = openSource(env);
    addSession(db, "ses_a");
    addMessage(db, { id: "msg_hole", sessionId: "ses_a", seq: 1, data: EMPTY_ASSISTANT });
    db.close();

    const result = sync(env);
    assert.equal(result.gaps, 1);
    assert.equal(result.gapSamples[0].id, "msg_hole");
    assert.equal(result.gapSamples[0].reason, "empty-assistant");
    assert.equal(gapFlag(env, "msg_hole"), 1, "索引里应打 gap 标记");

    const state = status(env);
    assert.equal(state.gapRows, 1, "存量空洞应为 1");
    assert.equal(state.gaps, 1, "上次同步新增应为 1");
    assert.equal(state.gapSamples.length, 1);
    assert.equal(state.gapSamples[0].sessionId, "ses_a");
  }));

test("补上 part 行后下次同步清除 gap 标记", () =>
  withEnv(({ env }) => {
    const db = openSource(env);
    addSession(db, "ses_a");
    addMessage(db, { id: "msg_fill", sessionId: "ses_a", seq: 1, data: EMPTY_ASSISTANT });
    db.close();

    sync(env);
    assert.equal(gapFlag(env, "msg_fill"), 1);
    assert.equal(status(env).gapRows, 1);

    const db2 = openSource(env);
    addPart(db2, {
      messageId: "msg_fill",
      sessionId: "ses_a",
      ordinal: 0,
      type: "text",
      ts: 5000,
      data: { type: "text", text: "补上的正文" },
    });
    db2.prepare("UPDATE session_message SET time_updated = 5000 WHERE id = 'msg_fill'").run();
    db2.close();

    sync(env);
    assert.equal(gapFlag(env, "msg_fill"), 0, "补上正文后 gap 标记应清零");
    assert.equal(status(env).gapRows, 0);
  }));

test("part 行文本全空 → 标记 empty-parts（合法空输出，不报格式变化）", () =>
  withEnv(({ env }) => {
    const db = openSource(env);
    addSession(db, "ses_a");
    addMessage(db, { id: "msg_empty_part", sessionId: "ses_a", seq: 1, data: EMPTY_ASSISTANT });
    addPart(db, {
      messageId: "msg_empty_part",
      sessionId: "ses_a",
      ordinal: 0,
      type: "text",
      data: { type: "text", text: "" },
    });
    db.close();

    const result = sync(env);
    assert.equal(result.gaps, 1);
    assert.equal(result.gapSamples[0].reason, "empty-parts");

    const res = spawnSync(process.execPath, [WORKER, "status"], {
      encoding: "utf8",
      env: { ...env, NO_COLOR: "" },
    });
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.stdout, /存储格式可能再次变化/, "空文本不是格式变化，不应触发哨兵");
  }));

test("未知 part 类型 → 标记 unknown-part 并触发格式哨兵警告", () =>
  withEnv(({ env }) => {
    const db = openSource(env);
    addSession(db, "ses_a");
    addMessage(db, { id: "msg_unknown", sessionId: "ses_a", seq: 1, data: EMPTY_ASSISTANT });
    addPart(db, {
      messageId: "msg_unknown",
      sessionId: "ses_a",
      ordinal: 0,
      type: "image",
      data: { type: "image", text: "" },
    });
    db.close();

    const result = sync(env);
    assert.equal(result.gaps, 1);
    assert.equal(result.gapSamples[0].reason, "unknown-part");

    const res = spawnSync(process.execPath, [WORKER, "status"], {
      encoding: "utf8",
      env: { ...env, NO_COLOR: "" },
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /存储格式可能再次变化/, "未知 part 类型应触发格式哨兵");
  }));

test("v4 → v5 迁移：补 gap 列并置重建待办，版本号正确", () =>
  withEnv(({ env }) => {
    const db = openIndex(env.OC_ALLSEARCH_INDEX);
    assert.equal(getMeta(db, "schema_version"), SCHEMA_VERSION);
    setMeta(db, "schema_version", "4");
    setMeta(db, "rebuild_pending", "0");
    db.close();

    const upgraded = openIndex(env.OC_ALLSEARCH_INDEX);
    assert.equal(getMeta(upgraded, "schema_version"), "7");
    assert.equal(getMeta(upgraded, "rebuild_pending"), "1", "缺少 gap 标记需要一次重建补齐");
    const columns = upgraded.prepare("PRAGMA table_info(message)").all();
    assert.ok(columns.some((column) => String(column.name) === "gap"));
    upgraded.close();
  }));

test("重建时自增 id 不与旧 id 冲突（新旧会话顺序交错）", () =>
  withEnv(({ env }) => {
    // 源库：新会话 ses_new 排在前面（两个片段，无旧 id），旧会话 ses_old 在后（一个片段）。
    const source = openSource(env);
    addSession(source, "ses_new");
    addMessage(source, {
      id: "msg_new_1",
      sessionId: "ses_new",
      type: "user",
      seq: 1,
      data: JSON.stringify({ text: "新会话第一条" }),
    });
    addMessage(source, {
      id: "msg_new_2",
      sessionId: "ses_new",
      type: "user",
      seq: 2,
      ts: 1100,
      data: JSON.stringify({ text: "新会话第二条" }),
    });
    addSession(source, "ses_old");
    addMessage(source, {
      id: "msg_old_1",
      sessionId: "ses_old",
      type: "user",
      seq: 1,
      data: JSON.stringify({ text: "旧会话正文" }),
    });
    source.close();

    // 旧索引：只有 ses_old 的片段，且 id 是 2。重建若先给 ses_new 自增 1、2，
    // 随后插入旧 id=2 会撞 UNIQUE（修复前即失败）。
    const oldIndex = openIndex(env.OC_ALLSEARCH_INDEX);
    upsertSession(oldIndex, {
      id: "ses_old",
      title: "旧会话",
      directory: "/w/project",
      parent_id: null,
      time_created: 1000,
      time_updated: 1000,
      msg_count: 1,
      seq_max: 1,
      last_msg_updated: 1000,
      part_count: 0,
      part_max_updated: 0,
    });
    replaceIndexMessage(
      oldIndex,
      {
        id: "msg_old_1",
        sessionId: "ses_old",
        type: "user",
        timeCreated: 1000,
        timeUpdated: 1000,
        dataLength: 10,
        seq: 1,
      },
      [{ kind: "user", text: "旧会话正文" }],
      { ids: [2] },
    );
    setMeta(oldIndex, "rebuild_pending", "1");
    oldIndex.close();

    const result = sync(env);
    assert.equal(result.mode, "rebuild");
    assert.equal(result.segments, 3);

    const db = new DatabaseSync(env.OC_ALLSEARCH_INDEX, { readOnly: true });
    const ids = db.prepare("SELECT count(*) c, count(DISTINCT id) d FROM segment").get();
    db.close();
    assert.equal(Number(ids.c), 3);
    assert.equal(Number(ids.d), 3, "重建后 segment id 必须唯一");
  }));