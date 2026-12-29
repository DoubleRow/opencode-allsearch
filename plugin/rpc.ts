/**
 * oc-allsearch RPC 契约。
 *
 * server 的 ./index.ts 实现它；GUI 用 ctx.client.rpc(SearchRpc) 调用。
 * 只用 JSON Schema，运行时零依赖。
 */

import { Rpc } from "@opencode/plugin/rpc";

const searchItem = {
  type: "object",
  properties: {
    segmentId: { type: "integer" },
    sessionId: { type: "string" },
    messageId: { type: "string" },
    kind: { type: "string" },
    ts: { type: "integer" },
    title: { type: "string" },
    directory: { type: "string" },
    snippet: { type: "string" },
    matchStart: { type: "integer" },
    matchEnd: { type: "integer" },
    score: { type: "number" },
  },
  required: [
    "segmentId",
    "sessionId",
    "messageId",
    "kind",
    "ts",
    "title",
    "directory",
    "snippet",
    "matchStart",
    "matchEnd",
    "score",
  ],
  additionalProperties: false,
} as const;

const smartModelRef = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
  additionalProperties: false,
} as const;

const smartModelUsed = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    name: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id", "name"],
  additionalProperties: false,
} as const;

const smartSearchItem = {
  type: "object",
  properties: {
    segmentId: { type: "integer" },
    sessionId: { type: "string" },
    messageId: { type: "string" },
    kind: { type: "string" },
    ts: { type: "integer" },
    title: { type: "string" },
    directory: { type: "string" },
    snippet: { type: "string" },
    matchStart: { type: "integer" },
    matchEnd: { type: "integer" },
    score: { type: "number" },
    reason: { type: "string" },
  },
  required: [
    "segmentId",
    "sessionId",
    "messageId",
    "kind",
    "ts",
    "title",
    "directory",
    "snippet",
    "matchStart",
    "matchEnd",
    "score",
  ],
  additionalProperties: false,
} as const;

export const SearchRpc = Rpc.define({
  id: "opencode-allsearch",
  methods: {
    smartSearch: {
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer" },
          offset: { type: "integer" },
          includeReasoning: { type: "boolean" },
          includeTools: { type: "boolean" },
          snippetLimit: { type: "integer" },
          model: smartModelRef,
        },
        required: ["query"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          mode: { type: "string" },
          query: { type: "string" },
          terms: { type: "array", items: { type: "string" } },
          rewritten: { type: "array", items: { type: "string" } },
          hitTerms: { type: "array", items: { type: "string" } },
          hitGroups: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                terms: { type: "array", items: { type: "string" } },
              },
              required: ["name", "terms"],
              additionalProperties: false,
            },
          },
          candidates: { type: "integer" },
          modelUsed: smartModelUsed,
          degraded: { type: "boolean" },
          reason: { type: "string" },
          items: { type: "array", items: smartSearchItem },
        },
        required: [
          "mode",
          "query",
          "terms",
          "rewritten",
          "hitTerms",
          "hitGroups",
          "candidates",
          "modelUsed",
          "degraded",
          "reason",
          "items",
        ],
        additionalProperties: false,
      },
      errors: {
        not_ready: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        index_error: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
        model_unavailable: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        llm_failed: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
      },
    },
    search: {
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer" },
          offset: { type: "integer" },
          includeReasoning: { type: "boolean" },
          includeTools: { type: "boolean" },
          snippetLimit: { type: "integer" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          mode: { type: "string" },
          query: { type: "string" },
          terms: { type: "array", items: { type: "string" } },
          candidates: { type: "integer" },
          items: { type: "array", items: searchItem },
        },
        required: ["mode", "query", "terms", "candidates", "items"],
        additionalProperties: false,
      },
      errors: {
        not_ready: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        index_error: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    read: {
      input: {
        type: "object",
        properties: { segmentId: { type: "integer" } },
        required: ["segmentId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          segmentId: { type: "integer" },
          messageId: { type: "string" },
          sessionId: { type: "string" },
          kind: { type: "string" },
          ts: { type: "integer" },
          messageType: { type: "string" },
          title: { type: "string" },
          directory: { type: "string" },
          text: { type: "string" },
        },
        required: [
          "segmentId",
          "messageId",
          "sessionId",
          "kind",
          "ts",
          "messageType",
          "title",
          "directory",
          "text",
        ],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { segmentId: { type: "integer" } },
          required: ["segmentId"],
          additionalProperties: false,
        },
        not_ready: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        index_error: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    stream: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
          anchorSegmentId: { type: "integer" },
          maxChars: { type: "integer" },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          title: { type: "string" },
          directory: { type: "string" },
          total: { type: "integer" },
          anchorIndex: { type: "integer" },
          offset: { type: "integer" },
          hasMore: { type: "boolean" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                segmentId: { type: "integer" },
                messageId: { type: "string" },
                kind: { type: "string" },
                ts: { type: "integer" },
                text: { type: "string" },
                truncated: { type: "boolean" },
                length: { type: "integer" },
              },
              required: [
                "segmentId",
                "messageId",
                "kind",
                "ts",
                "text",
                "truncated",
                "length",
              ],
              additionalProperties: false,
            },
          },
        },
        required: [
          "sessionId",
          "title",
          "directory",
          "total",
          "anchorIndex",
          "offset",
          "hasMore",
          "items",
        ],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { sessionId: { type: "string" } },
          required: ["sessionId"],
          additionalProperties: false,
        },
        not_ready: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        index_error: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    summary: {
      input: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          source: { type: "string", enum: ["llm", "memory", "auto"] },
          project: { type: "string" },
          doing: { type: "string" },
          solved: { type: "string" },
          sessionCount: { type: "integer" },
          lastActive: { type: "integer" },
        },
        required: ["source", "project", "doing", "solved", "sessionCount", "lastActive"],
        additionalProperties: false,
      },
      errors: {
        not_found: {
          type: "object",
          properties: { sessionId: { type: "string" } },
          required: ["sessionId"],
          additionalProperties: false,
        },
        not_ready: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        index_error: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    status: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ready: { type: "boolean" },
          reason: { type: "string" },
          dbPath: { type: "string" },
          sourceDb: { type: "string" },
          indexedSessions: { type: "integer" },
          indexedMessages: { type: "integer" },
          indexedSegments: { type: "integer" },
          lastSyncAt: { type: "integer" },
          sourceMtime: { type: "integer" },
          error: { type: "string" },
          gen: { type: "integer" },
          lastSyncMs: { type: "integer" },
          lastSyncSkipped: { type: "boolean" },
          sourceSig: { type: "string" },
          partRows: { type: "integer" },
          gapRows: { type: "integer" },
          gaps: { type: "integer" },
          gapSamples: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                sessionId: { type: "string" },
                type: { type: "string" },
                ts: { type: "integer" },
                reason: { type: "string" },
              },
              required: ["id", "sessionId", "type", "ts", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: [
          "ready",
          "reason",
          "dbPath",
          "sourceDb",
          "indexedSessions",
          "indexedMessages",
          "indexedSegments",
          "lastSyncAt",
          "sourceMtime",
          "error",
        ],
        additionalProperties: false,
      },
    },
  },
  events: {},
});

