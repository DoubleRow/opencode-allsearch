/**
 * oc-search server 插件。
 *
 * 职责：
 * - 注册 search / read / status RPC；
 * - 惰性拉起 Node sidecar（node:sqlite 需要 Node 运行时）；
 * - 转发请求、重启崩溃的 sidecar、卸载时清理子进程。
 */

import { Plugin } from "@opencode/plugin";

import {
  SearchRpc,
  type ReadOutput,
  type SearchOutput,
  type StatusOutput,
  type StreamOutput,
  type SummaryOutput,
} from "./rpc.js";
import { acquireSidecar, releaseSidecar, SidecarError } from "./sidecar.ts";

/** sync 可能触发整轮重建（本机实测 21k 段 ~27s），放宽到 5 分钟。 */
const SYNC_CALL_TIMEOUT_MS = 300_000;

function normalizeSearchInput(input: unknown): Record<string, unknown> {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const query = typeof value.query === "string" ? value.query : "";
  const limit = Number.isInteger(value.limit)
    ? Math.max(1, Math.min(Number(value.limit), 100))
    : 20;
  const offset = Number.isInteger(value.offset) ? Math.max(0, Number(value.offset)) : 0;

  return {
    query,
    limit,
    offset,
    includeReasoning: value.includeReasoning === true,
    includeTools: value.includeTools !== false,
    snippetLimit: Number.isInteger(value.snippetLimit)
      ? Math.max(0, Math.min(Number(value.snippetLimit), 100))
      : undefined,
  };
}

function emptySearch(query: string): SearchOutput {
  return { mode: "none", query, terms: [], candidates: 0, items: [] };
}

