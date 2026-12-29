/**
 * Node sidecar 进程管理与进程内共享引用。
 *
 * OpenCode 按 location 多次加载同一插件；worker 必须每个宿主进程只留一份，
 * 否则每个 location 都会各起一个 Node 子进程并各自同步/握索引句柄。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_PATH = fileURLToPath(new URL("./worker.mjs", import.meta.url));

/** worker 文件签名：插件热重载后发现 worker 代码变化，就丢弃旧的常驻子进程。 */
function workerSignature(path = WORKER_PATH): string {
  try {
    const stat = statSync(path);
    return `v2:${Math.trunc(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return "v2:missing";
  }
}

/** 单次 RPC 上限：调用超时只取消当前请求，不株连同进程的其他调用。 */
const CALL_TIMEOUT_MS = 30_000;
/** 调用超时后仍完全无 stdout 活动，才按进程挂死处理。 */
const HUNG_WORKER_GRACE_MS = 30_000;

export class SidecarError extends Error {
  readonly code: string;

  constructor(message: string, code = "internal") {
    super(message);
    this.name = "SidecarError";
    this.code = code;
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveNode(): string {
  const explicit = process.env.OC_ALLSEARCH_NODE;
  if (explicit) return explicit;

  const names = process.platform === "win32" ? ["node.exe"] : ["node"];
  const pathDirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  const candidates = [];
  for (const dir of pathDirs) {
    for (const name of names) candidates.push(join(dir, name));
  }
  candidates.push(
    join(homedir(), ".local/bin/node"),
    "/usr/local/bin/node",
    "/usr/bin/node",
    "/opt/homebrew/bin/node",
  );

  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }

  throw new SidecarError(
    "找不到 node 可执行文件；请安装 Node.js，或设置 OC_ALLSEARCH_NODE 指向 node 的绝对路径",
    "node_missing",
  );
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  /** 该请求发给哪个子进程：旧进程的 close 不能误杀新进程上的在途请求。 */
  child: ChildProcessWithoutNullStreams;
};

export interface SidecarOptions {
  /** 测试或独立部署可覆盖 worker；共享插件实例仍使用默认 worker。 */
  workerPath?: string;
  /** 进程看门狗宽限；测试可注入短时长。 */
  hungGraceMs?: number;
}

/** 一个常驻的 worker.mjs 子进程，行式 JSON-RPC。 */
export class Sidecar {
  #child: ChildProcessWithoutNullStreams | null = null;
  #pending = new Map<number, Pending>();
  #buffer = "";
  #stderrTail = "";
  #nextId = 1;
  #workerSignature: string | null = null;
  #workerPath: string;
  #hungGraceMs: number;
  #watchdog?: { child: ChildProcessWithoutNullStreams; timer: ReturnType<typeof setTimeout> };

  constructor(options: SidecarOptions = {}) {
    this.#workerPath = options.workerPath || WORKER_PATH;
    const grace = Number(options.hungGraceMs);
    this.#hungGraceMs = Number.isFinite(grace) && grace > 0 ? grace : HUNG_WORKER_GRACE_MS;
  }

  call<T>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new SidecarError("请求已取消", "aborted"));
    }

    const callOnce = (): Promise<T> => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.#ensure();
      } catch (error) {
        return Promise.reject(error);
      }

      const id = this.#nextId++;
      const timeoutMs = Math.max(1, options?.timeoutMs ?? CALL_TIMEOUT_MS);
      return new Promise<T>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;

        const onAbort = () => {
          const pending = this.#pending.get(id);
          if (!pending) return;
          this.#pending.delete(id);
          pending.cleanup();
          try {
            if (child.exitCode === null && !child.killed) {
              child.stdin.write(`${JSON.stringify({ cancel: id })}\n`);
            }
          } catch {
            // 子进程可能已退出；本地请求仍按取消处理。
          }
          reject(new SidecarError("请求已取消", "aborted"));
        };

        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };

        this.#pending.set(id, {
          resolve: (value) => {
            cleanup();
            resolve(value as T);
          },
          reject: (error) => {
            cleanup();
            reject(error);
          },
          cleanup,
          child,
        });

        signal?.addEventListener("abort", onAbort, { once: true });

        timer = setTimeout(() => {
          const pending = this.#pending.get(id);
          if (!pending) return;
          this.#pending.delete(id);
          pending.cleanup();
          try {
            if (child.exitCode === null && !child.killed) {
              child.stdin.write(`${JSON.stringify({ cancel: id })}\n`);
            }
          } catch {
            // 子进程可能已退出；当前请求仍按超时结束。
          }
          const seconds = Math.max(1, Math.round(timeoutMs / 1000));
          pending.reject(
            new SidecarError(
              `sidecar 超过 ${seconds}s 未响应（${method}），已取消当前请求`,
              "timeout",
            ),
          );
          this.#armHungWatchdog(child, method);
        }, timeoutMs);
        timer.unref?.();

        try {
          child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
        } catch (error) {
          this.#pending.delete(id);
          cleanup();
          reject(
            new SidecarError(
              `写入 sidecar 失败: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      });
    };

    return callOnce().catch((error: unknown) => {
      // 常驻 worker 版本过旧（例如热更新后缺少新 RPC 方法）：重建子进程并重试一次。
      if (
        error instanceof SidecarError &&
        error.code === "unknown_method" &&
        !signal?.aborted
      ) {
        const child = this.#child;
        if (child) {
          this.#retireChild(
            child,
            new SidecarError("sidecar 版本过旧，正在重建", "restarted"),
          );
        }
        return callOnce();
      }
      throw error;
    });
  }

  #retireChild(child: ChildProcessWithoutNullStreams, error: Error): void {
    this.#clearWatchdog(child);
    if (this.#child === child) this.#child = null;
    this.#workerSignature = null;
    this.#failAll(error, child);
    // 解绑旧进程的数据监听，避免迟到响应混进新进程的解析缓冲。
    child.stdout.removeAllListeners("data");
    child.stderr.removeAllListeners("data");
    this.#buffer = "";
    try {
      child.stdin.end();
    } catch {
      // 进程可能已退出。
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // 忽略。
    }
  }

  #ensure(): ChildProcessWithoutNullStreams {
    const signature = workerSignature(this.#workerPath);
    if (this.#child && this.#child.exitCode === null && !this.#child.killed) {
      if (this.#workerSignature === signature) return this.#child;
      const stale = this.#child;
      this.#retireChild(
        stale,
        new SidecarError("worker.mjs 已更新，旧 sidecar 已重启", "restarted"),
      );
    }

    const node = resolveNode();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(node, [this.#workerPath, "--serve"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
        cwd: process.cwd(),
      });
    } catch (error) {
      throw new SidecarError(
        `无法启动 sidecar: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    this.#child = child;
    this.#workerSignature = signature;
    this.#buffer = "";
    this.#stderrTail = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      // 旧子进程残留 stdout 不能污染新子进程的缓冲区。
      if (this.#child !== child) return;
      // 任意完整或半行输出都证明事件循环仍在响应；取消挂死看门狗。
      this.#clearWatchdog(child);
      this.#onData(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.#child !== child) return;
      this.#stderrTail = `${this.#stderrTail}${chunk}`.slice(-1200);
      if (process.env.OC_ALLSEARCH_VERBOSE === "1") process.stderr.write(chunk);
    });

    child.on("error", (error) => {
      this.#failAll(new SidecarError(`sidecar 进程错误: ${error.message}`), child);
    });
    child.on("close", (code) => {
      this.#clearWatchdog(child);
      const detail = this.#stderrTail.trim();
      this.#failAll(
        new SidecarError(
          `sidecar 已退出（code ${code ?? "null"}）${detail ? `: ${detail}` : ""}`,
        ),
        child,
      );
    });

    return child;
  }

  #onData(chunk: string) {
    this.#buffer += chunk;
    while (true) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (!line) continue;

      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }

      const id = Number(message?.id);
      const pending = this.#pending.get(id);
      if (!pending) continue;
      this.#pending.delete(id);

      if (message.ok) {
        pending.resolve(message.result);
      } else {
        pending.reject(
          new SidecarError(
            String(message?.error?.message || "sidecar 返回错误"),
            String(message?.error?.code || "internal"),
          ),
        );
      }
    }
  }

  #failAll(error: Error, source?: ChildProcessWithoutNullStreams) {
    // 只删除属于该子进程的在途请求：先整体 clear 会把新子进程的 pending 一起抹掉，
    // 被跳过的条目再也不会 settle。
    for (const [id, entry] of this.#pending) {
      if (source && entry.child !== source) continue;
      this.#pending.delete(id);
      entry.reject(error);
    }
    // 旧进程的 close 事件不能清掉后来新建的子进程。
    if (!source || this.#child === source) this.#child = null;
  }

  #clearWatchdog(child?: ChildProcessWithoutNullStreams) {
    if (!this.#watchdog) return;
    if (child && this.#watchdog.child !== child) return;
    clearTimeout(this.#watchdog.timer);
    this.#watchdog = undefined;
  }

  #armHungWatchdog(child: ChildProcessWithoutNullStreams, method: string) {
    if (this.#child !== child || child.exitCode !== null || child.killed) return;
    if (this.#watchdog?.child === child) return;
    const timer = setTimeout(() => {
      this.#watchdog = undefined;
      if (this.#child !== child || child.exitCode !== null || child.killed) return;
      this.#abortHung(method);
    }, this.#hungGraceMs);
    timer.unref?.();
    this.#watchdog = { child, timer };
  }

  /** 只有超时后宽限期内仍无任何 stdout 活动，才认定整个 sidecar 挂死。 */
  #abortHung(method: string) {
    const seconds = Math.max(1, Math.round(this.#hungGraceMs / 1000));
    const reason = `sidecar 在 ${method} 超时后 ${seconds}s 内仍无响应，已终止并将在下次调用时重建`;
    this.#clearWatchdog();
    const child = this.#child;
    this.#child = null;
    this.#workerSignature = null;
    this.#failAll(new SidecarError(reason, "timeout"), child ?? undefined);
    if (!child) return;
    // 摘除旧进程监听并丢弃半行缓冲，避免迟到数据污染后续新进程。
    child.stdout.removeAllListeners("data");
    child.stderr.removeAllListeners("data");
    this.#buffer = "";
    try {
      child.stdin.end();
    } catch {
      // 进程可能已退出。
    }
    // 先温和终止让 worker 有机会停掉隔离同步子进程；宽限期后再强杀。
    try {
      child.kill("SIGTERM");
    } catch {
      // 忽略。
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出。
      }
    }, 1500);
    killTimer.unref?.();
  }

  dispose() {
    this.#clearWatchdog();
    const child = this.#child;
    this.#child = null;
    this.#workerSignature = null;
    this.#failAll(new SidecarError("sidecar 已关闭", "closed"));
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // 进程可能已退出。
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // 忽略。
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略。
      }
    }, 2000);
    timer.unref?.();
  }
}

