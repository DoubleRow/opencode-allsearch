/**
 * oc-allsearch server 插件。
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
  type SmartModelRef,
  type SmartModelUsed,
  type SmartSearchOutput,
  type StatusOutput,
  type StreamOutput,
  type SummaryOutput,
} from "./rpc.js";
import { acquireSidecar, releaseSidecar, SidecarError } from "./sidecar.ts";
import {
  SMART_CANDIDATE_CHARS,
  SMART_CANDIDATE_LIMIT,
  SMART_DETAIL_CANDIDATE_CHARS,
  SMART_GROUP_CANDIDATE_CAP,
  SMART_GUESS_COMMON_RATIO,
  SMART_MAX_PER_SESSION,
  SMART_MAX_PER_SESSION_OVERFLOW,
  SMART_SESSION_CANDIDATE_CAP,
  SmartSearchError,
  executeSmartSearch,
  normalizeSmartSearchInput,
  planExcerptTerms,
  type SmartCache,
  type SmartCandidateResult,
} from "./smart.ts";

/** 完整结果缓存：仅缓存未降级的成功结果。 */
const SMART_RESULT_CACHE_TTL_MS = 5 * 60_000;
const SMART_RESULT_CACHE_MAX = 32;
const SMART_CANDIDATES_CALL_TIMEOUT_MS = 30_000;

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

class TtlLruCache<T> implements SmartCache<T> {
  #entries = new Map<string, { value: T; expiresAt: number }>();
  readonly #maxEntries: number;
  readonly #ttlMs: number;

  constructor(maxEntries: number, ttlMs: number) {
    this.#maxEntries = maxEntries;
    this.#ttlMs = ttlMs;
  }

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    // 刷新最近使用顺序。
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.#entries.has(key)) this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt: Date.now() + this.#ttlMs });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}

interface SmartServerContext {
  model: {
    default(
      input?: Record<string, never>,
      options?: { signal?: AbortSignal },
    ): Promise<unknown>;
  };
  experimental: {
    generate: {
      text(
        input: { prompt: string; model?: { providerID: string; id: string; variant?: string } },
        options?: { signal?: AbortSignal },
      ): Promise<{ text: string }>;
    };
  };
}

function parseDefaultModelInfo(result: unknown): SmartModelUsed | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  // promise 版客户端返回 { location, data: Model.Info | undefined }；容错裸 Model.Info。
  const info =
    record.data && typeof record.data === "object"
      ? (record.data as Record<string, unknown>)
      : record;
  const providerID = typeof info.providerID === "string" ? info.providerID.trim() : "";
  const id = typeof info.id === "string" ? info.id.trim() : "";
  if (!providerID || !id) return null;
  const name =
    typeof info.name === "string" && info.name.trim()
      ? info.name.trim()
      : `${providerID}/${id}`;
  return { providerID, id, name };
}

async function resolveSmartModel(
  ctx: SmartServerContext,
  requested: SmartModelRef | undefined,
): Promise<SmartModelUsed> {
  if (requested) {
    return {
      providerID: requested.providerID,
      id: requested.id,
      name: `${requested.providerID}/${requested.id}`,
      ...(requested.variant ? { variant: requested.variant } : {}),
    };
  }
  let result: unknown;
  try {
    result = await ctx.model.default();
  } catch (error) {
    throw new SmartSearchError("model_unavailable", `读取默认模型失败：${messageOf(error)}`);
  }
  const info = parseDefaultModelInfo(result);
  if (!info) {
    throw new SmartSearchError(
      "model_unavailable",
      "没有可用的默认模型：请先在会话中选择模型，或在插件设置中固定大模型模糊搜索所用模型",
    );
  }
  return info;
}

