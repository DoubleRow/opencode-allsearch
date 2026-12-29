/**
 * 跨进程同步锁回归：活 PID 不因年龄被抢；释放核对 owner token；
 * 死 PID / 过期损坏锁可回收。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { acquireLock, lockIsStale, pidAlive, releaseAllLocks } from "../lib/lock.mjs";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "oc-lock-"));
  return Promise.resolve(fn(dir)).finally(() => {
    releaseAllLocks();
    rmSync(dir, { recursive: true, force: true });
  });
}

test("同步锁：存活 PID 即使锁文件很旧也不判 stale", () =>
  withDir(async (dir) => {
    const path = join(dir, "index.db.lock");
    writeFileSync(path, JSON.stringify({ pid: process.pid, token: "live", at: 0 }));
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(path, old, old);

    assert.equal(pidAlive(process.pid), true);
    assert.equal(lockIsStale(path, 50), false, "活进程持有的锁不能仅因 mtime 被判 stale");
    await assert.rejects(
      acquireLock(path, { timeoutMs: 150, staleMs: 50, retryMs: 20 }),
      /等待同步锁超时/,
    );
    const current = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(current.token, "live", "超时失败不能破坏原锁");
  }));

test("同步锁：释放校验 owner token，不误删后来者的锁", () =>
  withDir(async (dir) => {
    const path = join(dir, "index.db.lock");
    const first = await acquireLock(path, { timeoutMs: 200 });
    const firstToken = JSON.parse(readFileSync(path, "utf8")).token;
    assert.equal(firstToken, first.token);
    // 模拟 first 因外部干预失去所有权（另一个进程持有同名锁）。
    writeFileSync(path, JSON.stringify({ pid: process.pid, token: "owner-b", at: Date.now() }));
    first.release();
    const after = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(after.token, "owner-b", "旧 owner 释放不得删除新 owner 的锁");
    rmSync(path, { force: true });
  }));

test("同步锁：死亡 PID 与过期损坏锁可回收，新持锁者 token 生效", () =>
  withDir(async (dir) => {
    const deadPath = join(dir, "dead.lock");
    writeFileSync(deadPath, JSON.stringify({ pid: 2_147_483_647, token: "dead", at: 0 }));
    const lock = await acquireLock(deadPath, { timeoutMs: 500 });
    const current = JSON.parse(readFileSync(deadPath, "utf8"));
    assert.equal(current.token, lock.token);
    assert.notEqual(current.token, "dead");
    lock.release();

    const corruptPath = join(dir, "corrupt.lock");
    writeFileSync(corruptPath, "{not json");
    const old = new Date(Date.now() - 60_000);
    utimesSync(corruptPath, old, old);
    assert.equal(lockIsStale(corruptPath, 50), true);
    const recovered = await acquireLock(corruptPath, { timeoutMs: 500, staleMs: 50 });
    assert.equal(JSON.parse(readFileSync(corruptPath, "utf8")).token, recovered.token);
    recovered.release();
  }));