export interface SearchOutputItem {
  segmentId: number;
  sessionId: string;
  messageId: string;
  kind: string;
  ts: number;
  title: string;
  directory: string;
  snippet: string;
  matchStart: number;
  matchEnd: number;
  score: number;
}

export interface SearchOutput {
  mode: string;
  query: string;
  terms: string[];
  candidates: number;
  items: SearchOutputItem[];
}

export interface SmartModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface SmartModelUsed {
  providerID: string;
  id: string;
  name: string;
  variant?: string;
}

export interface SmartSearchItem extends SearchOutputItem {
  reason?: string;
}

export interface SmartHitGroup {
  name: string;
  terms: string[];
}

export interface SmartSearchOutput {
  mode: string;
  query: string;
  terms: string[];
  rewritten: string[];
  /** 索引校验与正文确认后真正命中的检索词（含零命中拆分派生词）。 */
  hitTerms: string[];
  /** 实际贡献候选的分组及各自命中词。 */
  hitGroups: SmartHitGroup[];
  candidates: number;
  modelUsed: SmartModelUsed;
  degraded: boolean;
  reason: string;
  items: SmartSearchItem[];
}

export interface ReadOutput {
  segmentId: number;
  messageId: string;
  sessionId: string;
  kind: string;
  ts: number;
  messageType: string;
  title: string;
  directory: string;
  text: string;
}

export type SummarySource = "llm" | "memory" | "auto";

export interface SummaryOutput {
  source: SummarySource;
  project: string;
  doing: string;
  solved: string;
  sessionCount: number;
  lastActive: number;
}

export interface StatusOutput {
  ready: boolean;
  reason: string;
  dbPath: string;
  sourceDb: string;
  indexedSessions: number;
  indexedMessages: number;
  indexedSegments: number;
  lastSyncAt: number;
  sourceMtime: number;
  error: string;
  /** 同步代数（每次重建/换代 +1）。 */
  gen?: number;
  /** 上次同步耗时（ms）。 */
  lastSyncMs?: number;
  /** 上次同步是否 L0 空转跳过。 */
  lastSyncSkipped?: boolean;
  /** 上次同步用的源库指纹。 */
  sourceSig?: string;
  /** 源库 session_part 行数（旧宿主为 0）。 */
  partRows?: number;
  /** 索引里标记为空洞的消息总数（存量）。 */
  gapRows?: number;
  /** 上次同步新增的空洞数。 */
  gaps?: number;
  /** 上次同步的空洞样本（最多 50 条）。 */
  gapSamples?: {
    id: string;
    sessionId: string;
    type: string;
    ts: number;
    reason: string;
  }[];
}
export interface StreamItem {
  segmentId: number;
  messageId: string;
  kind: string;
  ts: number;
  text: string;
  truncated: boolean;
  length: number;
}

export interface StreamOutput {
  sessionId: string;
  title: string;
  directory: string;
  total: number;
  anchorIndex: number;
  offset: number;
  hasMore: boolean;
  items: StreamItem[];
}