function unavailableStatus(reason: string, error: string): StatusOutput {
  return {
    ready: false,
    reason,
    dbPath: "",
    sourceDb: "",
    indexedSessions: 0,
    indexedMessages: 0,
    indexedSegments: 0,
    lastSyncAt: 0,
    sourceMtime: 0,
    error,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 就绪类故障要带结构化 reason 交给前端，不能一律压成 index_error。 */
function isNotReady(error: unknown): boolean {
  return error instanceof SidecarError && error.code === "not_ready";
}

/** 用户取消（signal abort）与 sidecar 关闭都不该被伪装成索引故障。 */
function isAbortedLike(error: unknown): boolean {
  return (
    error instanceof SidecarError && (error.code === "aborted" || error.code === "closed")
  );
}

const SYNC_DEBOUNCE_MS = 2000;

/** 一轮回复结束、空闲或会话增删后触发增量同步的事件类型。 */
const SYNC_EVENT_TYPES = [
  "session.execution.succeeded",
  "session.idle",
  "session.created",
  "session.deleted",
] as const;
const SYNC_EVENTS = new Set<string>(SYNC_EVENT_TYPES);

export default Plugin.define({
  id: "opencode-fine.search",
  async setup(ctx) {
    const shared = acquireSidecar();
    const sidecar = shared.sidecar;

    // 事件驱动增量同步：被动「搜索时补抓」换成「空闲摊平」。
    // 去抖合并一轮问答的多个事件；在途去重防止慢同步期间重复派发；
    // 重复调用由 worker 的 L0 源库指纹门吸收（约 1 ms）。
    const syncAbort = new AbortController();
    // 仅首个引用在宿主加载插件时预热 sidecar 与内存元数据缓存（约 1s），
    // 之后首批搜索请求不再叠加冷启动/顺序读表的等待。
    if (shared.refs === 1) {
      void sidecar
        .call<{ segments: number; sessions: number }>(
          "warm",
          {},
          syncAbort.signal,
          { timeoutMs: 120_000 },
        )
        .catch(() => {});
    }
    let syncTimer: ReturnType<typeof setTimeout> | undefined;
    let syncInFlight = false;
    const requestSync = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncTimer = undefined;
        if (syncInFlight) return;
        syncInFlight = true;
        void sidecar
          .call<unknown>("sync", {}, syncAbort.signal, { timeoutMs: SYNC_CALL_TIMEOUT_MS })
          .catch((error: unknown) => {
            // 同步失败不影响检索：保留旧索引，下次事件或搜索时会再试。
            console.error(`[opencode-fine.search] 事件同步失败: ${messageOf(error)}`);
          })
          .finally(() => {
            syncInFlight = false;
          });
      }, SYNC_DEBOUNCE_MS);
      syncTimer.unref?.();
    };
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: SYNC_EVENT_TYPES,
          signal: syncAbort.signal,
        })) {
          if (SYNC_EVENTS.has(event.type)) requestSync();
        }
      } catch (error) {
        if (!syncAbort.signal.aborted) {
          console.error(`[opencode-fine.search] 事件订阅中断: ${messageOf(error)}`);
        }
      }
    })();

    const registration = await ctx.rpc.register(SearchRpc, {
      search: async (input, context) => {
        const params = normalizeSearchInput(input);
        if (!String(params.query).trim()) {
          return emptySearch(String(params.query));
        }

        try {
          return await sidecar.call<SearchOutput>("search", params, context.signal);
        } catch (error) {
          if (isAbortedLike(error)) {
            return context.error("index_error", `请求未完成：${messageOf(error)}`, { message: messageOf(error) });
          }
          if (isNotReady(error)) {
            const reason = messageOf(error);
            return context.error("not_ready", reason, { reason });
          }
          const message = messageOf(error);
          return context.error("index_error", message, { message });
        }
      },

      read: async (input, context) => {
        const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
        const segmentId = Number.isInteger(value.segmentId) ? Number(value.segmentId) : 0;
        if (segmentId <= 0) {
          return context.error("not_found", "segmentId 无效", { segmentId: 0 });
        }

        try {
          return await sidecar.call<ReadOutput>("read", { segmentId }, context.signal);
        } catch (error) {
          if (isAbortedLike(error)) {
            return context.error("index_error", `请求未完成：${messageOf(error)}`, { message: messageOf(error) });
          }
          if (error instanceof SidecarError && error.code === "not_found") {
            return context.error("not_found", error.message, { segmentId });
          }
          if (isNotReady(error)) {
            const reason = messageOf(error);
            return context.error("not_ready", reason, { reason });
          }
          const message = messageOf(error);
          return context.error("index_error", message, { message });
        }
      },

      stream: async (input, context) => {
        const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
        const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
        if (!sessionId) {
          return context.error("not_found", "sessionId 无效", { sessionId: "" });
        }

        try {
          return await sidecar.call<StreamOutput>(
            "stream",
            {
              sessionId,
              offset: typeof value.offset === "number" ? value.offset : undefined,
              limit: typeof value.limit === "number" ? value.limit : undefined,
              anchorSegmentId:
                typeof value.anchorSegmentId === "number" ? value.anchorSegmentId : undefined,
              maxChars: typeof value.maxChars === "number" ? value.maxChars : undefined,
            },
            context.signal,
          );
        } catch (error) {
          if (isAbortedLike(error)) {
            return context.error("index_error", `请求未完成：${messageOf(error)}`, { message: messageOf(error) });
          }
          if (error instanceof SidecarError && error.code === "not_found") {
            return context.error("not_found", error.message, { sessionId });
          }
          if (isNotReady(error)) {
            const reason = messageOf(error);
            return context.error("not_ready", reason, { reason });
          }
          const message = messageOf(error);
          return context.error("index_error", message, { message });
        }
      },

      summary: async (input, context) => {
        const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
        const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
        if (!sessionId) {
          return context.error("not_found", "sessionId 无效", { sessionId: "" });
        }

        try {
          return await sidecar.call<SummaryOutput>("summary", { sessionId }, context.signal);
        } catch (error) {
          if (isAbortedLike(error)) {
            return context.error("index_error", `请求未完成：${messageOf(error)}`, { message: messageOf(error) });
          }
          if (error instanceof SidecarError && error.code === "not_found") {
            return context.error("not_found", error.message, { sessionId });
          }
          if (isNotReady(error)) {
            const reason = messageOf(error);
            return context.error("not_ready", reason, { reason });
          }
          const message = messageOf(error);
          return context.error("index_error", message, { message });
        }
      },

      status: async (_input, context) => {
        try {
          return await sidecar.call<StatusOutput>("status", {}, context.signal);
        } catch (error) {
          const message = messageOf(error);
          return unavailableStatus("sidecar 不可用", message);
        }
      },
    }).catch((error: unknown) => {
      syncAbort.abort();
      if (syncTimer) clearTimeout(syncTimer);
      releaseSidecar(shared);
      throw error;
    });

    return async () => {
      syncAbort.abort();
      if (syncTimer) clearTimeout(syncTimer);
      try {
        await registration.dispose();
      } finally {
        releaseSidecar(shared);
      }
    };
  },
});