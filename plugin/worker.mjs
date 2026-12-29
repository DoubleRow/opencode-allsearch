#!/usr/bin/env node
/**
 * oc-allsearch sidecar — 建库与检索的 Node 进程。
 *
 * 两种运行方式：
 *   1. 常驻：node worker.mjs --serve      （stdin/stdout 行式 JSON-RPC，供 server 插件调用）
 *   2. 单次：node worker.mjs sync|status|search|read …（验收与脚本）
 *
 * 只读打开 opencode.db；只写 ~/.local/share/opencode-allsearch/index.db。
 */

import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import { acquireLock, releaseAllLocks } from "../lib/lock.mjs";
import { extractSegmentsDual } from "../lib/extract.mjs";
import {
  INDEX_PATH,
  bumpIndexRevision,
  deleteIndexMessage,
  deleteIndexSession,
  emptyStatus,
  expandSmartCandidates,
  getIndexSession,
  indexRevision,
  getMeta,
  getSessionMessageWatermarks,
  getSessionWatermarks,
  getSummary,
  indexCounts,
  indexStatus,
  openIndex,
  readSegment,
  replaceIndexMessage,
  saveSummary,
  searchSegments,
  sessionStream,
  setMeta,
  smartCandidates,
  smartGroupedCandidates,
  upsertSession,
  warmSearchCache,
  invalidateSearchCache,
} from "../lib/index-db.mjs";
import {
  autoSummary,
  chooseSummary,
  fetchMemorySummaries,
  projectName,
} from "../lib/summary.mjs";

const SOURCE_DB =
  process.env.OPENCODE_DB || join(homedir(), ".local/share/opencode", "opencode.db");

const SYNC_INTERVAL_MS = 10_000;
const BATCH_SIZE = 500;
const MEMORY_TTL_MS = 10 * 60 * 1000;

/**
 * 积压到这个量级就重建，而不是逐条缝补。
 *
 * 本机实测：顺序重建 1.8 ms/条，就地补丁 47 ms/条（约 25 倍差距），
 * 所以超过这阈值时「另起新库 + 原子换代」既更快，也顺手清掉碎片。
 */
const REBUILD_THRESHOLD = (() => {
  const raw = Number(process.env.OC_ALLSEARCH_REBUILD_THRESHOLD);
  return Number.isInteger(raw) && raw > 0 ? raw : 2000;
})();

let indexDb = null;
let lastSyncCheck = 0;
/** 上次看到的索引文件身份（dev:ino）；变了说明文件被外部替换，需要重开句柄。 */
let indexIdentityCache = null;
let memoryCache = { at: 0, map: new Map() };
/** 本进程见过的源库指纹，用于 L0 免查询快速返回。 */
let sigCache = { sig: "" };
/** 计数与代际的内存副本：L0 命中时连这两条统计查询都省掉。 */
let countsCache = null;
let genCache = null;

/**
 * 常驻 sidecar 模式：查询只读现有索引，过期同步在响应后后台跑，不阻塞检索。
 * CLI 单次命令保持「先同步再查」的旧语义，脚本/验收拿到的仍是最新结果。
 */
const DEFER_BACKGROUND_SYNC =
  process.argv[2] === "--serve" || process.argv[2] === "serve";
let backgroundSyncTimer = null;