/** 带超时/取消的无状态模型文本生成；任何失败都向上抛，不静默换模型。 */
async function generateSmartText(
  ctx: SmartServerContext,
  model: SmartModelUsed,
  prompt: string,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<string> {
  if (parentSignal?.aborted) throw new SmartSearchError("aborted", "请求已取消");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutLimit = Math.max(500, Math.round(timeoutMs));
  let rejectRace: ((error: Error) => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectRace = reject;
  });
  const abortWith = (reason: SmartSearchError) => {
    controller.abort();
    rejectRace?.(reason);
  };
  if (parentSignal) {
    onAbort = () => abortWith(new SmartSearchError("aborted", "请求已取消"));
    parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  timer = setTimeout(() => {
    abortWith(
      new SmartSearchError(
        "llm_failed",
        `模型调用超过 ${(timeoutLimit / 1000).toFixed(0)}s 未返回`,
      ),
    );
  }, timeoutLimit);
  timer.unref?.();

  try {
    const modelRef = {
      providerID: model.providerID,
      id: model.id,
      ...(model.variant ? { variant: model.variant } : {}),
    };
    const request = ctx.experimental.generate.text(
      { prompt, model: modelRef },
      { signal: controller.signal },
    );
    // 超时/取消后底层请求可能仍会 reject，先挂空处理避免 unhandledRejection。
    request.catch(() => {});
    const result = await Promise.race([request, abortPromise]);
    if (!result || typeof result.text !== "string" || !result.text.trim()) {
      throw new Error("模型返回为空");
    }
    return result.text;
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onAbort) parentSignal.removeEventListener("abort", onAbort);
  }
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
  id: "opencode-allsearch",
  async setup(ctx) {
    const shared = acquireSidecar();
    const sidecar = shared.sidecar;
    const resultCache = new TtlLruCache<SmartSearchOutput>(
      SMART_RESULT_CACHE_MAX,
      SMART_RESULT_CACHE_TTL_MS,
    );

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
    let syncPending = false;
    const requestSync = (delayMs = SYNC_DEBOUNCE_MS) => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncTimer = undefined;
        if (syncInFlight) {
          // 在途同步可能早于刚发生的事件开始：记下待同步，结束后再补一轮。
          syncPending = true;
          return;
        }
        syncInFlight = true;
        void sidecar
          .call<unknown>("sync", {}, syncAbort.signal, { timeoutMs: SYNC_CALL_TIMEOUT_MS })
          .then(() => {
            // 同步可能写入新片段或换代索引：智能模糊结果缓存必须失效，避免 5 分钟内返回陈旧结果。
            resultCache.clear();
          })
          .catch((error: unknown) => {
            // 同步失败不影响检索：保留旧索引，下次事件或搜索时会再试。
            console.error(`[opencode-allsearch] 事件同步失败: ${messageOf(error)}`);
          })
          .finally(() => {
            syncInFlight = false;
            if (syncPending && !syncAbort.signal.aborted) {
              syncPending = false;
              requestSync(0);
            }
          });
      }, delayMs);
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
          console.error(`[opencode-allsearch] 事件订阅中断: ${messageOf(error)}`);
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

      smartSearch: async (input, context) => {
        const params = normalizeSmartSearchInput(input);
        const callSmartSidecar = async (
          method: string,
          payload: Record<string, unknown>,
          signal?: AbortSignal,
        ): Promise<SmartCandidateResult> => {
          try {
            const result = await sidecar.call<SmartCandidateResult>(method, payload, signal, {
              timeoutMs: SMART_CANDIDATES_CALL_TIMEOUT_MS,
            });
            if (process.env.OC_ALLSEARCH_VERBOSE === "1" && result?.stats) {
              console.error(
                `[opencode-allsearch] ${method} 耗时 ${JSON.stringify(result.stats)}`,
              );
            }
            return result;
          } catch (error) {
            if (isAbortedLike(error)) {
              throw new SmartSearchError("aborted", messageOf(error));
            }
            if (isNotReady(error)) {
              throw new SmartSearchError("not_ready", messageOf(error));
            }
            throw new SmartSearchError("index_error", messageOf(error));
          }
        };
        const getRevision = async (signal?: AbortSignal): Promise<string> => {
          try {
            const result = await sidecar.call<{ revision?: unknown }>(
              "revision",
              {},
              signal,
              { timeoutMs: SMART_CANDIDATES_CALL_TIMEOUT_MS },
            );
            return String(result?.revision ?? "0");
          } catch (error) {
            if (isAbortedLike(error)) {
              throw new SmartSearchError("aborted", messageOf(error));
            }
            if (isNotReady(error)) {
              throw new SmartSearchError("not_ready", messageOf(error));
            }
            throw new SmartSearchError("index_error", messageOf(error));
          }
        };
        try {
          return await executeSmartSearch(
            params,
            {
              resolveModel: (requested) => resolveSmartModel(ctx, requested),
              getRevision: () => getRevision(context.signal),
              generateText: (model, prompt, timeoutMs, signal) =>
                generateSmartText(ctx, model, prompt, timeoutMs, signal),
              fetchCandidates: async (plan, searchParams, signal) =>
                callSmartSidecar(
                  "smartCandidates",
                  {
                    groups: plan.groups.map((group) => ({
                      name: group.name,
                      terms: group.terms,
                      weight: group.weight,
                      base: group.base === true,
                      ...(group.lanes ? { lanes: group.lanes } : {}),
                    })),
                    limit: SMART_CANDIDATE_LIMIT,
                    groupCap: SMART_GROUP_CANDIDATE_CAP,
                    sessionCap: SMART_SESSION_CANDIDATE_CAP,
                    commonRatio: SMART_GUESS_COMMON_RATIO,
                    maxPerSession: SMART_MAX_PER_SESSION,
                    overflowMaxPerSession: SMART_MAX_PER_SESSION_OVERFLOW,
                    maxChars: SMART_CANDIDATE_CHARS,
                    includeReasoning: searchParams.includeReasoning,
                    includeTools: searchParams.includeTools,
                  },
                  signal,
                ),
              expandCandidates: async (candidates, plan, searchParams, signal, hitTerms) => {
                const terms = [
                  ...new Set([...(hitTerms ?? []), ...planExcerptTerms(plan)]),
                ].slice(0, 48);
                return callSmartSidecar(
                  "smartExpand",
                  {
                    items: candidates.map((candidate) => ({
                      segmentId: candidate.segmentId,
                    })),
                    terms,
                    maxChars: SMART_DETAIL_CANDIDATE_CHARS,
                    includeReasoning: searchParams.includeReasoning,
                    includeTools: searchParams.includeTools,
                  },
                  signal,
                );
              },
              resultCache,
              onStage: (metrics) => {
                if (process.env.OC_ALLSEARCH_VERBOSE === "1") {
                  console.error(
                    `[opencode-allsearch] smartStage ${JSON.stringify(metrics)}`,
                  );
                }
              },
            },
            context.signal,
          );
        } catch (error) {
          if (error instanceof SmartSearchError) {
            if (error.code === "not_ready") {
              return context.error("not_ready", error.message, { reason: error.message });
            }
            if (error.code === "model_unavailable") {
              return context.error("model_unavailable", error.message, {
                reason: error.message,
              });
            }
            if (error.code === "llm_failed") {
              return context.error("llm_failed", error.message, { reason: error.message });
            }
            return context.error("index_error", `请求未完成：${error.message}`, {
              message: error.message,
            });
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