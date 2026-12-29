/**
 * 旁路索引的跨进程写锁。
 *
 * 锁文件内容：{ pid, token, at }。
 * - 持有进程仍存活时，不因为锁文件年龄超过阈值就被判 stale；
 * - 释放前核对 owner token，不能误删其他进程后来获得的锁；
 * - 内容损坏时才按 mtime 兜底判断。
 */

import { closeSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const activeLocks = new Map();
let exitHookAttached = false;

function attachExitHook() {
  if (exitHookAttached) return;
  exitHookAttached = true;
  process.once("exit", () => releaseAllLocks());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** 是否可安全回收：存活 PID 永远不因年龄 stale；死亡/损坏才按规则回收。 */
export function lockIsStale(path, staleMs = 5 * 60_000) {
  let raw = null;
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return false;
  }
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null;
  }
  const pid = Number(raw?.pid);
  if (Number.isInteger(pid) && pid > 0) {
    return !pidAlive(pid);
  }
  return Date.now() - stat.mtimeMs > staleMs;
}

function releaseHandle(handle) {
  if (!handle || handle.released) return;
  handle.released = true;
  activeLocks.delete(handle.token);
  try {
    const raw = JSON.parse(readFileSync(handle.path, "utf8"));
    if (raw?.token !== handle.token) return;
  } catch {
    return;
  }
  try {
    rmSync(handle.path, { force: true });
  } catch {
    // 清理失败留给陈旧锁检测。
  }
}

export async function acquireLock(path, options = {}) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 120_000);
  const staleMs = Math.max(1, Number(options.staleMs) || 5 * 60_000);
  const retryMs = Math.max(1, Number(options.retryMs) || 50);
  const startedAt = Date.now();
  attachExitHook();

  while (true) {
    const token = randomBytes(12).toString("hex");
    let fd = -1;
    let created = false;
    try {
      fd = openSync(path, "wx", 0o600);
      created = true;
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
      } finally {
        closeSync(fd);
        fd = -1;
      }
      const handle = {
        path,
        token,
        released: false,
        release() {
          releaseHandle(this);
        },
      };
      activeLocks.set(token, handle);
      return handle;
    } catch (error) {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭失败。
        }
      }
      if (created) {
        try {
          rmSync(path, { force: true });
        } catch {
          // 清理写失败的锁文件失败时留给陈旧锁检测。
        }
      }
      if (error?.code !== "EEXIST") {
        throw new Error(
          `无法创建同步锁 ${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (lockIsStale(path, staleMs)) {
        try {
          rmSync(path, { force: true });
        } catch {
          // 其他进程可能先清理了锁。
        }
        continue;
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`等待同步锁超时（${Math.round(timeoutMs / 1000)}s）: ${path}`);
      }
      await sleep(retryMs);
    }
  }
}

export function releaseAllLocks() {
  for (const handle of [...activeLocks.values()]) releaseHandle(handle);
}