/** 跨进程同步/摘要写锁：串行化增量同步、索引重建与 summary 写入。 */
const SYNC_LOCK_TIMEOUT_MS = 120_000;
const SYNC_LOCK_STALE_MS = 5 * 60_000;
function syncLockPath() {
  return `${INDEX_PATH}.lock`;
}
async function withSyncLock(fn) {
  const lock = await acquireLock(syncLockPath(), {
    timeoutMs: SYNC_LOCK_TIMEOUT_MS,
    staleMs: SYNC_LOCK_STALE_MS,
  });
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

function indexPathIdentity() {
  try {
    const stat = statSync(INDEX_PATH);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}
/** 索引文件被外部/子进程换代时关掉旧句柄；返回是否发生了重开。 */
function reconcileIndexIdentity() {
  const identity = indexPathIdentity();
  if (!identity) return false;
  if (indexDb && indexIdentityCache && indexIdentityCache !== identity) {
    closeIndex();
    indexIdentityCache = identity;
    sigCache = { sig: "" };
    return true;
  }
  if (!indexIdentityCache) indexIdentityCache = identity;
  return false;
}

function log(message) {
  if (process.env.OC_ALLSEARCH_VERBOSE === "1") {
    process.stderr.write(`${message}\n`);
  }
}

function sourcedError(message, code = "internal") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sourceInfo() {
  if (!existsSync(SOURCE_DB)) {
    throw sourcedError(`找不到 OpenCode 会话库: ${SOURCE_DB}`, "not_ready");
  }
  const stat = statSync(SOURCE_DB);
  return { path: SOURCE_DB, mtime: Math.floor(stat.mtimeMs), size: stat.size };
}

function openSource() {
  sourceInfo();
  try {
    return new DatabaseSync(SOURCE_DB, { readOnly: true });
  } catch (error) {
    throw sourcedError(
      `无法只读打开会话库: ${SOURCE_DB}\n${error instanceof Error ? error.message : String(error)}`,
      "not_ready",
    );
  }
}

function getIndex() {
  if (!indexDb) {
    try {
      indexDb = openIndex(INDEX_PATH);
      indexIdentityCache = indexPathIdentity();
    } catch (error) {
      throw sourcedError(
        `索引不可用: ${error instanceof Error ? error.message : String(error)}`,
        "not_ready",
      );
    }
  }
  return indexDb;
}

/** 源库 session_part 总行数（旧宿主无表或源库不可读时为 0）。 */
function sourcePartRowCount() {
  try {
    const source = openSource();
    try {
      if (!hasPartTable(source)) return 0;
      const row = source.prepare("SELECT count(*) AS c FROM session_part").get();
      return Number(row?.c) || 0;
    } finally {
      source.close();
    }
  } catch {
    return 0;
  }
}

/** 当前索引状态，不创建文件。 */
/**
 * 当前索引状态，不创建文件。
 *
 * @param {{ withPartRows?: boolean }} [options] 内部刷新检查可跳过源库 part 计数（省一次源库打开）。
 */
export function status(options = {}) {
  const withPartRows = options.withPartRows !== false;
  let source;
  try {
    source = sourceInfo();
  } catch (error) {
    return emptyStatus("找不到会话库", {
      dbPath: INDEX_PATH,
      sourceDb: SOURCE_DB,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (!existsSync(INDEX_PATH)) {
    return emptyStatus("索引不存在", {
      dbPath: INDEX_PATH,
      sourceDb: source.path,
    });
  }

  let db;
  try {
    db = openIndex(INDEX_PATH, { create: false, readOnly: true });
    const state = indexStatus(db, {
      dbPath: INDEX_PATH,
      sourceDb: source.path,
      partRows: withPartRows ? sourcePartRowCount() : 0,
    });
    db.close();
    return state;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // 忽略关闭错误。
    }
    return emptyStatus("索引不可用", {
      dbPath: INDEX_PATH,
      sourceDb: source.path,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function readSessionRows(source) {
  return source.prepare(
    `SELECT id, title, directory, parent_id, time_created, time_updated
     FROM session_v2`,
  ).all();
}

/**
 * 源库有没有 `session_part` 表（宿主 2.4.0 起才有）。探测一次，进程内缓存。
 *
 * 旧宿主上该表不存在，part 维度水位恒为 0，同步行为与 v3 一致。
 */
let partTableCache = null;
function hasPartTable(source) {
  if (partTableCache !== null) return partTableCache;
  try {
    const row = source.prepare(
      "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'session_part'",
    ).get();
    partTableCache = Number(row?.c) > 0;
  } catch {
    partTableCache = false;
  }
  return partTableCache;
}

/**
 * L1 会话水位：每条会话的消息维度 + part 维度（五元组）。
 *
 * 消息部分走 `(session_id, seq)` 索引（本机实测 13 ms）；
 * part 部分走 `(session_id, …)` 聚合（本机实测 < 5 ms）。
 * 源库没有 session_part 表（旧宿主）时 part 维度恒 0。
 */
function readSessionAggregates(source) {
  const rows = source.prepare(
    `SELECT session_id AS id, count(*) AS n, max(seq) AS mx, max(time_updated) AS mt
     FROM session_message GROUP BY session_id`,
  ).all();
  const map = new Map();
  for (const row of rows) {
    map.set(String(row.id), {
      msg_count: Number(row.n) || 0,
      seq_max: Number(row.mx) || 0,
      last_msg_updated: Number(row.mt) || 0,
      part_count: 0,
      part_max_updated: 0,
    });
  }
  if (hasPartTable(source)) {
    const partRows = source.prepare(
      `SELECT session_id AS id, count(*) AS pc, max(time_updated) AS pmt
       FROM session_part GROUP BY session_id`,
    ).all();
    for (const row of partRows) {
      const id = String(row.id);
      const agg = map.get(id);
      if (agg) {
        agg.part_count = Number(row.pc) || 0;
        agg.part_max_updated = Number(row.pmt) || 0;
      } else {
        // 有 part 却没有消息行：外键级联下不该发生，防御性兜底。
        map.set(id, {
          msg_count: 0,
          seq_max: 0,
          last_msg_updated: 0,
          part_count: Number(row.pc) || 0,
          part_max_updated: Number(row.pmt) || 0,
        });
      }
    }
  }
  return map;
}

/** L0 指纹：主库 + WAL 的 (size, mtime) 四元组。 */
function sourceSignature(path = SOURCE_DB) {
  const main = statSync(path);
  let sig = `${main.size}:${Math.floor(main.mtimeMs)}`;
  for (const suffix of ["-wal"]) {
    try {
      const side = statSync(`${path}${suffix}`);
      sig += `|${side.size}:${Math.floor(side.mtimeMs)}`;
    } catch {
      sig += "|0:0";
    }
  }
  return sig;
}

/** 空洞样本上限：meta 里最多存这么多条，够定位即可。 */
const GAP_SAMPLE_LIMIT = 50;

/** part 已知类型；出现其他类型即视为存储格式变化。 */
const KNOWN_PART_TYPES = new Set(["text", "reasoning", "tool"]);

/**
 * gap 分类：
 * - `empty-assistant`：无 part、无正文（设计内空洞）；
 * - `empty-parts`：part 行都是已知类型但文本为空（模型合法空输出）；
 * - `unknown-part`：出现未知 part 类型——真正的格式变化哨兵。
 */
function gapInfo(row, result, partRows) {
  let reason = "empty-assistant";
  if (result.path === "part") {
    const rows = Array.isArray(partRows) ? partRows : [];
    const unknown = rows.some((part) => !KNOWN_PART_TYPES.has(String(part.type)));
    reason = unknown ? "unknown-part" : "empty-parts";
  }
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    type: String(row.type),
    ts: Number(row.time_created) || 0,
    reason,
  };
}

/**
 * 把一条源库消息写进索引（含片段），part 行优先、内联兜底。
 *
 * `idMap` 存在时沿用旧片段 id。返回抽取结果（含路径与 gap 标记），
 * 供同步层做可观测统计。
 */
function writeMessageRow(db, row, idMap, partRows) {
  const segmentsResult = extractSegmentsDual({
    messageRow: {
      id: String(row.id),
      sessionId: String(row.session_id),
      type: String(row.type),
      timeCreated: Number(row.time_created) || 0,
      data: String(row.data),
    },
    partRows: partRows?.get(String(row.id)),
  });
  const { segments, gap, path } = segmentsResult;
  const ids = idMap
    ? segments.map((_, ordinal) => idMap.get(`${String(row.id)}#${ordinal}`))
    : undefined;
  replaceIndexMessage(
    db,
    {
      id: String(row.id),
      sessionId: String(row.session_id),
      type: String(row.type),
      timeCreated: Number(row.time_created) || 0,
      timeUpdated: Number(row.time_updated) || 0,
      dataLength: Number(row.data_length) || 0,
      seq: Number(row.seq) || 0,
    },
    segments,
    { ...(ids ? { ids } : {}), gap },
  );
  return { segments: segments.length, gap, path };
}

/**
 * 批量读 session_part 行（宿主 2.4.0 起的行式存储），按 (message_id, ordinal) 排序。
 *
 * 单条 SQL 的 IN 列表不超过 BATCH_SIZE（500），防 SQLite 变量上限；
 * 源库没有该表（旧宿主）时返回空 Map。
 *
 * @returns {Map<string, { type: string, data: unknown }[]>} message_id → 按 ordinal 升序的 part 行
 */
function readPartRows(source, messageIds) {
  const map = new Map();
  if (!messageIds.length || !hasPartTable(source)) return map;
  for (let offset = 0; offset < messageIds.length; offset += BATCH_SIZE) {
    const batch = messageIds.slice(offset, offset + BATCH_SIZE);
    const stmt = source.prepare(
      `SELECT message_id, ordinal, type, data
       FROM session_part WHERE message_id IN (${batch.map(() => "?").join(", ")})
       ORDER BY message_id, ordinal`,
    );
    for (const row of stmt.all(...batch)) {
      const id = String(row.message_id);
      let data = null;
      try {
        data = JSON.parse(String(row.data ?? ""));
      } catch {
        data = null;
      }
      const list = map.get(id);
      const part = { type: String(row.type ?? ""), data };
      if (list) list.push(part);
      else map.set(id, [part]);
    }
  }
  return map;
}

function syncResult(db, extra) {
  const counts = countsCache ?? indexCounts(db);
  return {
    ok: true,
    sourceDb: SOURCE_DB,
    added: 0,
    updated: 0,
    removedMessages: 0,
    removedSessions: 0,
    changed: 0,
    gen: genCache ?? (Number(getMeta(db, "gen")) || 0),
    ...extra,
    ...counts,
  };
}

/** L0 命中：不发任何查询（计数走内存缓存）。 */
function skippedSync(db, startedAt) {
  return syncResult(db, {
    skipped: true,
    mode: "skip",
    elapsedMs: Date.now() - startedAt,
  });
}

/**
 * 全量/增量同步（异步：批间让出事件循环，搜索请求不被长同步阻塞）。
 *
 * 三级闸门：
 *   L0 源库文件指纹不变 → 直接返回（不扫表）；
 *   L1 会话水位（条数/最大 seq/最后写入时间）不变 → 跳过该会话；
 *   L2 只对变化会话逐条比对消息水位（不读 data）；
 *   L3 只对真正变化的 id 读正文、重新切片段。
 *
 * 在途互斥：并发调用复用同一个进行中的同步，不重复干活。
 */
let syncInFlight = null;

export function sync() {
  if (isolatedSync) return isolatedSync;
  if (syncInFlight) return syncInFlight;
  syncInFlight = withSyncLock(() => runSync()).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

/** 让出事件循环一轮，让排在后面的搜索/状态请求先跑。 */
function yieldLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 把过期同步排到当前响应之后执行；不阻塞查询，也不重复排队。
 * 失败只写 stderr，不打断检索（旧索引仍可用，下次请求/事件会再试）。
 */
function scheduleBackgroundSync(delay = 0) {
  if (syncInFlight) return;
  if (backgroundSyncTimer) {
    if (delay <= 0) return;
    clearTimeout(backgroundSyncTimer);
    backgroundSyncTimer = null;
  }
  backgroundSyncTimer = setTimeout(() => {
    backgroundSyncTimer = null;
    if (syncInFlight) return;
    // 独立进程同步：源库/索引冷盘读写再慢也不占用常驻 worker 的检索/预览事件循环。
    void runIsolatedSync().catch((error) => {
      process.stderr.write(
        `oc-allsearch 后台同步失败: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
  }, delay);
  backgroundSyncTimer.unref?.();
}

let isolatedSync = null;
let isolatedChild = null;

function stopIsolatedChild() {
  const child = isolatedChild;
  if (!child) return Promise.resolve();
  isolatedChild = null;
  return new Promise((resolve) => {
    let settled = false;
    let killTimer = null;
    let waitTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (waitTimer) clearTimeout(waitTimer);
      resolve();
    };
    child.once("close", finish);
    child.once("error", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    // 隔离同步子进程可能正阻塞在 SQLite 调用里：宽限 500ms 后强杀，
    // 最迟 1.2s 结束等待，确保父进程先于宿主侧看门狗退出。
    killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出。
      }
    }, 500);
    killTimer.unref?.();
    waitTimer = setTimeout(finish, 1200);
    waitTimer.unref?.();
  });
}

/** 在独立 node 子进程跑一轮增量同步，主 worker 保持即时响应检索/预览。 */
function runIsolatedSync() {
  const workerPath = process.argv[1];
  if (!DEFER_BACKGROUND_SYNC || !workerPath) return sync();
  if (isolatedSync) return isolatedSync;
  if (syncInFlight) return syncInFlight;
  const promise = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, "sync", "--json"], {
      env: { ...process.env, OC_ALLSEARCH_VERBOSE: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    isolatedChild = child;
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (isolatedChild === child) isolatedChild = null;
      reject(error);
    });
    child.on("close", (code) => {
      if (isolatedChild === child) isolatedChild = null;
      // 子进程可能已增量写入或整体换代：无论成败都对齐句柄身份并丢弃元数据缓存。
      reconcileIndexIdentity();
      if (indexDb) invalidateSearchCache(indexDb);
      if (code !== 0) {
        reject(new Error(stderr.trim().slice(-400) || `sync 子进程退出 ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        resolve(parsed);
      } catch {
        reject(new Error(`sync 子进程输出不是 JSON: ${stdout.slice(0, 200)}`));
      }
    });
  });
  isolatedSync = promise.finally(() => {
    isolatedSync = null;
  });
  return isolatedSync;
}

async function runSync() {
  const startedAt = Date.now();
  const sourceState = sourceInfo();
  const sig = sourceSignature();
  const db = getIndex();
  const pendingRebuild = getMeta(db, "rebuild_pending") === "1";

  if (!pendingRebuild && sigCache.sig === sig) {
    return skippedSync(db, startedAt);
  }
  if (!pendingRebuild && getMeta(db, "source_sig") === sig) {
    sigCache = { sig };
    return skippedSync(db, startedAt);
  }

  const source = openSource();
  try {
    const sourceSessions = readSessionRows(source);
    const aggregates = readSessionAggregates(source);
    const indexSessions = getSessionWatermarks(db);

    const changedSessions = [];
    const touchedSessionIds = [];
    const sourceSessionIds = new Set();

    for (const session of sourceSessions) {
      const id = String(session.id);
      sourceSessionIds.add(id);
      const agg = aggregates.get(id) ?? {
        msg_count: 0,
        seq_max: 0,
        last_msg_updated: 0,
        part_count: 0,
        part_max_updated: 0,
      };
      const row = {
        id,
        title: session.title || "",
        directory: session.directory || "",
        parent_id: session.parent_id ?? null,
        time_created: Number(session.time_created) || 0,
        time_updated: Number(session.time_updated) || 0,
        msg_count: agg.msg_count,
        seq_max: agg.seq_max,
        last_msg_updated: agg.last_msg_updated,
        part_count: agg.part_count,
        part_max_updated: agg.part_max_updated,
      };
      const old = indexSessions.get(id);
      const drifted =
        !old ||
        old.msg_count !== row.msg_count ||
        old.seq_max !== row.seq_max ||
        old.last_msg_updated !== row.last_msg_updated ||
        old.part_count !== row.part_count ||
        old.part_max_updated !== row.part_max_updated ||
        old.title !== row.title ||
        old.directory !== row.directory ||
        old.parent_id !== row.parent_id ||
        old.time_created !== row.time_created ||
        old.time_updated !== row.time_updated;
      if (drifted) {
        changedSessions.push(row);
        touchedSessionIds.push(id);
      }
    }

    const removedSessions = [];
    for (const id of indexSessions.keys()) {
      if (!sourceSessionIds.has(id)) removedSessions.push(id);
    }

    // L2：只对水位变过的会话逐条比对，不读正文。
    const listSessionMessages = source.prepare(
      `SELECT id, session_id, type, seq, time_created, time_updated,
              length(data) AS data_length
       FROM session_message WHERE session_id = ?`,
    );
    const changedMessages = [];
    const changedMessageIds = new Set();
    const removedMessageIds = [];
    let addedCount = 0;
    let updatedCount = 0;
    const changedSessionById = new Map(changedSessions.map((row) => [row.id, row]));
    for (const sessionId of touchedSessionIds) {
      const rows = listSessionMessages.all(sessionId);
      const old = getSessionMessageWatermarks(db, sessionId);
      const oldSession = indexSessions.get(sessionId);
      const newSession = changedSessionById.get(sessionId);
      const seen = new Set();
      for (const row of rows) {
        const id = String(row.id);
        seen.add(id);
        const prev = old.get(id);
        if (
          !prev ||
          prev.type !== String(row.type) ||
          prev.seq !== (Number(row.seq) || 0) ||
          prev.time_updated !== (Number(row.time_updated) || 0) ||
          prev.data_length !== (Number(row.data_length) || 0)
        ) {
          changedMessages.push(row);
          changedMessageIds.add(id);
          if (prev) updatedCount += 1;
          else addedCount += 1;
        }
      }

      // part 水位变化但消息行指纹未必变化：按 part 时间戳把相关消息补进重抽集合；
      // 删除/异常无法定位时保守回退到该会话全部消息，且只有完成重抽后才提交新 part 水位。
      if (oldSession && newSession) {
        const partChanged =
          oldSession.part_count !== newSession.part_count ||
          oldSession.part_max_updated !== newSession.part_max_updated;
        if (partChanged) {
          const candidates = new Set();
          if (newSession.part_count < oldSession.part_count) {
            for (const row of rows) candidates.add(String(row.id));
          } else if (hasPartTable(source)) {
            const threshold = Number(oldSession.part_max_updated) || 0;
            const affected = source
              .prepare(
                `SELECT DISTINCT message_id FROM session_part
                 WHERE session_id = ? AND (time_updated > ? OR time_created > ?)`,
              )
              .all(sessionId, threshold, threshold);
            for (const item of affected) candidates.add(String(item.message_id));
          }
          if (!candidates.size && newSession.part_count !== oldSession.part_count) {
            for (const row of rows) candidates.add(String(row.id));
          }
          for (const row of rows) {
            const id = String(row.id);
            if (!candidates.has(id) || changedMessageIds.has(id)) continue;
            changedMessages.push(row);
            changedMessageIds.add(id);
            updatedCount += 1;
          }
        }
      }

      for (const id of old.keys()) {
        if (!seen.has(id)) removedMessageIds.push(id);
      }
    }

    const counts = indexCounts(db);
    const totalChanges = changedMessages.length + removedMessageIds.length + removedSessions.length;
    if (pendingRebuild || counts.segments === 0 || totalChanges >= REBUILD_THRESHOLD) {
      return await rebuildIndex(source, sourceState, sig, startedAt, {
        reason: pendingRebuild
          ? "schema 迁移后首次同步"
          : counts.segments === 0
            ? "索引为空"
            : `积压 ${totalChanges} 条 ≥ 阈值 ${REBUILD_THRESHOLD}`,
        totalChanges,
      });
    }

    if (removedMessageIds.length) {
      db.exec("BEGIN");
      try {
        for (const id of removedMessageIds) deleteIndexMessage(db, id);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }

    const fetchMessage = source.prepare(
      `SELECT id, session_id, type, seq, time_created, time_updated,
              length(data) AS data_length, data
       FROM session_message WHERE id = ?`,
    );

    let done = 0;
    let partPathCount = 0;
    let inlinePathCount = 0;
    const gapSamples = [];
    // 小块写入 + 频繁 yield：单条源消息可能带大 part，不能按 500 条一批堵住检索/预览响应。
    const SYNC_WRITE_CHUNK = 1;
    for (let offset = 0; offset < changedMessages.length; offset += SYNC_WRITE_CHUNK) {
      const batch = changedMessages.slice(offset, offset + SYNC_WRITE_CHUNK);
      const partRows = readPartRows(source, batch.map((row) => String(row.id)));
      db.exec("BEGIN");
      try {
        for (const row of batch) {
          const full = fetchMessage.get(String(row.id));
          if (!full) continue;
          const result = writeMessageRow(db, full, undefined, partRows);
          if (result.path === "part") partPathCount += 1;
          else if (result.path === "inline") inlinePathCount += 1;
          if (result.gap) gapSamples.push(gapInfo(row, result, partRows?.get(String(row.id))));
          done += 1;
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      log(`同步进度 ${Math.min(offset + SYNC_WRITE_CHUNK, changedMessages.length)}/${changedMessages.length}`);
      await yieldLoop();
    }

    // 会话水位必须等本轮消息全部写完再更新：若中途被中断/报错，水位保持旧值，
    // 下一轮同步才会重新识别并补齐尚未写入的消息，避免永久漏段。
    db.exec("BEGIN");
    try {
      for (const row of changedSessions) upsertSession(db, row);
      for (const id of removedSessions) deleteIndexSession(db, id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    const elapsedMs = Date.now() - startedAt;
    db.exec("BEGIN");
    try {
      setMeta(db, "last_sync_at", Date.now());
      setMeta(db, "source_path", sourceState.path);
      setMeta(db, "source_mtime", sourceState.mtime);
      setMeta(db, "source_size", sourceState.size);
      setMeta(db, "source_sig", sig);
      setMeta(db, "last_sync_ms", elapsedMs);
      setMeta(db, "last_sync_skipped", "0");
      setMeta(db, "last_gap_count", String(gapSamples.length));
      setMeta(db, "last_gap_samples", JSON.stringify(gapSamples.slice(0, GAP_SAMPLE_LIMIT)));
      setMeta(db, "last_error", "");
      bumpIndexRevision(db);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    sigCache = { sig };
    countsCache = indexCounts(db);
    genCache = Number(getMeta(db, "gen")) || 0;

    return syncResult(db, {
      skipped: false,
      mode: "incremental",
      added: addedCount,
      updated: updatedCount,
      removedMessages: removedMessageIds.length,
      removedSessions: removedSessions.length,
      changed: changedMessages.length,
      written: done,
      partPath: partPathCount,
      inlinePath: inlinePathCount,
      gaps: gapSamples.length,
      gapSamples,
      elapsedMs,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      setMeta(db, "last_error", message);
    } catch {
      // 索引不可写时保留原始错误。
    }
    throw error;
  } finally {
    source.close();
  }
}

/**
 * 重建模式：写到 `<索引>.new`，校验通过后原子换代。
 *
 * 失败时删掉半成品、保留旧索引并向上抛错。
 */
async function rebuildIndex(source, sourceState, sig, startedAt, detail) {
  const db = getIndex();
  const prevGen = Number(getMeta(db, "gen")) || 0;
  const prevRevision = indexRevision(db);
  const tempPath = `${INDEX_PATH}.new.${process.pid}.${Date.now()}`;
  removeFile(tempPath);

  const sourceSessions = readSessionRows(source);
  const sourceSessionIds = new Set(sourceSessions.map((session) => String(session.id)));
  const aggregates = readSessionAggregates(source);
  const oldSegmentIds = readSegmentIdMap(db);
  // 重建只重写会话/消息/片段，不能顺手丢掉已回填的 LLM/记忆摘要。
  // 读取失败必须中止重建，不能把 I/O/结构错误静默当作「没有摘要」。
  let oldSummaries;
  try {
    oldSummaries = db
      .prepare(
        `SELECT session_id, source, project, doing, solved, model, source_hash, updated_at
         FROM summary`,
      )
      .all();
  } catch (error) {
    throw new Error(
      `重建读取旧摘要失败，旧索引保留：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let fresh = null;
  let written = 0;
  let partPathCount = 0;
  let inlinePathCount = 0;
  const gapSamples = [];

  try {
    fresh = openIndex(tempPath);
    // 重建产物是临时文件，校验不过就整个删掉：关掉回滚日志与 fsync 换速度。
    // 本机机械盘上这一步能把 18,900 段的写入从 45 s 压到 20 s 以内。
    fresh.exec("PRAGMA journal_mode = OFF;");
    fresh.exec("PRAGMA synchronous = OFF;");

    // 新片段的自增 id 必须先越过旧 id 上界：增量落库按「变更顺序」分配的旧 id
    // 与重建的会话顺序不一致，否则自增 id 会先占用旧 id，插入时撞 UNIQUE。
    const maxOldSegmentId = oldSegmentIds.size
      ? Math.max(...oldSegmentIds.values())
      : 0;
    if (maxOldSegmentId > 0) {
      const advanced = fresh
        .prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'segment'")
        .run(maxOldSegmentId);
      if (Number(advanced.changes) === 0) {
        fresh
          .prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('segment', ?)")
          .run(maxOldSegmentId);
      }
    }

    fresh.exec("BEGIN");
    try {
      for (const session of sourceSessions) {
        const id = String(session.id);
        const agg = aggregates.get(id) ?? {
          msg_count: 0,
          seq_max: 0,
          last_msg_updated: 0,
          part_count: 0,
          part_max_updated: 0,
        };
        upsertSession(fresh, {
          id,
          title: session.title || "",
          directory: session.directory || "",
          parent_id: session.parent_id ?? null,
          time_created: Number(session.time_created) || 0,
          time_updated: Number(session.time_updated) || 0,
          msg_count: agg.msg_count,
          seq_max: agg.seq_max,
          last_msg_updated: agg.last_msg_updated,
          part_count: agg.part_count,
          part_max_updated: agg.part_max_updated,
        });
      }
      for (const row of oldSummaries) {
        const sessionId = String(row.session_id ?? "");
        if (!sessionId || !sourceSessionIds.has(sessionId)) continue;
        saveSummary(fresh, {
          sessionId,
          source: String(row.source ?? "llm"),
          project: String(row.project ?? ""),
          doing: String(row.doing ?? ""),
          solved: String(row.solved ?? ""),
          model: row.model == null ? null : String(row.model),
          sourceHash: row.source_hash == null ? null : String(row.source_hash),
          updatedAt: Number(row.updated_at) || Date.now(),
        });
      }
      fresh.exec("COMMIT");
    } catch (error) {
      fresh.exec("ROLLBACK");
      throw error;
    }

    // 分页读源库正文：单页 BATCH_SIZE 条，避免整会话读进内存。
    const pageStmt = source.prepare(
      `SELECT id, session_id, type, seq, time_created, time_updated,
              length(data) AS data_length, data
       FROM session_message
       WHERE session_id = ?
         AND (COALESCE(seq, 0) > ? OR (COALESCE(seq, 0) = ? AND id > ?))
       ORDER BY COALESCE(seq, 0), id
       LIMIT ?`,
    );
    for (const session of sourceSessions) {
      const sessionId = String(session.id);
      let lastSeq = Number.MIN_SAFE_INTEGER;
      let lastId = "";
      while (true) {
        const batch = pageStmt.all(sessionId, lastSeq, lastSeq, lastId, BATCH_SIZE);
        if (!batch.length) break;
        const partRows = readPartRows(source, batch.map((row) => String(row.id)));
        fresh.exec("BEGIN");
        try {
          for (const row of batch) {
            const result = writeMessageRow(fresh, row, oldSegmentIds, partRows);
            if (result.path === "part") partPathCount += 1;
            else if (result.path === "inline") inlinePathCount += 1;
            if (result.gap) gapSamples.push(gapInfo(row, result, partRows?.get(String(row.id))));
            written += 1;
          }
          fresh.exec("COMMIT");
        } catch (error) {
          fresh.exec("ROLLBACK");
          throw error;
        }
        const tail = batch[batch.length - 1];
        lastSeq = Number(tail.seq) || 0;
        lastId = String(tail.id);
        log(`重建进度 ${written}`);
        await yieldLoop();
      }
    }

    const sourceSessionCount = Number(
      source.prepare("SELECT count(*) AS c FROM session_v2").get()?.c,
    ) || 0;
    // 只统计源库里挂在这些 session_v2 会话下的消息；孤儿 message 行不属于重建范围，
    // 若计入总数会导致重建校验永远失败。
    const sourceMessageCount = Number(
      source
        .prepare(
          "SELECT count(*) AS c FROM session_message WHERE session_id IN (SELECT id FROM session_v2)",
        )
        .get()?.c,
    ) || 0;
    const built = indexCounts(fresh);
    if (built.sessions !== sourceSessionCount || built.messages !== sourceMessageCount) {
      throw new Error(
        `重建校验失败：源库 ${sourceSessionCount} 会话 / ${sourceMessageCount} 消息，` +
          `新索引 ${built.sessions} / ${built.messages}`,
      );
    }

    const elapsedMs = Date.now() - startedAt;
    setMeta(fresh, "gen", prevGen + 1);
    setMeta(fresh, "source_path", sourceState.path);
    setMeta(fresh, "source_mtime", sourceState.mtime);
    setMeta(fresh, "source_size", sourceState.size);
    setMeta(fresh, "source_sig", sig);
    setMeta(fresh, "last_sync_at", Date.now());
    setMeta(fresh, "last_sync_ms", elapsedMs);
    setMeta(fresh, "last_sync_skipped", "0");
    setMeta(fresh, "rebuild_pending", "0");
    setMeta(fresh, "last_gap_count", String(gapSamples.length));
    setMeta(fresh, "last_gap_samples", JSON.stringify(gapSamples.slice(0, GAP_SAMPLE_LIMIT)));
    setMeta(fresh, "last_error", "");
    bumpIndexRevision(fresh, prevRevision + 1);
  } catch (error) {
    try {
      fresh?.close();
    } catch {
      // 半成品句柄关闭失败不影响清理。
    }
    removeFile(tempPath);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`索引重建失败，旧索引保留：${message}`);
  }

  try {
    fresh.close();
  } catch {
    // 关闭失败不阻断换代：Linux 上 rename 与句柄无关。
  }
  closeIndex();
  // 旧 WAL/SHM 与旧索引 inode 绑定：先改名退役，避免新索引读取旧日志；
  // 退役文件不占用新索引路径，其他仍持有旧 inode 的只读连接不受路径替换影响。
  const retired = [];
  const stamp = `${process.pid}.${Date.now()}`;
  for (const suffix of ["-wal", "-shm"]) {
    const sourcePath = `${INDEX_PATH}${suffix}`;
    const retiredPath = `${INDEX_PATH}.retired-${stamp}${suffix}`;
    try {
      if (existsSync(sourcePath)) {
        renameSync(sourcePath, retiredPath);
        retired.push(retiredPath);
      }
    } catch {
      // 旧附属文件不存在或已由其他连接清理。
    }
  }
  try {
    renameSync(tempPath, INDEX_PATH);
  } catch (error) {
    removeFile(tempPath);
    // 换代失败：把刚退役的旧 WAL/SHM 还原，避免破坏旧索引。
    for (const retiredPath of retired) {
      const suffix = retiredPath.endsWith("-wal") ? "-wal" : "-shm";
      try {
        renameSync(retiredPath, `${INDEX_PATH}${suffix}`);
      } catch {
        // 还原失败时保留退役文件，交由上层显式错误处理。
      }
    }
    getIndex();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`索引换代失败，旧索引保留：${message}`);
  }
  for (const retiredPath of retired) {
    try {
      rmSync(retiredPath, { force: true });
    } catch {
      // 清理退役文件失败不影响新索引。
    }
  }

  const swapped = getIndex();
  sigCache = { sig };
  countsCache = indexCounts(swapped);
  genCache = prevGen + 1;
  const elapsedMs = Date.now() - startedAt;
  return syncResult(swapped, {
    skipped: false,
    mode: "rebuild",
    reason: detail.reason,
    changed: detail.totalChanges,
    written,
    partPath: partPathCount,
    inlinePath: inlinePathCount,
    gaps: gapSamples.length,
    gapSamples,
    gen: prevGen + 1,
    elapsedMs,
  });
}

/** 现役索引里 (message_id, ordinal) → segment id，重建时沿用，保证重建前后 id 稳定。 */
function readSegmentIdMap(db) {
  try {
    const rows = db.prepare("SELECT id, message_id, ordinal FROM segment").all();
    const map = new Map();
    for (const row of rows) {
      map.set(`${String(row.message_id)}#${Number(row.ordinal) || 0}`, Number(row.id) || 0);
    }
    return map;
  } catch {
    // 旧索引不可读时退回全新 id，不影响正确性。
    return new Map();
  }
}

/** 删掉索引文件及其 WAL 附属文件，容忍不存在。 */
function removeFile(path) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${path}${suffix}`, { force: true });
    } catch {
      // 清理失败由后续报错暴露。
    }
  }
}

/** 首次使用或索引过期时自动同步（只读内存水位，不打开源库）。 */
async function ensureFresh(options = {}) {
  // 索引文件被外部进程整体替换（CLI/隔离子进程重建换代）时，旧句柄指向已换走的 inode，
  // 其 meta 永远与源库一致 → 本进程会一直空转、一直提供陈旧数据。必须放在节流/强制同步之前。
  if (reconcileIndexIdentity()) lastSyncCheck = 0;

  const force = options.force === true;
  if (force) return sync();

  const now = Date.now();
  if (now - lastSyncCheck < 1000) return null;
  lastSyncCheck = now;

  // 已有同步在途：不等它（可能几十秒），先用现有索引应答；同步结束后
  // 下一次检查会自然补上增量。
  if (syncInFlight) return null;

  if (!existsSync(INDEX_PATH)) return sync();
  try {
    const db = getIndex();
    const lastSyncAt = Number(getMeta(db, "last_sync_at")) || 0;
    // 只需判断索引是否为空：用 EXISTS 探测一行，避免首查冷盘 count(*) 扫整张索引（实测 ~4s）。
    const hasSegments = countsCache
      ? countsCache.segments > 0
      : Boolean(db.prepare("SELECT 1 FROM segment LIMIT 1").get());
    if (!hasSegments || lastSyncAt === 0) return sync();
    if (now - lastSyncAt > SYNC_INTERVAL_MS) {
      if (DEFER_BACKGROUND_SYNC) {
        scheduleBackgroundSync(1000);
        return null;
      }
      return sync();
    }
    return null;
  } catch {
    // 索引句柄打不开时退回完整状态检查，让 sync/重建路径给出明确错误。
    const state = status({ withPartRows: false });
    if (!state.ready) return sync();
    if (now - (state.lastSyncAt || 0) > SYNC_INTERVAL_MS) {
      if (DEFER_BACKGROUND_SYNC) {
        scheduleBackgroundSync(1000);
        return null;
      }
      return sync();
    }
    return null;
  }
}

async function doSearch(params = {}) {
  await ensureFresh({ force: params.forceSync === true });
  const db = getIndex();
  return searchSegments(db, params.query, {
    limit: params.limit,
    offset: params.offset,
    includeReasoning: params.includeReasoning === true,
    includeTools: params.includeTools !== false,
    snippetLimit: params.snippetLimit,
  });
}

async function doSmartCandidates(params = {}) {
  await ensureFresh({ force: params.forceSync === true });
  const db = getIndex();
  const stats = {};
  const normalizeLanes = (rawLanes) =>
    Array.isArray(rawLanes)
      ? rawLanes
          .slice(0, 6)
          .map((lane) => {
            const rawTerms = Array.isArray(lane)
              ? lane
              : lane && typeof lane === "object" && Array.isArray(lane.terms)
                ? lane.terms
                : [];
            const clean = rawTerms
              .slice(0, 16)
              .map((term) => String(term ?? "").trim())
              .filter(Boolean);
            const weight = Number(lane && typeof lane === "object" ? lane.weight : NaN);
            return clean.length
              ? { terms: clean, weight: Number.isFinite(weight) ? weight : undefined }
              : null;
          })
          .filter(Boolean)
      : [];
  const groups = Array.isArray(params.groups)
    ? params.groups
        .slice(0, 8)
        .map((group) => {
          if (!group || typeof group !== "object") return null;
          const terms = Array.isArray(group.terms)
            ? group.terms
                .slice(0, 16)
                .map((term) => String(term ?? "").trim())
                .filter(Boolean)
            : [];
          if (!terms.length) return null;
          const base = group.base === true || group.name === "base";
          const weight = Number(group.weight);
          const lanes = normalizeLanes(group.lanes);
          return {
            name: String(group.name ?? "group").trim().slice(0, 32) || "group",
            terms,
            weight: Number.isFinite(weight) && weight > 0 ? weight : 1,
            base,
            ...(lanes.length && base ? { lanes } : {}),
          };
        })
        .filter(Boolean)
    : [];
  if (groups.length) {
    const options = {
      limit: Number(params.limit) || undefined,
      groupCap: Number(params.groupCap) || undefined,
      sessionCap: Number(params.sessionCap) || undefined,
      commonRatio: Number.isFinite(Number(params.commonRatio))
        ? Number(params.commonRatio)
        : undefined,
      maxPerSession: Number(params.maxPerSession) || undefined,
      overflowMaxPerSession: Number(params.overflowMaxPerSession) || undefined,
      maxChars: Number(params.maxChars) || undefined,
      since: Number(params.since) || undefined,
      until: Number(params.until) || undefined,
      includeReasoning: params.includeReasoning === true,
      includeTools: params.includeTools !== false,
      stats,
    };
    const result = smartGroupedCandidates(db, groups, options);
    return { ...result, stats };
  }
  const terms = Array.isArray(params.terms)
    ? params.terms
        .slice(0, 16)
        .map((term) => String(term ?? "").trim())
        .filter(Boolean)
    : [];
  const lanes = normalizeLanes(params.lanes);
  if (!terms.length && !lanes.length) {
    return { terms: [], matched: 0, hitTerms: [], hitGroups: [], candidates: [] };
  }
  const options = {
    lanes,
    limit: Number(params.limit) || undefined,
    maxPerSession: Number(params.maxPerSession) || undefined,
    overflowMaxPerSession: Number(params.overflowMaxPerSession) || undefined,
    fallbackReserve: Number(params.fallbackReserve),
    maxChars: Number(params.maxChars) || undefined,
    since: Number(params.since) || undefined,
    until: Number(params.until) || undefined,
    includeReasoning: params.includeReasoning === true,
    includeTools: params.includeTools !== false,
    stats,
  };
  if (!Number.isFinite(options.fallbackReserve)) delete options.fallbackReserve;
  const result = smartCandidates(db, terms, options);
  return { ...result, stats };
}

async function doSmartExpand(params = {}) {
  await ensureFresh({ force: params.forceSync === true });
  const db = getIndex();
  const items = Array.isArray(params.items)
    ? params.items.slice(0, 24).map((item) => {
        if (typeof item === "number" || typeof item === "string") {
          return { segmentId: Number(item) };
        }
        if (item && typeof item === "object") {
          return { segmentId: Number(item.segmentId) };
        }
        return { segmentId: 0 };
      })
    : [];
  const terms = Array.isArray(params.terms)
    ? params.terms
        .slice(0, 48)
        .map((term) => String(term ?? "").trim())
        .filter(Boolean)
    : [];
  const maxChars = Math.max(120, Math.min(Number(params.maxChars) || 900, 1200));
  const stats = {};
  const result = expandSmartCandidates(db, items, terms, {
    maxChars,
    includeReasoning: params.includeReasoning === true,
    includeTools: params.includeTools !== false,
    stats,
  });
  return { ...result, stats };
}

async function doStream(params = {}) {
  await ensureFresh();
  const db = getIndex();
  const sessionId = String(params.sessionId ?? "").trim();
  if (!sessionId) {
    const error = new Error("sessionId 无效");
    error.code = "not_found";
    throw error;
  }

  const result = sessionStream(db, sessionId, {
    offset: params.offset,
    limit: params.limit,
    anchorSegmentId: params.anchorSegmentId,
    maxChars: params.maxChars,
  });
  if (!result) {
    const error = new Error(`会话不在索引中: ${sessionId}`);
    error.code = "not_found";
    throw error;
  }
  return result;
}

async function doRead(params = {}) {
  await ensureFresh();
  const db = getIndex();
  const segmentId = Number(params.segmentId);
  if (!Number.isInteger(segmentId) || segmentId <= 0) {
    throw new Error(`segmentId 无效: ${params.segmentId}`);
  }
  return readSegment(db, segmentId);
}

async function getMemoryMap() {
  if (Date.now() - memoryCache.at < MEMORY_TTL_MS) return memoryCache.map;
  const map = await fetchMemorySummaries();
  memoryCache = { at: Date.now(), map };
  return map;
}

function segmentText(db, sessionId, kind, direction) {
  const row = db.prepare(
    `SELECT text FROM segment
     WHERE session_id = ? AND kind = ?
     ORDER BY ts ${direction}, id ${direction}
     LIMIT 1`,
  ).get(String(sessionId), String(kind));
  return row ? String(row.text || "") : "";
}

function projectStats(db, project, fallbackUpdated) {
  const rows = db.prepare("SELECT directory, time_updated FROM session").all();
  let count = 0;
  let lastActive = 0;
  for (const row of rows) {
    if (projectName(row.directory) !== project) continue;
    count += 1;
    lastActive = Math.max(lastActive, Number(row.time_updated) || 0);
  }
  if (!count) {
    count = 1;
    lastActive = fallbackUpdated || 0;
  }
  return { count, lastActive };
}

async function doSummary(params = {}) {
  await ensureFresh();
  const sessionId = String(params.sessionId ?? "").trim();
  if (!sessionId) {
    const error = new Error("sessionId 无效");
    error.code = "not_found";
    throw error;
  }

  if (!getIndexSession(getIndex(), sessionId)) {
    const error = new Error(`会话不在索引中: ${sessionId}`);
    error.code = "not_found";
    throw error;
  }

  // 记忆来自本地 HTTP，先在锁外拉取；随后在同步锁内读取并写摘要，
  // 避免重建换代期间把自动摘要写进旧 inode 而丢失。
  const memories = await getMemoryMap();
  return withSyncLock(async () => {
    reconcileIndexIdentity();
    const db = getIndex();
    const session = getIndexSession(db, sessionId);
    if (!session) {
      const error = new Error(`会话不在索引中: ${sessionId}`);
      error.code = "not_found";
      throw error;
    }

    const auto = autoSummary({
      title: session.title,
      directory: session.directory,
      firstUser: segmentText(db, sessionId, "user", "ASC"),
      lastAssistant: segmentText(db, sessionId, "assistant", "DESC"),
      lastTool: segmentText(db, sessionId, "tool", "DESC"),
    });

    const stored = getSummary(db, sessionId);
    const memory = memories.get(sessionId) ?? null;
    const chosen = chooseSummary({
      stored,
      memory,
      auto,
      sessionUpdated: session.time_updated,
    });

    if (chosen.source === "auto") {
      const changed =
        !stored ||
        stored.source !== "auto" ||
        stored.project !== chosen.project ||
        stored.doing !== chosen.doing ||
        stored.solved !== chosen.solved ||
        stored.updatedAt < (session.time_updated || 0);
      if (changed) {
        saveSummary(db, {
          sessionId,
          source: "auto",
          project: chosen.project,
          doing: chosen.doing,
          solved: chosen.solved,
          // 用会话真实时间兜底，本机时钟回拨不会让摘要停在旧状态。
          updatedAt: Math.max(Number(session.time_updated) || 0, Date.now()),
        });
      }
    }

    const stats = projectStats(db, chosen.project, session.time_updated);
    return {
      source: chosen.source,
      project: chosen.project,
      doing: chosen.doing,
      solved: chosen.solved,
      sessionCount: stats.count,
      lastActive: stats.lastActive,
    };
  });
}

// ---------- 单次 CLI ----------

const USAGE = `用法:
  node plugin/worker.mjs status [--json]
  node plugin/worker.mjs sync [--json]
  node plugin/worker.mjs search <关键词...> [选项]
  node plugin/worker.mjs read <segmentId> [--json]
  node plugin/worker.mjs summary <sessionId> [--json]
  node plugin/worker.mjs stream <sessionId> [--limit N] [--anchor N] [--json]
  node plugin/worker.mjs --serve

search 选项:
  --limit <n>           最多输出条数（默认 20）
  --include-reasoning   也搜思考过程
  --no-tools            不搜工具调用内容
  --json                输出 JSON
  --no-color            关闭关键词高亮

环境变量:
  OPENCODE_DB           覆盖会话库路径
  OC_ALLSEARCH_INDEX       覆盖索引文件路径
  OC_ALLSEARCH_REBUILD_THRESHOLD  积压多少条改走重建（默认 2000）
  OC_ALLSEARCH_VERBOSE=1   输出同步进度到 stderr
`;

function parseArgs(argv) {
  const opts = {
    json: false,
    limit: 20,
    includeReasoning: false,
    includeTools: true,
    color: process.stdout.isTTY && !process.env.NO_COLOR,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--include-reasoning") opts.includeReasoning = true;
    else if (arg === "--no-tools") opts.includeTools = false;
    else if (arg === "--no-color") opts.color = false;
    else if (arg === "--anchor") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--anchor 需要一个正整数片段 id");
      }
      opts.anchor = value;
    }
    else if (arg === "--limit") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--limit 需要一个正整数");
      }
      opts.limit = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知选项: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { opts, positional };
}

function highlight(text, terms, enabled) {
  if (!enabled) return text;
  let out = text;
  for (const term of terms) {
    if (!term) continue;
    out = out.split(term).join(`\x1b[1;33m${term}\x1b[0m`);
  }
  return out;
}

function formatTime(ts) {
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

const KIND_LABEL = {
  user: "用户",
  assistant: "回复",
  reasoning: "思考",
  tool: "工具",
  system: "系统",
  synthetic: "合成",
  compaction: "摘要",
};

const SOURCE_LABEL = {
  llm: "LLM",
  memory: "记忆",
  auto: "自动",
};

async function runCli(argv) {
  if (argv[0] === "--serve" || argv[0] === "serve") {
    return serve();
  }

  const command = argv[0];
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }

  // 参数错误属于用法问题，按项目约定返回 2（与未知命令一致），不混进运行时失败的 1。
  let parsed;
  try {
    parsed = parseArgs(argv.slice(1));
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n\n${USAGE}`);
    return 2;
  }
  const { opts, positional } = parsed;

  if (command === "status") {
    const state = status();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${state.ready ? "就绪" : "未就绪"}  ${state.reason || "索引可用"}\n` +
          `  会话 ${state.indexedSessions}  消息 ${state.indexedMessages}  片段 ${state.indexedSegments}\n` +
          `  part 行 ${state.partRows}  存量空洞 ${state.gapRows}（上次同步新增 ${state.gaps}）\n` +
          (state.gapRows > 0
            ? `  ${opts.color ? "\x1b[33m" : ""}⚠ ${state.gapRows} 条消息无可抽取内容（设计内空洞可查；格式变化会标 unknown-part）${opts.color ? "\x1b[0m" : ""}\n`
            : "") +
          (state.gapSamples?.some((sample) => sample?.reason === "unknown-part")
            ? `  ${opts.color ? "\x1b[31m" : ""}⚠ 检测到未知 part 类型（上次同步）——存储格式可能再次变化${opts.color ? "\x1b[0m" : ""}\n`
            : "") +
          `  索引 ${state.dbPath}\n` +
          `  源库 ${state.sourceDb}\n` +
          (state.lastSyncAt ? `  上次同步 ${formatTime(state.lastSyncAt)}\n` : "") +
          `  生成 ${state.gen}  耗时 ${state.lastSyncMs ? `${state.lastSyncMs} ms` : "—"}` +
          `${state.lastSyncSkipped ? "（空转跳过）" : ""}\n` +
          (state.sourceSig ? `  源库指纹 ${state.sourceSig}\n` : "") +
          (state.error ? `  错误 ${state.error}\n` : ""),
      );
    }
    return 0;
  }

  if (command === "sync") {
    const result = await sync();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.skipped) {
      process.stdout.write(`空转跳过（${result.elapsedMs} ms）：源库文件指纹未变\n`);
    } else {
      const mode = result.mode === "rebuild" ? "重建" : "增量";
      const c = (code, text) => (opts.color ? `\x1b[${code}m${text}\x1b[0m` : text);
      const gapNote = result.gaps > 0
        ? `\n  ${c("33", `⚠ ${result.gaps} 条消息无可抽取内容（存量已入索引，可用 status 查看）`)}`
        : "";
      const formatAlert = result.gapSamples?.some(
        (sample) => sample?.reason === "unknown-part",
      )
        ? `\n  ${c("31", "⚠ 出现未知 part 类型——存储格式可能再次变化，需检查抽取规则")}`
        : "";
      process.stdout.write(
        `同步完成（${mode}${result.reason ? `：${result.reason}` : ""}，${result.elapsedMs} ms）\n` +
          `  新增 ${result.added}  更新 ${result.updated}  删除消息 ${result.removedMessages}  删除会话 ${result.removedSessions}\n` +
          `  part 路径: ${result.partPath ?? 0} 条 / 内联路径: ${result.inlinePath ?? 0} 条 / gap: ${result.gaps ?? 0} 条${gapNote}${formatAlert}\n` +
          `  现有 会话 ${result.sessions}  消息 ${result.messages}  片段 ${result.segments}  生成 ${result.gen}\n`,
      );
    }
    return 0;
  }

  if (command === "search") {
    const query = positional.join(" ").trim();
    if (!query) {
      process.stderr.write(`search 需要关键词\n\n${USAGE}`);
      return 2;
    }
    const result = await doSearch({
      query,
      limit: opts.limit,
      includeReasoning: opts.includeReasoning,
      includeTools: opts.includeTools,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (!result.items.length) {
      process.stdout.write(
        `没有命中：${query}（模式 ${result.mode}，候选 ${result.candidates}）\n`,
      );
    } else {
      process.stdout.write(
        `命中 ${result.items.length} 条（候选 ${result.candidates}，模式 ${result.mode}）\n\n`,
      );
      for (const item of result.items) {
        process.stdout.write(
          `${formatTime(item.ts)}  ${KIND_LABEL[item.kind] || item.kind}  ${item.title || "(无标题)"}\n` +
            `  ${item.directory}  ${item.sessionId}\n` +
            `  ${highlight(item.snippet, result.terms, opts.color)}\n\n`,
        );
      }
    }
    return result.items.length ? 0 : 1;
  }

  if (command === "summary") {
    const sessionId = positional[0];
    if (!sessionId) {
      process.stderr.write(`summary 需要 sessionId\n\n${USAGE}`);
      return 2;
    }
    const result = await doSummary({ sessionId });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `来源 ${SOURCE_LABEL[result.source] || result.source}\n` +
          `  大项目 ${result.project} · ${result.sessionCount} 个会话` +
          (result.lastActive ? ` · 最近活跃 ${formatTime(result.lastActive)}` : "") +
          `\n  当时在做 ${result.doing}\n  解决 ${result.solved}\n`,
      );
    }
    return 0;
  }

  if (command === "stream") {
    const sessionId = positional[0];
    if (!sessionId) {
      process.stderr.write(`stream 需要 sessionId\n\n${USAGE}`);
      return 2;
    }
    const result = await doStream({
      sessionId,
      limit: opts.limit,
      anchorSegmentId: opts.anchor,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${result.title || "(无标题会话)"} · 共 ${result.total} 条片段，本页 ${result.offset + 1}-${result.offset + result.items.length}` +
          (result.anchorIndex >= 0 ? ` · 命中下标 ${result.anchorIndex}` : "") +
          `\n`,
      );
      for (const item of result.items) {
        const text = item.text.replace(/\s+/g, " ").slice(0, 80);
        process.stdout.write(`  ${String(item.segmentId).padStart(6)}  ${KIND_LABEL[item.kind] || item.kind}  ${text}\n`);
      }
    }
    return 0;
  }

  if (command === "read") {
    const id = positional[0];
    if (!id) {
      process.stderr.write(`read 需要 segmentId\n\n${USAGE}`);
      return 2;
    }
    const result = await doRead({ segmentId: id });
    if (!result) {
      process.stderr.write(`没有这条片段: ${id}\n`);
      return 1;
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${formatTime(result.ts)}  ${KIND_LABEL[result.kind] || result.kind}  ${result.title || "(无标题)"}\n` +
          `  ${result.directory}  ${result.sessionId}  #${result.segmentId}\n\n${result.text}\n`,
      );
    }
    return 0;
  }

  process.stderr.write(`未知命令: ${command}\n\n${USAGE}`);
  return 2;
}

// ---------- 常驻 JSON-RPC ----------

async function handleRequest(request) {
  const method = request?.method;
  const params = request?.params && typeof request.params === "object" ? request.params : {};

  switch (method) {
    case "status":
      return status();
    case "revision": {
      if (!existsSync(INDEX_PATH)) return { revision: "0" };
      reconcileIndexIdentity();
      return { revision: String(indexRevision(getIndex())) };
    }
    case "warm":
      return warmSearchCache(getIndex());
    case "sync":
      return runIsolatedSync();
    case "search":
      return doSearch(params);
    case "smartCandidates":
      return doSmartCandidates(params);
    case "smartExpand":
      return doSmartExpand(params);
    case "summary":
      return doSummary(params);
    case "stream":
      return doStream(params);
    case "read": {
      const result = await doRead(params);
      if (!result) {
        const error = new Error(`没有这条片段: ${params.segmentId}`);
        error.code = "not_found";
        throw error;
      }
      return result;
    }
    default: {
      const error = new Error(`未知方法: ${method}`);
      error.code = "unknown_method";
      throw error;
    }
  }
}

function writeRpcResult(id, result) {
  process.stdout.write(`${JSON.stringify({ id: id ?? null, ok: true, result })}\n`);
}

function writeRpcError(id, error) {
  process.stdout.write(
    `${JSON.stringify({
      id: id ?? null,
      ok: false,
      error: {
        code: error?.code || "internal",
        message:
          error instanceof Error
            ? error.message
            : typeof error?.message === "string"
              ? error.message
              : String(error),
      },
    })}\n`,
  );
}

async function serve() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  process.stderr.write(`oc-allsearch sidecar 就绪，索引 ${INDEX_PATH}\n`);

  let inFlight = 0;
  /** 搜索串行执行；取消可跳过尚未开始的旧查询，避免打字过程中旧扫描排队占满磁盘。 */
  const searchQueue = [];
  let searchPumpRunning = false;

  async function runRequest(request) {
    const startedAt = Date.now();
    try {
      const result = await handleRequest(request);
      if (
        result &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        (request?.method === "smartCandidates" || request?.method === "smartExpand")
      ) {
        const queuedAt = Number(request?.__queuedAt);
        const stats = {
          ...(result.stats && typeof result.stats === "object" ? result.stats : {}),
          queueWaitMs: Number.isFinite(queuedAt) ? Math.max(0, startedAt - queuedAt) : 0,
          execMs: Date.now() - startedAt,
        };
        result.stats = stats;
        if (process.env.OC_ALLSEARCH_VERBOSE === "1") {
          process.stderr.write(
            `oc-allsearch ${request.method} 统计: ${JSON.stringify(stats)}\n`,
          );
        }
      }
      writeRpcResult(request?.id ?? null, result);
    } catch (error) {
      writeRpcError(request?.id ?? null, error);
    } finally {
      inFlight -= 1;
    }
  }

  async function pumpSearchQueue() {
    if (searchPumpRunning) return;
    searchPumpRunning = true;
    try {
      while (searchQueue.length > 0) {
        // 让同一批已到达的取消行先进入事件循环，再启动真正的 SQLite 扫描。
        await yieldLoop();
        const request = searchQueue.shift();
        if (!request) break;
        await runRequest(request);
      }
    } finally {
      searchPumpRunning = false;
      if (searchQueue.length > 0) void pumpSearchQueue();
    }
  }

  for await (const line of lines) {
    const text = line.trim();
    if (!text) continue;

    let request;
    try {
      request = JSON.parse(text);
    } catch {
      writeRpcError(null, { code: "bad_json", message: "请求不是合法 JSON" });
      continue;
    }

    if (!request || typeof request !== "object" || Array.isArray(request)) {
      writeRpcError(null, { code: "bad_json", message: "请求必须是 JSON 对象" });
      continue;
    }

    // 插件 AbortSignal 取消：只把还在排队的同类搜索移除，已经进入 SQLite 的无法中断。
    if (typeof request?.cancel === "number") {
      const id = request.cancel;
      const index = searchQueue.findIndex((queued) => queued.id === id);
      if (index >= 0) {
        const [queued] = searchQueue.splice(index, 1);
        inFlight -= 1;
        writeRpcError(queued.id, Object.assign(new Error("请求已取消"), { code: "aborted" }));
      }
      continue;
    }

    inFlight += 1;
    if (
      request?.method === "search" ||
      request?.method === "smartCandidates" ||
      request?.method === "smartExpand"
    ) {
      request.__queuedAt = Date.now();
      searchQueue.push(request);
      void pumpSearchQueue();
    } else {
      // 不串行 await：长同步期间批间让出事件循环，搜索/状态请求可以穿插应答。
      // 响应按 id 匹配，乱序到达无碍；node 单线程保证单次写不交错。
      void runRequest(request);
    }
  }

  // stdin 关闭后等在途请求收尾，别把还没写出的响应连人带库一起关掉。
  while (inFlight > 0) {
    await yieldLoop();
  }
  if (backgroundSyncTimer) {
    clearTimeout(backgroundSyncTimer);
    backgroundSyncTimer = null;
  }
  // 关停时先终止并等待隔离同步子进程，避免孤儿进程继续写/换代索引。
  if (isolatedChild) await stopIsolatedChild();
  if (isolatedSync) {
    await isolatedSync.catch(() => {});
  }
  if (syncInFlight) {
    await syncInFlight.catch(() => {});
  }
  closeIndex();
  return 0;
}

function closeIndex() {
  try {
    indexDb?.close();
  } catch {
    // 退出路径上忽略关闭错误。
  }
  indexDb = null;
  indexIdentityCache = null;
  countsCache = null;
  genCache = null;
  partTableCache = null;
}

async function main() {
  const argv = process.argv.slice(2);
  // 用 exitCode 而不是 process.exit：大 JSON 输出走管道时，立即退出可能丢掉尾部未刷出的数据。
  try {
    if (argv[0] === "--serve" || argv[0] === "serve") {
      const code = await serve();
      closeIndex();
      process.exitCode = code;
      return;
    }

    const code = await runCli(argv);
    closeIndex();
    process.exitCode = code;
  } catch (error) {
    process.stderr.write(`oc-allsearch 失败: ${error?.message || error}\n`);
    closeIndex();
    process.exitCode = 1;
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await stopIsolatedChild();
  } finally {
    releaseAllLocks();
    closeIndex();
    process.exit(0);
  }
}
process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});

main();