const SHARED_SIDECAR_KEY = Symbol.for("opencode-allsearch.sidecar.v1");
const DEFAULT_SIDECAR_IDLE_MS = 5 * 60_000;

export interface SharedSidecar {
  sidecar: Sidecar;
  refs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** 创建/上次启动时记录的 worker 文件签名；热重载后不一致则重建 sidecar。 */
  workerSignature?: string;
}

function sidecarStore(): Record<symbol, SharedSidecar | undefined> {
  return globalThis as unknown as Record<symbol, SharedSidecar | undefined>;
}

function sidecarIdleMs(): number {
  const raw = process.env.OC_ALLSEARCH_SIDECAR_IDLE_MS;
  if (raw === undefined || raw === "") return DEFAULT_SIDECAR_IDLE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_SIDECAR_IDLE_MS;
}

/** 取一个共享引用；所有 location 的 RPC 复用同一 worker 与同一份索引句柄。 */
export function acquireSidecar(): SharedSidecar {
  const store = sidecarStore();
  const signature = workerSignature();
  let shared = store[SHARED_SIDECAR_KEY];
  if (shared && shared.workerSignature === signature) {
    shared.refs += 1;
    if (shared.idleTimer) {
      clearTimeout(shared.idleTimer);
      shared.idleTimer = undefined;
    }
    return shared;
  }
  if (shared) {
    // 旧插件实例留下的共享对象（例如热重载前创建的 worker）缺少新方法或签名已过期：
    // 丢弃并重启，避免新插件继续复用旧 worker 报「未知方法」。
    if (shared.idleTimer) clearTimeout(shared.idleTimer);
    if (store[SHARED_SIDECAR_KEY] === shared) delete store[SHARED_SIDECAR_KEY];
    try {
      shared.sidecar.dispose();
    } catch {
      // 旧对象可能来自不同版本的模块，清理失败不影响新建。
    }
  }
  shared = { sidecar: new Sidecar(), refs: 1, workerSignature: signature };
  store[SHARED_SIDECAR_KEY] = shared;
  return shared;
}

function disposeSharedSidecar(shared: SharedSidecar): void {
  const store = sidecarStore();
  if (shared.idleTimer) {
    clearTimeout(shared.idleTimer);
    shared.idleTimer = undefined;
  }
  if (store[SHARED_SIDECAR_KEY] === shared) delete store[SHARED_SIDECAR_KEY];
  shared.sidecar.dispose();
}

/**
 * 释放共享引用。最后一个 location 卸载后先保留短暂空闲期，避免项目切换
 * 反复重建 Node worker；宿主退出时子进程随 stdin 关闭自然结束。
 */
export function releaseSidecar(shared: SharedSidecar): void {
  if (shared.refs > 0) shared.refs -= 1;
  if (shared.refs > 0) return;
  const idleMs = sidecarIdleMs();
  if (idleMs === 0) {
    disposeSharedSidecar(shared);
    return;
  }
  if (shared.idleTimer) clearTimeout(shared.idleTimer);
  shared.idleTimer = setTimeout(() => {
    shared.idleTimer = undefined;
    if (shared.refs === 0) disposeSharedSidecar(shared);
  }, idleMs);
  shared.idleTimer.unref?.();
}
