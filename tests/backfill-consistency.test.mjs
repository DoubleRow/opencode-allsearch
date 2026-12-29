/**
 * 摘要回填与重建的一致性回归：
 * 回填等待模型响应期间索引被重建换代，写回时必须重新打开新索引并落入新库。
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

const WORKER = fileURLToPath(new URL("../plugin/worker.mjs", import.meta.url));
const BACKFILL = fileURLToPath(new URL("../scripts/backfill-summary.mjs", import.meta.url));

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

function withEnv(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-backfill-"));
  const env = {
    ...process.env,
    OPENCODE_DB: join(dir, "source.db"),
    OC_ALLSEARCH_INDEX: join(dir, "index.db"),
    OC_ALLSEARCH_SERVICE: join(dir, "service.json"),
    NO_COLOR: "1",
  };
  return Promise.resolve(fn({ dir, env })).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function runSync(env, extra = {}) {
  const res = spawnSync(process.execPath, [WORKER, "sync", "--json"], {
    env: { ...env, ...extra },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `sync 失败: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function seedSource(env) {
  const db = new DatabaseSync(env.OPENCODE_DB);
  db.exec(SOURCE_DDL);
  db.prepare(
    `INSERT INTO session_v2(id, title, directory, parent_id, time_created, time_updated)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("ses_bf", "回填会话", "/w/project", null, 1000, 1000);
  const insert = db.prepare(
    `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run("msg_u", "ses_bf", "user", 1, 1000, 1000, JSON.stringify({ text: "回填测试提问" }));
  insert.run(
    "msg_a",
    "ses_bf",
    "assistant",
    2,
    1000,
    1000,
    JSON.stringify({ content: [{ type: "text", text: "回填测试助手回答" }] }),
  );
  db.close();
}

function addMessage(env) {
  const db = new DatabaseSync(env.OPENCODE_DB);
  db.prepare(
    `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("msg_new", "ses_bf", "user", 3, 2000, 2000, JSON.stringify({ text: "触发重建的新消息" }));
  db.close();
}

test("回填写摘要前若索引已换代，会重新打开新索引并写入新库", () =>
  withEnv(async ({ dir, env }) => {
    seedSource(env);
    runSync(env);

    let markReceived;
    const received = new Promise((resolve) => {
      markReceived = resolve;
    });
    let respond;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (!req.url?.startsWith("/api/experimental/generate/text")) {
          res.writeHead(404);
          res.end();
          return;
        }
        respond = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: { text: JSON.stringify({ doing: "回填测试摘要", solved: "写入新索引" }) },
            }),
          );
        };
        markReceived(body);
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    writeFileSync(
      env.OC_ALLSEARCH_SERVICE,
      JSON.stringify({ url: `http://127.0.0.1:${port}`, password: "test" }),
    );

    const child = spawn(process.execPath, [BACKFILL, "--limit", "1"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise((resolve) => child.on("close", resolve));
    try {
      await received;
      // 回填仍等模型响应时，另一个进程触发重建换代。
      addMessage(env);
      const rebuilt = runSync(env, { OC_ALLSEARCH_REBUILD_THRESHOLD: "1" });
      assert.equal(rebuilt.mode, "rebuild");
      respond();
      const code = await exited;
      assert.equal(code, 0, `回填失败: ${stderr}\n${stdout}`);
      assert.match(stdout, /完成|回填结束/);

      const index = new DatabaseSync(env.OC_ALLSEARCH_INDEX, { readOnly: true });
      const summary = index.prepare("SELECT source, doing, solved FROM summary WHERE session_id = ?").get("ses_bf");
      const newSegment = index.prepare("SELECT count(*) AS c FROM segment WHERE message_id = 'msg_new'").get();
      index.close();
      assert.equal(String(summary?.source), "llm");
      assert.equal(String(summary?.doing), "回填测试摘要");
      assert.equal(String(summary?.solved), "写入新索引");
      assert.equal(Number(newSegment?.c), 1, "应写入重建后的新索引而不是旧 inode");
    } finally {
      server.close();
      if (child.exitCode === null) child.kill("SIGKILL");
      void dir;
    }
  }));
