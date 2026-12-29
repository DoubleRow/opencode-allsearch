/**
 * Sidecar 超时隔离回归：
 * - 单请求超时只取消自身，不杀共享 worker，也不影响并发请求；
 * - 只有真正挂死（宽限期仍无任何输出）才重启进程。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Sidecar } from "../plugin/sidecar.ts";

const SLOW_WORKER = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (id, ok, payload) => {
  process.stdout.write(JSON.stringify(ok ? { id, ok: true, result: payload } : { id, ok: false, error: payload }) + "\\n");
};

rl.on("line", (line) => {
  const request = JSON.parse(line);
  if (typeof request.cancel === "number") return;
  const { id, method } = request;
  if (method === "smartCandidates" || method === "smartExpand") {
    setTimeout(() => write(id, true, { matched: 1, candidates: [], stats: { termQueries: 1 } }), 120);
    return;
  }
  if (method === "status") {
    write(id, true, { pid: process.pid, ready: true });
    return;
  }
  if (method === "search") {
    write(id, true, { mode: "fts", items: [{ segmentId: 1 }] });
    return;
  }
  write(id, true, {});
});
`;

const HUNG_WORKER = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (id, payload) => {
  process.stdout.write(JSON.stringify({ id, ok: true, result: payload }) + "\\n");
};

rl.on("line", (line) => {
  const request = JSON.parse(line);
  if (typeof request.cancel === "number") return;
  const { id, method } = request;
  if (method === "smartCandidates") {
    // 模拟同步阻塞挂死：事件循环再也无法处理后续请求。
    while (true) {}
  }
  if (method === "status") {
    write(id, { pid: process.pid, ready: true });
    return;
  }
  write(id, {});
});
`;

function withWorker(source, fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-sidecar-stability-"));
  const workerPath = join(dir, "worker.mjs");
  writeFileSync(workerPath, source);
  return Promise.resolve(fn(workerPath)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test("Sidecar：单请求超时只取消当前调用，不杀 worker 也不误伤并发请求", () =>
  withWorker(SLOW_WORKER, async (workerPath) => {
    const sidecar = new Sidecar({ workerPath, hungGraceMs: 60_000 });
    try {
      const before = await sidecar.call("status", {});
      const slow = sidecar.call("smartCandidates", {}, undefined, { timeoutMs: 30 });
      const concurrent = sidecar.call("search", { query: "连接池" });
      const [slowResult, fastResult] = await Promise.allSettled([slow, concurrent]);

      assert.equal(fastResult.status, "fulfilled");
      assert.equal(fastResult.value.mode, "fts");
      assert.equal(fastResult.value.items.length, 1);

      assert.equal(slowResult.status, "rejected");
      assert.equal(slowResult.reason.code, "timeout");
      assert.match(slowResult.reason.message, /已取消当前请求/);

      const after = await sidecar.call("status", {});
      assert.equal(after.pid, before.pid, "普通超时不应重启 worker");

      // 迟到响应与正常新请求均不得污染既有 pending。
      await new Promise((resolve) => setTimeout(resolve, 160));
      const later = await sidecar.call("search", { query: "向量" });
      assert.equal(later.mode, "fts");
      const still = await sidecar.call("status", {});
      assert.equal(still.pid, before.pid);
    } finally {
      sidecar.dispose();
    }
  }));

test("Sidecar：真正挂死的 worker 才由看门狗重启，下一次调用可恢复", () =>
  withWorker(HUNG_WORKER, async (workerPath) => {
    const sidecar = new Sidecar({ workerPath, hungGraceMs: 80 });
    try {
      const before = await sidecar.call("status", {});
      await assert.rejects(
        sidecar.call("smartCandidates", {}, undefined, { timeoutMs: 20 }),
        (error) => error.code === "timeout" && /已取消当前请求/.test(error.message),
      );
      await assert.rejects(
        sidecar.call("status", {}),
        (error) => error.code === "timeout" && /仍无响应/.test(error.message),
      );
      const after = await sidecar.call("status", {});
      assert.notEqual(after.pid, before.pid, "挂死 worker 应由看门狗重建");
    } finally {
      sidecar.dispose();
    }
  }));
