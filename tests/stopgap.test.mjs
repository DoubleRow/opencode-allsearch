/**
 * 阶段 1 止血回归：查询不等同步、取消排队搜索、共享 sidecar。
 *
 * 全部使用临时目录里的合成源库，不碰真实 opencode.db / 索引。
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { acquireLock } from "../lib/lock.mjs";
import { acquireSidecar, releaseSidecar } from "../plugin/sidecar.ts";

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
`;

function withEnv(fn, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "oc-stopgap-"));
  const env = {
    ...process.env,
    OPENCODE_DB: join(dir, "source.db"),
    OC_ALLSEARCH_INDEX: join(dir, "index.db"),
    NO_COLOR: "1",
    ...extra,
  };
  const done = fn({ dir, env });
  return Promise.resolve(done).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function run(env, args) {
  return spawnSync(process.execPath, [WORKER, ...args], { encoding: "utf8", env });
}

function sync(env) {
  const res = run(env, ["sync", "--json"]);
  assert.equal(res.status, 0, `sync 失败: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function seedSource(env) {
  const db = new DatabaseSync(env.OPENCODE_DB);
  db.exec(SOURCE_DDL);
  db.prepare(
    `INSERT INTO session_v2(id, title, directory, parent_id, time_created, time_updated)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("ses_a", "连接池讨论", "/w/project", null, 1000, 1000);
  const insert = db.prepare(
    `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run("msg_1", "ses_a", "user", 1, 1000, 1000, JSON.stringify({ text: "连接池会不会漏连接" }));
  insert.run("msg_2", "ses_a", "assistant", 2, 1000, 1000, JSON.stringify({
    content: [{ type: "text", text: "连接池需要复用与超时" }],
  }));
  return db;
}

function addSourceMessage(env, { id, seq, text }) {
  const db = new DatabaseSync(env.OPENCODE_DB);
  db.prepare(
    `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, "ses_a", "user", seq, 2000, 2000, JSON.stringify({ text }));
  db.close();
}

function expireIndexSync(env) {
  const db = new DatabaseSync(env.OC_ALLSEARCH_INDEX);
  db.prepare("UPDATE meta SET value = ? WHERE key = 'last_sync_at'").run(String(Date.now() - 60_000));
  db.close();
}

function startServe(env) {
  const child = spawn(process.execPath, [WORKER, "--serve"], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let buffer = "";
  let stderr = "";
  const waiters = new Map();
  const received = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      received.push(message);
      const waiter = waiters.get(message.id);
      if (waiter) {
        waiters.delete(message.id);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let nextId = 1;
  function line(payload) {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }
  function waitFor(id, method, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`等待 ${method}#${id} 超时；stderr=${stderr}`));
      }, timeoutMs);
      waiters.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  }
  function call(method, params = {}, timeoutMs = 3000) {
    const id = nextId++;
    const promise = waitFor(id, method, timeoutMs);
    line({ id, method, params });
    return promise;
  }
  function batch(payloads) {
    child.stdin.write(`${payloads.map((payload) => JSON.stringify(payload)).join("\n")}\n`);
  }
  function cancel(id) {
    line({ cancel: id });
  }
  function close() {
    child.stdin.end();
    return new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("close", () => resolve());
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2000).unref?.();
    });
  }
  return { child, call, waitFor, batch, cancel, close, received, stderr: () => stderr };
}

test("serve 搜索先返回旧索引，过期同步在后台补上", () =>
  withEnv(async ({ env }) => {
    const db = seedSource(env);
    db.close();
    sync(env);

    // 源库新增内容，且索引超过 10 秒未同步：常驻查询不应等待这次同步。
    addSourceMessage(env, { id: "msg_bg", seq: 3, text: "后台同步标记" });
    expireIndexSync(env);

    const sidecar = startServe(env);
    try {
      const first = await sidecar.call("search", { query: "后台同步标记", limit: 5 });
      assert.equal(first.ok, true, `首次查询失败: ${JSON.stringify(first)}`);
      assert.equal(first.result.items.length, 0, "应先返回现有索引（不含刚写入的源消息）");

      const deadline = Date.now() + 3000;
      let found = 0;
      while (Date.now() < deadline && found === 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const next = await sidecar.call("search", { query: "后台同步标记", limit: 5 });
        assert.equal(next.ok, true);
        found = next.result.items.length;
      }
      assert.equal(found, 1, "后台同步完成后应能命中新消息");
    } finally {
      await sidecar.close();
    }
  }));

test("CLI 搜索仍等待同步（脚本验收拿到最新结果）", () =>
  withEnv(async ({ env }) => {
    const db = seedSource(env);
    db.close();
    sync(env);
    addSourceMessage(env, { id: "msg_cli", seq: 3, text: "命令行等待标记" });
    expireIndexSync(env);

    const res = run(env, ["search", "命令行等待标记", "--limit", "5", "--json", "--no-color"]);
    assert.equal(res.status, 0, `CLI 搜索失败: ${res.stderr}`);
    const result = JSON.parse(res.stdout);
    assert.equal(result.items.length, 1);
  }));

test("serve 搜索队列：被取消的排队请求跳过，其余正常应答", () =>
  withEnv(async ({ env }) => {
    const db = seedSource(env);
    db.close();
    sync(env);

    const sidecar = startServe(env);
    try {
      // 一次写入：同一批输入在 pump 的 setImmediate 之前全部进入循环，
      // 中间那条在开始执行前被取消，不应跑查询。
      const first = sidecar.waitFor(101, "search");
      const canceled = sidecar.waitFor(102, "search");
      const third = sidecar.waitFor(103, "search");
      sidecar.batch([
        { id: 101, method: "search", params: { query: "连接池", limit: 5 } },
        { id: 102, method: "search", params: { query: "连接池", limit: 5 } },
        { cancel: 102 },
        { id: 103, method: "search", params: { query: "漏连接", limit: 5 } },
      ]);

      const [a, b, c] = await Promise.all([first, canceled, third]);
      assert.equal(a.ok, true);
      assert.equal(a.result.items.length, 2);
      assert.equal(b.ok, false);
      assert.equal(b.error.code, "aborted");
      assert.equal(c.ok, true);
      assert.equal(c.result.items.length, 1);
    } finally {
      await sidecar.close();
    }
  }));

test("外部 CLI 增量同步后，常驻 worker 的 revision 与智能候选自动更新", () =>
  withEnv(async ({ env }) => {
    const db = seedSource(env);
    db.close();
    sync(env);
    const sidecar = startServe(env);
    try {
      const rev1 = await sidecar.call("revision", {});
      assert.equal(rev1.ok, true);
      const revision1 = String(rev1.result.revision);
      const warm = await sidecar.call("warm", {});
      assert.equal(warm.ok, true);
      const before = await sidecar.call("smartCandidates", { terms: ["语义标记"], limit: 10 });
      assert.equal(before.ok, true);
      assert.equal(before.result.candidates.length, 0);

      addSourceMessage(env, { id: "msg_ext_rev", seq: 3, text: "外部增量语义标记内容" });
      const external = run(env, ["sync", "--json"]);
      assert.equal(external.status, 0, external.stderr);
      assert.equal(JSON.parse(external.stdout).mode, "incremental");

      const rev2 = await sidecar.call("revision", {});
      assert.equal(rev2.ok, true);
      assert.notEqual(String(rev2.result.revision), revision1, "成功同步应递增 index_revision");
      const after = await sidecar.call("smartCandidates", { terms: ["语义标记"], limit: 10 });
      assert.equal(after.ok, true, JSON.stringify(after));
      assert.ok(after.result.candidates.length >= 1, "外部同步新增片段应被智能候选看到");
      assert.match(after.result.candidates[0].snippet, /语义标记/);
    } finally {
      await sidecar.close();
    }
  }));

test("摘要写入与同步锁串行：持锁期间 summary 等待，释放后正常落库", () =>
  withEnv(async ({ env }) => {
    const db = seedSource(env);
    db.close();
    sync(env);
    const lock = await acquireLock(`${env.OC_ALLSEARCH_INDEX}.lock`, { timeoutMs: 2000 });
    let finished = false;
    const child = spawn(process.execPath, [WORKER, "summary", "ses_a", "--json"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.resume();
    child.stderr.resume();
    const done = new Promise((resolve) => {
      child.on("close", (code) => {
        finished = true;
        resolve(code);
      });
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 180));
      assert.equal(finished, false, "持锁期间 summary 写入必须等待");
      lock.release();
      const code = await done;
      assert.equal(code, 0);
      const index = new DatabaseSync(env.OC_ALLSEARCH_INDEX, { readOnly: true });
      const row = index.prepare("SELECT source FROM summary WHERE session_id = ?").get("ses_a");
      index.close();
      assert.equal(String(row?.source), "auto", "释放锁后摘要应写入索引");
    } finally {
      lock.release();
      if (!finished) child.kill("SIGKILL");
    }
  }));

test("共享 sidecar：多处获取同一实例，最后一个释放后清理", async () => {
  const previous = process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
  process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS = "0";
  try {
    const first = acquireSidecar();
    const second = acquireSidecar();
    assert.equal(first, second, "同一进程内多个插件实例应复用同一 sidecar 引用");
    assert.equal(second.refs, 2);

    releaseSidecar(first);
    assert.equal(second.refs, 1);
    assert.equal(acquireSidecar(), second, "尚有引用时卸载不应丢弃共享实例");

    releaseSidecar(second);
    releaseSidecar(second);
    assert.equal(second.refs, 0);

    const next = acquireSidecar();
    assert.notEqual(next, first, "最后一个引用释放后应清理，下一次重新建");
    releaseSidecar(next);
  } finally {
    if (previous === undefined) delete process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
    else process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS = previous;
  }
});

test("共享 sidecar：旧版本共享实例（无 worker 签名）会在重新获取时重建", () => {
  const key = Symbol.for("opencode-allsearch.sidecar.v1");
  const store = globalThis;
  const previous = process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
  process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS = "0";
  try {
    const existing = store[key];
    if (existing) {
      try {
        existing.sidecar.dispose();
      } catch {
        // 忽略。
      }
      delete store[key];
    }
    let disposed = 0;
    store[key] = {
      sidecar: {
        dispose() {
          disposed += 1;
        },
      },
      refs: 3,
    };
    const fresh = acquireSidecar();
    assert.equal(disposed, 1, "旧共享实例应被清理，不能继续复用旧 worker");
    assert.equal(store[key], fresh);
    assert.ok(fresh.workerSignature);
    assert.notEqual(fresh.refs, 3);
    releaseSidecar(fresh);
    delete store[key];
  } finally {
    if (previous === undefined) delete process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
    else process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS = previous;
  }
});

test("共享 sidecar：空闲宽限期内重新获取不重建", async () => {
  const previous = process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
  process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS = "30";
  try {
    const first = acquireSidecar();
    releaseSidecar(first);
    const again = acquireSidecar();
    assert.equal(again, first);
    releaseSidecar(again);

    await new Promise((resolve) => setTimeout(resolve, 70));
    const afterIdle = acquireSidecar();
    assert.notEqual(afterIdle, first);
    releaseSidecar(afterIdle);
  } finally {
    if (previous === undefined) delete process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
    else process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS = previous;
  }
});
