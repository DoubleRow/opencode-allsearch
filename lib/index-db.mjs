/**
 * 旁路 FTS5 索引：schema、写入、检索、状态。
 *
 * 索引库与 opencode.db 完全分离，删掉即可重建。
 */

import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = "7";

const SHORT_SEP = String.fromCharCode(1);

/** 把片段正文转成隔字符形式：每个字符间插入分隔符，使 1–2 字查询成为单个 trigram token。 */
function shortText(text) {
  const chars = Array.from(String(text ?? ""));
  return `${SHORT_SEP}${chars.join(SHORT_SEP)}${SHORT_SEP}`;
}

export const INDEX_DIR =
  process.env.OC_ALLSEARCH_INDEX_DIR || join(homedir(), ".local/share/opencode-allsearch");

export const INDEX_PATH =
  process.env.OC_ALLSEARCH_INDEX || join(INDEX_DIR, "index.db");

const SHORT_INDEX_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS segment_short_fts USING fts5(
  short_text,
  content = '',
  tokenize = 'trigram',
  detail = none,
  contentless_delete = 1
);

CREATE TRIGGER IF NOT EXISTS segment_short_ai AFTER INSERT ON segment BEGIN
  INSERT INTO segment_short_fts(rowid, short_text) VALUES (new.id, oc_short_text(new.text));
END;

CREATE TRIGGER IF NOT EXISTS segment_short_ad AFTER DELETE ON segment BEGIN
  DELETE FROM segment_short_fts WHERE rowid = old.id;
END;

CREATE TRIGGER IF NOT EXISTS segment_short_au AFTER UPDATE OF text ON segment BEGIN
  DELETE FROM segment_short_fts WHERE rowid = old.id;
  INSERT INTO segment_short_fts(rowid, short_text) VALUES (new.id, oc_short_text(new.text));
END;
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL DEFAULT '',
  directory        TEXT NOT NULL DEFAULT '',
  parent_id        TEXT,
  time_created     INTEGER NOT NULL DEFAULT 0,
  time_updated     INTEGER NOT NULL DEFAULT 0,
  seq_max          INTEGER NOT NULL DEFAULT 0,
  msg_count        INTEGER NOT NULL DEFAULT 0,
  last_msg_updated INTEGER NOT NULL DEFAULT 0,
  part_count       INTEGER NOT NULL DEFAULT 0,
  part_max_updated INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS message (
  message_id    TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  type          TEXT NOT NULL,
  time_created  INTEGER NOT NULL DEFAULT 0,
  time_updated  INTEGER NOT NULL DEFAULT 0,
  data_length   INTEGER NOT NULL DEFAULT 0,
  segment_count INTEGER NOT NULL DEFAULT 0,
  seq           INTEGER NOT NULL DEFAULT 0,
  gap           INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS message_session ON message(session_id);

CREATE TABLE IF NOT EXISTS segment (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ordinal    INTEGER NOT NULL DEFAULT 0,
  kind       TEXT NOT NULL,
  ts         INTEGER NOT NULL DEFAULT 0,
  text       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS segment_message ON segment(message_id);
CREATE INDEX IF NOT EXISTS segment_session ON segment(session_id);
CREATE INDEX IF NOT EXISTS segment_kind ON segment(kind);
-- 摘要取首尾片段：WHERE session_id=? AND kind=? ORDER BY ts；无此索引会按 kind 全扫 + 临时排序。
CREATE INDEX IF NOT EXISTS segment_session_kind_ts ON segment(session_id, kind, ts, id);

CREATE VIRTUAL TABLE IF NOT EXISTS segment_fts USING fts5(
  text,
  content = 'segment',
  content_rowid = 'id',
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS segment_ai AFTER INSERT ON segment BEGIN
  INSERT INTO segment_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS segment_ad AFTER DELETE ON segment BEGIN
  INSERT INTO segment_fts(segment_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER IF NOT EXISTS segment_au AFTER UPDATE OF text ON segment BEGIN
  INSERT INTO segment_fts(segment_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO segment_fts(rowid, text) VALUES (new.id, new.text);
END;

-- 窄元数据表：短词候选只查这里和 session（几 MB），不碰含大字段 text 的 segment 页。
CREATE TABLE IF NOT EXISTS segment_meta (
  id         INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind       TEXT NOT NULL,
  ts         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS segment_meta_session ON segment_meta(session_id);

CREATE TRIGGER IF NOT EXISTS segment_meta_ai AFTER INSERT ON segment BEGIN
  INSERT OR REPLACE INTO segment_meta(id, message_id, session_id, kind, ts)
  VALUES (new.id, new.message_id, new.session_id, new.kind, new.ts);
END;

CREATE TRIGGER IF NOT EXISTS segment_meta_ad AFTER DELETE ON segment BEGIN
  DELETE FROM segment_meta WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS segment_meta_au AFTER UPDATE OF message_id, session_id, kind, ts ON segment BEGIN
  INSERT OR REPLACE INTO segment_meta(id, message_id, session_id, kind, ts)
  VALUES (new.id, new.message_id, new.session_id, new.kind, new.ts);
END;

CREATE TABLE IF NOT EXISTS summary (
  session_id  TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  project     TEXT NOT NULL,
  doing       TEXT NOT NULL,
  solved      TEXT NOT NULL,
  model       TEXT,
  source_hash TEXT,
  updated_at  INTEGER NOT NULL
);
${SHORT_INDEX_SCHEMA}
`;

function chmodPrivate(path, mode) {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, mode);
  } catch {
    // 权限收紧失败不应阻断索引，状态里仍会给出路径。
  }
}

/** v3 新增列：会话水位 + 消息 seq。 */
const V3_COLUMNS = [
  ["session", "seq_max", "INTEGER NOT NULL DEFAULT 0"],
  ["session", "msg_count", "INTEGER NOT NULL DEFAULT 0"],
  ["session", "last_msg_updated", "INTEGER NOT NULL DEFAULT 0"],
  ["message", "seq", "INTEGER NOT NULL DEFAULT 0"],
];

function hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => String(row.name) === column);
}

/**
 * v1/v2 → v3：原地补列，不重建、不动已有行。
 *
 * 失败时整体回滚并保留原 `schema_version`，错误向上抛（不静默）。
 * 成功后置 `rebuild_pending`，让下一次同步走重建，把这些列补齐。
 */
function migrateToV3(db, from) {
  db.exec("BEGIN");
  try {
    for (const [table, column, type] of V3_COLUMNS) {
      if (!hasColumn(db, table, column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
    setMeta(db, "schema_version", "3");
    setMeta(db, "rebuild_pending", "1");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `索引 v${from} → v3 迁移失败，已回滚并保留 v${from}：${detail}`,
    );
  }
}

/** v4 新增列：part 维度的会话水位（宿主 2.4.0 part_rows 存储）。 */
const V4_COLUMNS = [
  ["session", "part_count", "INTEGER NOT NULL DEFAULT 0"],
  ["session", "part_max_updated", "INTEGER NOT NULL DEFAULT 0"],
];

/**
 * v3 → v4：原地补两列，不置 `rebuild_pending`、不重建。
 *
 * 旧索引里这两列默认 0，与源库聚合值不等，首轮增量同步会自然把
 * 带 part 的会话判为变化并重抽——漏掉的 11-26 数据靠这个补齐。
 * 失败时整体回滚并保留原 `schema_version`，错误向上抛（不静默）。
 */
function migrateToV4(db, from) {
  db.exec("BEGIN");
  try {
    for (const [table, column, type] of V4_COLUMNS) {
      if (!hasColumn(db, table, column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
    setMeta(db, "schema_version", "4");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `索引 v${from} → v4 迁移失败，已回滚并保留 v${from}：${detail}`,
    );
  }
}

/**
 * v5 新增列：`message.gap`——消息是否有正文却无任何片段（存量可查）。
 *
 * 迁移置 `rebuild_pending`：旧索引没有 gap 标记，一次重建把存量空洞补齐；
 * 重建沿用旧片段 id，检索结果与迁移前逐条一致。
 */
const V5_COLUMNS = [["message", "gap", "INTEGER NOT NULL DEFAULT 0"]];

function migrateToV5(db, from) {
  db.exec("BEGIN");
  try {
    for (const [table, column, type] of V5_COLUMNS) {
      if (!hasColumn(db, table, column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
    setMeta(db, "schema_version", "5");
    setMeta(db, "rebuild_pending", "1");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `索引 v${from} → v5 迁移失败，已回滚并保留 v${from}：${detail}`,
    );
  }
}

/**
 * v5 → v6：新增 1–2 字短词索引（隔字符 trigram，detail=none，contentless）。
 *
 * 旧库从现有 segment.text 回填一次（本机 38k 段约 11s），不重建片段表；
 * 之后由 segment 触发器随增删改同步。失败回滚保留 v5，下次写打开重试。
 */
function migrateToV6(db, from) {
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM segment_short_fts");
    db.exec(
      "INSERT INTO segment_short_fts(rowid, short_text) SELECT id, oc_short_text(text) FROM segment",
    );
    setMeta(db, "schema_version", "6");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `索引 v${from} → v6 迁移失败，已回滚并保留 v${from}：${detail}`,
    );
  }
}

/** v6 → v7：回填窄元数据表 segment_meta（短词候选不再触碰含正文的 segment 表）。 */
function migrateToV7(db, from) {
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM segment_meta");
    db.exec(
      "INSERT INTO segment_meta(id, message_id, session_id, kind, ts) SELECT id, message_id, session_id, kind, ts FROM segment",
    );
    setMeta(db, "schema_version", "7");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `索引 v${from} → v7 迁移失败，已回滚并保留 v${from}：${detail}`,
    );
  }
}

/**
 * 打开索引库。
 *
 * @param {string} [path]
 * @param {{ create?: boolean, readOnly?: boolean }} [options]
 */
export function openIndex(path = INDEX_PATH, options = {}) {
  const create = options.create !== false;
  const readOnly = options.readOnly === true;

  if (!create && !existsSync(path)) {
    throw new Error(`索引不存在: ${path}`);
  }
  if (create) {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodPrivate(dir, 0o700);
  }

  const db = new DatabaseSync(path, { readOnly });
  try {
    db.function("oc_short_text", { deterministic: true }, (value) => shortText(value));
    if (!readOnly) {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
    }
    db.exec("PRAGMA busy_timeout = 3000;");

    if (create) {
      db.exec(SCHEMA);
      const version = getMeta(db, "schema_version");
      if (version == null) setMeta(db, "schema_version", SCHEMA_VERSION);
      // v1/v2 → v3 → v4（part 水位）→ v5（message.gap）→ v6（1–2 字短词索引）→ v7（窄元数据）。
      else if (version === "1" || version === "2") {
        migrateToV3(db, version);
        migrateToV4(db, version);
        migrateToV5(db, version);
        migrateToV6(db, version);
        migrateToV7(db, version);
      } else if (version === "3") {
        migrateToV4(db, version);
        migrateToV5(db, version);
        migrateToV6(db, version);
        migrateToV7(db, version);
      } else if (version === "4") {
        migrateToV5(db, version);
        migrateToV6(db, version);
        migrateToV7(db, version);
      } else if (version === "5") {
        migrateToV6(db, version);
        migrateToV7(db, version);
      } else if (version === "6") {
        migrateToV7(db, version);
      } else if (version !== SCHEMA_VERSION) {
        throw new Error(
          `索引版本不匹配（${version} != ${SCHEMA_VERSION}），请删除 ${path} 后重建`,
        );
      }
      if (!readOnly) chmodPrivate(path, 0o600);
    } else {
      const version = getMeta(db, "schema_version");
      if (version == null) {
        throw new Error(`索引缺少 schema_version，文件可能已损坏: ${path}`);
      }
      // 只读检查允许旧版本：v1..v6 下次写打开会自动链式迁移到 v7。
      if (
        version !== "1" &&
        version !== "2" &&
        version !== "3" &&
        version !== "4" &&
        version !== "5" &&
        version !== "6" &&
        version !== SCHEMA_VERSION
      ) {
        throw new Error(
          `索引版本不匹配（${version} != ${SCHEMA_VERSION}），请删除 ${path} 后重建`,
        );
      }
    }
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // 关闭失败时保留原始错误。
    }
    throw error;
  }
}

export function getMeta(db, key) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? String(row.value) : null;
}

export function setMeta(db, key, value) {
  db.prepare(
    "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, String(value));
}

/** 持久化索引修订号：每次成功同步/重建递增，供跨进程缓存失效使用。 */
export function indexRevision(db) {
  return Number(getMeta(db, "index_revision")) || 0;
}

export function bumpIndexRevision(db, next) {
  const value = Number.isFinite(Number(next)) ? Math.trunc(Number(next)) : indexRevision(db) + 1;
  setMeta(db, "index_revision", String(value));
  return value;
}

/** 写入/更新会话元信息与变更水位（含 part 维度）。 */
export function upsertSession(db, session) {
  invalidateMetaCache(db);
  db.prepare(
    `INSERT INTO session(id, title, directory, parent_id, time_created, time_updated,
                         seq_max, msg_count, last_msg_updated, part_count, part_max_updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       directory = excluded.directory,
       parent_id = excluded.parent_id,
       time_created = excluded.time_created,
       time_updated = excluded.time_updated,
       seq_max = excluded.seq_max,
       msg_count = excluded.msg_count,
       last_msg_updated = excluded.last_msg_updated,
       part_count = excluded.part_count,
       part_max_updated = excluded.part_max_updated`,
  ).run(
    session.id,
    session.title || "",
    session.directory || "",
    session.parent_id ?? null,
    session.time_created || 0,
    session.time_updated || 0,
    Number(session.seq_max) || 0,
    Number(session.msg_count) || 0,
    Number(session.last_msg_updated) || 0,
    Number(session.part_count) || 0,
    Number(session.part_max_updated) || 0,
  );
}

/** 索引中的一个会话。 */
export function getIndexSession(db, sessionId) {
  const row = db.prepare(
    `SELECT id, title, directory, parent_id, time_created, time_updated
     FROM session WHERE id = ?`,
  ).get(String(sessionId));
  if (!row) return null;
  return {
    id: String(row.id),
    title: String(row.title || ""),
    directory: String(row.directory || ""),
    parent_id: row.parent_id == null ? null : String(row.parent_id),
    time_created: Number(row.time_created) || 0,
    time_updated: Number(row.time_updated) || 0,
  };
}

/** 读取一条会话摘要。 */
export function getSummary(db, sessionId) {
  const row = db.prepare(
    `SELECT session_id, source, project, doing, solved, model, source_hash, updated_at
     FROM summary WHERE session_id = ?`,
  ).get(String(sessionId));
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    source: String(row.source),
    project: String(row.project || ""),
    doing: String(row.doing || ""),
    solved: String(row.solved || ""),
    model: row.model == null ? null : String(row.model),
    sourceHash: row.source_hash == null ? null : String(row.source_hash),
    updatedAt: Number(row.updated_at) || 0,
  };
}

/** 写入/更新一条会话摘要。 */
export function saveSummary(db, summary) {
  db.prepare(
    `INSERT INTO summary(session_id, source, project, doing, solved, model, source_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       source = excluded.source,
       project = excluded.project,
       doing = excluded.doing,
       solved = excluded.solved,
       model = excluded.model,
       source_hash = excluded.source_hash,
       updated_at = excluded.updated_at`,
  ).run(
    String(summary.sessionId),
    String(summary.source),
    String(summary.project || ""),
    String(summary.doing || ""),
    String(summary.solved || ""),
    summary.model ?? null,
    summary.sourceHash ?? null,
    Number(summary.updatedAt) || Date.now(),
  );
}

/**
 * 索引里的会话表（含 L1 用的水位，含 part 维度），不读正文。
 *
 * @returns {Map<string, {id: string, title: string, directory: string, parent_id: string|null,
 *   time_created: number, time_updated: number, seq_max: number, msg_count: number,
 *   last_msg_updated: number, part_count: number, part_max_updated: number}>}
 */
export function getSessionWatermarks(db) {
  const rows = db.prepare(
    `SELECT id, title, directory, parent_id, time_created, time_updated,
            seq_max, msg_count, last_msg_updated, part_count, part_max_updated
     FROM session`,
  ).all();
  const map = new Map();
  for (const row of rows) {
    const id = String(row.id);
    map.set(id, {
      id,
      title: String(row.title || ""),
      directory: String(row.directory || ""),
      parent_id: row.parent_id == null ? null : String(row.parent_id),
      time_created: Number(row.time_created) || 0,
      time_updated: Number(row.time_updated) || 0,
      seq_max: Number(row.seq_max) || 0,
      msg_count: Number(row.msg_count) || 0,
      last_msg_updated: Number(row.last_msg_updated) || 0,
      part_count: Number(row.part_count) || 0,
      part_max_updated: Number(row.part_max_updated) || 0,
    });
  }
  return map;
}

/**
 * 一个会话在索引里的消息水位（不读正文），供 L2 逐条比对。
 *
 * @returns {Map<string, {type: string, seq: number, time_updated: number, data_length: number}>}
 */
export function getSessionMessageWatermarks(db, sessionId) {
  const rows = db.prepare(
    `SELECT message_id, type, seq, time_updated, data_length
     FROM message WHERE session_id = ?`,
  ).all(String(sessionId));
  const map = new Map();
  for (const row of rows) {
    map.set(String(row.message_id), {
      type: String(row.type),
      seq: Number(row.seq) || 0,
      time_updated: Number(row.time_updated) || 0,
      data_length: Number(row.data_length) || 0,
    });
  }
  return map;
}

/** 删除一条消息及其片段。 */
export function deleteIndexMessage(db, messageId) {
  invalidateMetaCache(db);
  db.prepare("DELETE FROM segment WHERE message_id = ?").run(messageId);
  db.prepare("DELETE FROM message WHERE message_id = ?").run(messageId);
}

/** 删除一个会话及其全部消息、片段。 */
export function deleteIndexSession(db, sessionId) {
  invalidateMetaCache(db);
  db.prepare("DELETE FROM segment WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM session WHERE id = ?").run(sessionId);
  db.prepare("DELETE FROM summary WHERE session_id = ?").run(sessionId);
}

/** 用新片段整体替换一条消息。`options.ids` 可指定片段 id（重建时沿用旧 id）。 */
export function replaceIndexMessage(db, message, segments, options = {}) {
  invalidateMetaCache(db);
  const gap = options.gap === true ? 1 : 0;
  deleteIndexMessage(db, message.id);
  db.prepare(
    `INSERT INTO message(message_id, session_id, type, time_created, time_updated, data_length, segment_count, seq, gap)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    message.id,
    message.sessionId,
    message.type,
    message.timeCreated || 0,
    message.timeUpdated || 0,
    message.dataLength || 0,
    segments.length,
    Number(message.seq) || 0,
    gap,
  );

  const ids = Array.isArray(options.ids) ? options.ids : [];
  const insertWithId = db.prepare(
    `INSERT INTO segment(id, message_id, session_id, ordinal, kind, ts, text)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insert = db.prepare(
    `INSERT INTO segment(message_id, session_id, ordinal, kind, ts, text)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  segments.forEach((segment, ordinal) => {
    const keep = Number(ids[ordinal]);
    if (Number.isInteger(keep) && keep > 0) {
      insertWithId.run(
        keep,
        message.id,
        message.sessionId,
        ordinal,
        segment.kind,
        message.timeCreated || 0,
        segment.text,
      );
      return;
    }
    insert.run(
      message.id,
      message.sessionId,
      ordinal,
      segment.kind,
      message.timeCreated || 0,
      segment.text,
    );
  });
}

/** 索引状态；缺失/损坏必须显式报错，不能伪装成空结果。 */
export function indexStatus(db, options = {}) {
  const dbPath = options.dbPath || INDEX_PATH;
  const sourceDb = options.sourceDb || "";
  const gapExpr = hasColumn(db, "message", "gap")
    ? "(SELECT count(*) FROM message WHERE gap = 1)"
    : "0";
  const counts = db.prepare(
    `SELECT
       (SELECT count(*) FROM session) AS sessions,
       (SELECT count(*) FROM message) AS messages,
       (SELECT count(*) FROM segment) AS segments,
       ${gapExpr} AS gapRows`,
  ).get();

  const indexedSessions = Number(counts?.sessions) || 0;
  const indexedMessages = Number(counts?.messages) || 0;
  const indexedSegments = Number(counts?.segments) || 0;
  const gapRows = Number(counts?.gapRows) || 0;
  const lastSyncAt = Number(getMeta(db, "last_sync_at")) || 0;
  const sourceMtime = Number(getMeta(db, "source_mtime")) || 0;
  const ready = indexedSegments > 0 && lastSyncAt > 0;

  return {
    ready,
    reason: ready ? "" : indexedSegments > 0 ? "未完成同步" : "索引为空",
    dbPath,
    sourceDb,
    indexedSessions,
    indexedMessages,
    indexedSegments,
    lastSyncAt,
    sourceMtime,
    gen: Number(getMeta(db, "gen")) || 0,
    lastSyncMs: Number(getMeta(db, "last_sync_ms")) || 0,
    lastSyncSkipped: getMeta(db, "last_sync_skipped") === "1",
    sourceSig: getMeta(db, "source_sig") || "",
    partRows: Number(options.partRows) || 0,
    gapRows,
    gaps: Number(getMeta(db, "last_gap_count")) || 0,
    gapSamples: readGapSamples(db),
    error: "",
  };
}

/** meta 里持久化的空洞样本（上次同步，最多 50 条）；坏了就返回空数组。 */
function readGapSamples(db) {
  const raw = getMeta(db, "last_gap_samples");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 空状态：索引文件不存在或无法打开时使用。 */
export function emptyStatus(reason, options = {}) {
  return {
    ready: false,
    reason,
    dbPath: options.dbPath || INDEX_PATH,
    sourceDb: options.sourceDb || "",
    indexedSessions: 0,
    indexedMessages: 0,
    indexedSegments: 0,
    lastSyncAt: 0,
    sourceMtime: 0,
    gen: 0,
    lastSyncMs: 0,
    lastSyncSkipped: false,
    sourceSig: "",
    partRows: 0,
    gapRows: 0,
    gaps: 0,
    gapSamples: [],
    error: options.error || "",
  };
}

/** 把用户查询拆成词。 */
export function splitTerms(query) {
  return [...new Set(String(query ?? "").trim().split(/\s+/).filter(Boolean))];
}

function escapeFtsTerm(term) {
  return `"${term.replace(/"/g, '""')}"`;
}

/** 1–2 字词转成隔字符后的单个 trigram token 查询。 */
function shortTermMatch(term) {
  const chars = Array.from(String(term).toLowerCase());
  const inner =
    chars.length === 1
      ? `${SHORT_SEP}${chars[0]}${SHORT_SEP}`
      : chars.join(SHORT_SEP);
  return `"${inner.replace(/"/g, '""')}"`;
}

/** 判断异常是否来自「查询被 FTS 拒绝」，只有这类才允许降级到 LIKE。 */
function isFtsQueryError(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /fts5|syntax error/i.test(message);
}

function ftsCandidates(db, terms, options) {
  const match = terms.map(escapeFtsTerm).join(" AND ");
  // 只取窄元数据与 bm25；正文延迟到最终当前页再补，避免冷盘为全部候选随机读大表。
  return db.prepare(
    `SELECT m.id            AS segment_id,
            m.message_id    AS message_id,
            m.session_id    AS session_id,
            m.kind          AS kind,
            m.ts            AS ts,
            0               AS text,
            COALESCE(ss.title, '')     AS title,
            COALESCE(ss.directory, '') AS directory,
            bm25(segment_fts) AS raw_score
     FROM segment_fts
     JOIN segment_meta m ON m.id = segment_fts.rowid
     LEFT JOIN session ss ON ss.id = m.session_id
     WHERE segment_fts MATCH ?
       AND (? = 1 OR m.kind <> 'reasoning')
       AND (? = 1 OR m.kind <> 'tool')
     ORDER BY raw_score
     LIMIT ?`,
  ).all(
    match,
    options.includeReasoning ? 1 : 0,
    options.includeTools ? 1 : 0,
    options.candidateLimit,
  );
}

const metaCacheStore = new WeakMap();

function invalidateMetaCache(db) {
  metaCacheStore.delete(db);
}

function getMetaCache(db) {
  const revision = indexRevision(db);
  const cached = metaCacheStore.get(db);
  if (cached && cached.revision === revision) return cached;
  const entries = new Map();
  for (const row of db
    .prepare("SELECT id, message_id, session_id, kind, ts FROM segment_meta")
    .all()) {
    entries.set(Number(row.id), row);
  }
  const sessions = new Map();
  for (const row of db.prepare("SELECT id, title, directory FROM session").all()) {
    sessions.set(String(row.id), row);
  }
  const cache = { entries, sessions, revision };
  metaCacheStore.set(db, cache);
  return cache;
}

/** 预热检索元数据缓存（worker 启动时调用，避免首次搜索再顺序读 segment_meta/session）。 */
export function warmSearchCache(db) {
  const cache = getMetaCache(db);
  return { segments: cache.entries.size, sessions: cache.sessions.size };
}

/** 其他连接（独立同步子进程）写入后，主 worker 丢弃内存元数据缓存，下次检索按需重载。 */
export function invalidateSearchCache(db) {
  invalidateMetaCache(db);
}

/**
 * 短词候选：1–2 字词走 segment_short_fts 精确 token，长词走 segment_fts 过滤；
 * 元数据用进程内缓存（首次顺序读几 MB 的 segment_meta），全程不碰含正文的 segment 页。
 * 保持原 LIKE 兜底口径：id 升序、类型过滤、candidateLimit 截断。
 */
/** 短词候选：1–2 字词走 segment_short_fts 精确 token，长词走 segment_fts 过滤；
 * 过滤与 LIMIT 都下推到 SQL，避免高频短词先把全部 rowid 读进内存再截断。 */
function shortFtsCandidates(db, shortTerms, longTerms, options) {
  const shortMatch = shortTerms.map(shortTermMatch).join(" AND ");
  const longMatch = longTerms.length ? longTerms.map(escapeFtsTerm).join(" AND ") : "";
  const longJoin = longMatch
    ? "JOIN segment_fts ON segment_fts.rowid = segment_short_fts.rowid"
    : "";
  const where = ["segment_short_fts MATCH ?"];
  const args = [shortMatch];
  if (longMatch) {
    where.push("segment_fts MATCH ?");
    args.push(longMatch);
  }
  where.push("(? = 1 OR m.kind <> 'reasoning')");
  args.push(options.includeReasoning ? 1 : 0);
  where.push("(? = 1 OR m.kind <> 'tool')");
  args.push(options.includeTools === false ? 0 : 1);
  args.push(options.candidateLimit);
  return db
    .prepare(
      `SELECT m.id            AS segment_id,
              m.message_id    AS message_id,
              m.session_id    AS session_id,
              m.kind          AS kind,
              m.ts            AS ts,
              COALESCE(ss.title, '')     AS title,
              COALESCE(ss.directory, '') AS directory,
              0               AS raw_score
       FROM segment_short_fts
       ${longJoin}
       JOIN segment_meta m ON m.id = segment_short_fts.rowid
       LEFT JOIN session ss ON ss.id = m.session_id
       WHERE ${where.join("\n         AND ")}
       ORDER BY segment_short_fts.rowid
       LIMIT ?`,
    )
    .all(...args)
    .map((row) => ({
      segment_id: Number(row.segment_id),
      message_id: String(row.message_id),
      session_id: String(row.session_id),
      kind: String(row.kind),
      ts: Number(row.ts) || 0,
      title: String(row.title || ""),
      directory: String(row.directory || ""),
      raw_score: 0,
    }));
}

/** 仅给需要展示 snippet 的行补正文（调用方按 snippetLimit 截取，避免冷盘随机读全部结果）。 */
function hydrateRows(db, rows) {
  const missing = rows.filter((row) => typeof row.text !== "string");
  if (!missing.length) return;
  const ids = [
    ...new Set(missing.map((row) => Number(row.segment_id)).filter(Number.isFinite)),
  ];
  const hydrated = new Map();
  const chunkSize = 400;
  for (let index = 0; index < ids.length; index += chunkSize) {
    const chunk = ids.slice(index, index + chunkSize);
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => "?").join(", ");
    const found = db
      .prepare(`SELECT id, text FROM segment WHERE id IN (${placeholders})`)
      .all(...chunk);
    for (const row of found) hydrated.set(Number(row.id), String(row.text ?? ""));
  }
  for (const row of missing) {
    row.text = hydrated.get(Number(row.segment_id));
  }
}

function likeCandidates(db, terms, options) {
  const where = terms
    .map(() => "instr(lower(s.text), lower(?)) > 0")
    .join(" AND ");
  // 不按 ts 倒序截断：那样 1–2 字查询只剩最近 ~1000 条候选，
  // 老会话被系统性挤出（实测「会话」1668 命中丢 88%）。
  // 改为 id 升序（≈创建序，老片段优先），候选内再按命中数排序。
  return db.prepare(
    `SELECT s.id            AS segment_id,
            s.message_id    AS message_id,
            s.session_id    AS session_id,
            s.kind          AS kind,
            s.ts            AS ts,
            s.text          AS text,
            COALESCE(ss.title, '')     AS title,
            COALESCE(ss.directory, '') AS directory,
            0                          AS raw_score
     FROM segment s
     LEFT JOIN session ss ON ss.id = s.session_id
     WHERE ${where}
       AND (? = 1 OR s.kind <> 'reasoning')
       AND (? = 1 OR s.kind <> 'tool')
     ORDER BY s.id
     LIMIT ?`,
  ).all(
    ...terms,
    options.includeReasoning ? 1 : 0,
    options.includeTools ? 1 : 0,
    options.candidateLimit,
  );
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (true) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** 把正文压成单行并围绕最早命中截断到 maxChars（含省略号，总长不超过上限）。 */
function makeSmartExcerpt(text, terms, maxChars) {
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return { snippet: "", matchStart: 0, matchEnd: 0 };
  const lower = collapsed.toLowerCase();
  let hitAt = -1;
  let hitTerm = "";
  for (const term of terms) {
    const pos = lower.indexOf(term.toLowerCase());
    if (pos >= 0 && (hitAt < 0 || pos < hitAt)) {
      hitAt = pos;
      hitTerm = term;
    }
  }
  if (hitAt < 0) hitAt = 0;

  if (collapsed.length <= maxChars) {
    const start = hitAt;
    return {
      snippet: collapsed,
      matchStart: start,
      matchEnd: Math.min(collapsed.length, start + hitTerm.length),
    };
  }

  let start = Math.max(0, hitAt - Math.floor(maxChars * 0.3));
  let end = Math.min(collapsed.length, start + maxChars);
  let snippet = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const prefix = start > 0 ? "…" : "";
    const suffix = end < collapsed.length ? "…" : "";
    const budget = Math.max(1, maxChars - prefix.length - suffix.length);
    if (end - start > budget) end = start + budget;
    snippet = prefix + collapsed.slice(start, end) + suffix;
    if (snippet.length <= maxChars) break;
  }
  if (snippet.length > maxChars) snippet = snippet.slice(0, maxChars);

  let relative = snippet.toLowerCase().indexOf(hitTerm.toLowerCase());
  if (relative < 0) relative = hitAt >= start ? hitAt - start + (start > 0 ? 1 : 0) : 0;
  return {
    snippet,
    matchStart: Math.max(0, Math.min(relative, snippet.length)),
    matchEnd: Math.max(0, Math.min(relative + hitTerm.length, snippet.length)),
  };
}

const SMART_FALLBACK_RESERVE = 4;
const SMART_FALLBACK_MAX_UNITS = 32;
let zhWordSegmenter;

function cjkWords(text) {
  if (typeof Intl?.Segmenter !== "function") return [];
  zhWordSegmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  const words = [];
  for (const part of zhWordSegmenter.segment(String(text ?? ""))) {
    if (!part.isWordLike) continue;
    const word = part.segment.trim();
    if (word) words.push(word);
  }
  return words;
}

/**
 * 零命中检索词的兜底拆分：先按空白/标点拆片，再对 ≥3 字中文片段做本地分词。
 * 只在原词一条都搜不到时触发，避免把原本可命中的词拆成高频噪声（GitHub fts5-cjk 思路）。
 */
function deriveZeroHitTerms(zeroTerms, existingTerms) {
  const seen = new Set(existingTerms.map((term) => term.toLowerCase()));
  const derived = [];
  const add = (text, weight) => {
    const value = String(text ?? "").trim();
    if (!value) return;
    const chars = Array.from(value);
    if (chars.length < 2 && !/^[0-9]$/.test(value)) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    derived.push({ text: value, weight });
  };
  for (const term of zeroTerms) {
    const parts = String(term)
      .split(/[\s,，、;；|/]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const multi = parts.length > 1;
    if (multi) {
      for (const part of parts) add(part, 0.7);
    }
    const sources = multi ? parts : [term];
    for (const source of sources) {
      if (Array.from(source).length < 3 || !/[\u3400-\u9fff]/.test(source)) continue;
      const words = [
        ...new Set(
          cjkWords(source).filter(
            (word) => Array.from(word).length >= 2 && word.length < source.length,
          ),
        ),
      ];
      // 只分出单个词时不拆，避免把整词重复成低权重噪声。
      if (words.length <= 1) continue;
      for (const word of words) add(word, 0.35);
    }
  }
  return derived.slice(0, 64);
}

function querySmartTermIds(db, term, perTermLimit, options = {}) {
  const chars = Array.from(term);
  const includeReasoning = options.includeReasoning === true;
  const includeTools = options.includeTools !== false;
  const unordered = options.unordered === true;
  const since =
    Number.isFinite(Number(options.since)) && Number(options.since) > 0
      ? Number(options.since)
      : 0;
  const until =
    Number.isFinite(Number(options.until)) && Number(options.until) > 0
      ? Number(options.until)
      : 0;
  // 类型/时间过滤必须下推到 SQL 的 LIMIT 之前，否则常见短词或按时间段查询会静默漏召回。
  const filterSql =
    " AND (? = 1 OR m.kind <> 'reasoning') AND (? = 1 OR m.kind <> 'tool')" +
    " AND (? = 0 OR m.ts >= ?) AND (? = 0 OR m.ts <= ?)";
  const filterArgs = [
    includeReasoning ? 1 : 0,
    includeTools ? 1 : 0,
    since,
    since,
    until,
    until,
  ];
  try {
    if (chars.length <= 2) {
      return db
        .prepare(
          `SELECT segment_short_fts.rowid AS id
           FROM segment_short_fts
           JOIN segment_meta m ON m.id = segment_short_fts.rowid
           WHERE segment_short_fts MATCH ?${filterSql}
           ${unordered ? "" : "ORDER BY m.ts DESC, segment_short_fts.rowid"}
           LIMIT ?`,
        )
        .all(shortTermMatch(term), ...filterArgs, perTermLimit)
        .map((row) => Number(row.id));
    }
    return db
      .prepare(
        `SELECT segment_fts.rowid AS id
         FROM segment_fts
         JOIN segment_meta m ON m.id = segment_fts.rowid
         WHERE segment_fts MATCH ?${filterSql}
         ${unordered ? "" : "ORDER BY rank"}
         LIMIT ?`,
      )
      .all(escapeFtsTerm(term), ...filterArgs, perTermLimit)
      .map((row) => Number(row.id));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (!isFtsQueryError(error) && !/no such table/i.test(message)) throw error;
    // 只读旧索引尚缺短词表/查询语法被拒：退回受限 LIKE，仍只按窄表取 id。
    return db
      .prepare(
        `SELECT s.id AS id FROM segment s
         JOIN segment_meta m ON m.id = s.id
         WHERE instr(lower(s.text), lower(?)) > 0${filterSql}
         ${unordered ? "" : "ORDER BY m.ts DESC, s.id"}
         LIMIT ?`,
      )
      .all(term, ...filterArgs, perTermLimit)
      .map((row) => Number(row.id));
  }
}

/** 按输入词序去重并保留原文大小写，用于命中词解释与高亮。 */
function uniqueTermList(terms, limit = 48) {
  const seen = new Set();
  const out = [];
  for (const term of Array.isArray(terms) ? terms : []) {
    const value = String(term ?? "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

/** 只保留确实出现在正文里的检索词，避免把索引命中但正文已截断的词当成候选命中。 */
function matchTermsInText(text, terms) {
  const haystack = String(text ?? "").toLowerCase();
  if (!haystack) return [];
  const seen = new Set();
  const matched = [];
  for (const term of Array.isArray(terms) ? terms : []) {
    const value = String(term ?? "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (haystack.includes(key)) matched.push(value);
  }
  return matched;
}

function normalizeSmartLanes(primaryTerms, rawLanes) {
  const lanes = [];
  const seenLaneKeys = new Set();
  const pushLane = (terms, weight) => {
    const clean = [];
    const seen = new Set();
    for (const term of Array.isArray(terms) ? terms : []) {
      const value = String(term ?? "").trim();
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(value);
      if (clean.length >= 12) break;
    }
    if (!clean.length) return;
    const key = clean.map((term) => term.toLowerCase()).join("\u0001");
    if (seenLaneKeys.has(key)) return;
    seenLaneKeys.add(key);
    const safeWeight = Math.max(0.15, Math.min(Number(weight) || 1, 1.5));
    lanes.push({ terms: clean, weight: safeWeight });
  };
  if (Array.isArray(rawLanes)) {
    for (const raw of rawLanes.slice(0, 6)) {
      if (Array.isArray(raw)) {
        pushLane(raw, 1);
      } else if (raw && typeof raw === "object") {
        pushLane(raw.terms, Number(raw.weight) || 0.8);
      }
    }
  }
  if (!lanes.length && primaryTerms.length) {
    pushLane(primaryTerms, 1);
  }
  return lanes.slice(0, 6);
}

function bumpSmartStat(stats, key, amount = 1) {
  if (!stats || typeof stats !== "object") return;
  stats[key] = (Number(stats[key]) || 0) + amount;
}

/** 只为最终选中的候选读取正文；excerptTerms 保留各组原有的截取口径。 */
function hydrateSmartCandidates(db, selected, maxChars, stats) {
  const texts = new Map();
  const ids = selected.map((row) => row.segmentId);
  const chunkSize = 200;
  for (let index = 0; index < ids.length; index += chunkSize) {
    const chunk = ids.slice(index, index + chunkSize);
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => "?").join(", ");
    for (const found of db
      .prepare(`SELECT id, text FROM segment WHERE id IN (${placeholders})`)
      .all(...chunk)) {
      texts.set(Number(found.id), String(found.text ?? ""));
    }
  }
  bumpSmartStat(stats, "hydratedCandidates", ids.length);
  const candidates = selected.map((row) => {
    const text = texts.get(row.segmentId) ?? "";
    const excerptTerms = row.excerptTerms ?? [];
    const { snippet, matchStart, matchEnd } = makeSmartExcerpt(
      text,
      excerptTerms,
      maxChars,
    );
    const matchedTerms = matchTermsInText(text, excerptTerms).slice(0, 24);
    return {
      segmentId: row.segmentId,
      sessionId: row.sessionId,
      messageId: row.messageId,
      kind: row.kind,
      ts: row.ts,
      title: row.title,
      directory: row.directory,
      snippet,
      matchStart,
      matchEnd,
      score: row.score,
      matchedTerms,
    };
  });
  bumpSmartStat(
    stats,
    "snippetChars",
    candidates.reduce((sum, item) => sum + item.snippet.length, 0),
  );
  return candidates;
}

/**
 * 大模型模糊搜索的本地候选粗召回（确定性，无 LLM）。
 *
 * 与 `searchSegments` 的精确 AND 不同：这里按 lane 做多词 OR 检索（≥3 字走
 * FTS5 trigram，1–2 字走短词 FTS），用 lane 权重 × 词 IDF × 词内 RRF 融合。
 * 先按 `maxPerSession` 保多样性；候选不足时放宽到 `overflowMaxPerSession`；
 * 0 命中检索词可拆分补召回。只为最终选中候选读正文并截取命中片段。
 */
export function smartCandidates(db, terms, options = {}) {
  const cleanTerms = [
    ...new Set(
      (Array.isArray(terms) ? terms : [])
        .map((term) => String(term ?? "").trim())
        .filter(Boolean),
    ),
  ].slice(0, 16);
  const limit = Math.max(1, Math.min(Number(options.limit) || 24, 96));
  const maxPerSession = Math.max(1, Math.min(Number(options.maxPerSession) || 2, 10));
  const overflowOption = Number(options.overflowMaxPerSession);
  const overflowMaxPerSession =
    Number.isFinite(overflowOption) && overflowOption > 0
      ? Math.max(maxPerSession, Math.min(Math.trunc(overflowOption), 10))
      : maxPerSession;
  const reserveOption = Number(options.fallbackReserve);
  const fallbackReserve = Number.isFinite(reserveOption)
    ? Math.max(0, Math.min(Math.trunc(reserveOption), Math.floor(limit / 2)))
    : SMART_FALLBACK_RESERVE;
  const maxChars = Math.max(40, Math.min(Number(options.maxChars) || 280, 1200));
  const perTermLimit = Math.max(50, Math.min(Number(options.perTermLimit) || 500, 2000));
  const since =
    Number.isFinite(Number(options.since)) && Number(options.since) > 0
      ? Number(options.since)
      : 0;
  const until =
    Number.isFinite(Number(options.until)) && Number(options.until) > 0
      ? Number(options.until)
      : 0;
  const includeReasoning = options.includeReasoning === true;
  const includeTools = options.includeTools !== false;

  if (!cleanTerms.length) {
    return { terms: [], matched: 0, hitTerms: [], candidates: [] };
  }
  const lanes = normalizeSmartLanes(cleanTerms, options.lanes);

  const cache = getMetaCache(db);
  const entries = cache.entries;
  const sessions = cache.sessions;
  const totalDocs = Math.max(1, entries.size);
  const filterOptions = { includeReasoning, includeTools, since, until };
  const stats = options.stats && typeof options.stats === "object" ? options.stats : null;
  const termCache = options.termCache instanceof Map ? options.termCache : new Map();
  const queryTerm = (term) => {
    const key = `${perTermLimit}\u0001${term.toLowerCase()}`;
    const cached = termCache.get(key);
    if (cached) return cached;
    const ids = querySmartTermIds(db, term, perTermLimit, filterOptions);
    bumpSmartStat(stats, "termQueries");
    // 词 IDF：稀有词贡献更大，避免常见词/长摘要多命中挤掉精确段落。
    const idf = 1 + Math.log((totalDocs + 1) / (ids.length + 1));
    const stat = { term, ids, idf };
    termCache.set(key, stat);
    return stat;
  };
  const zeroTerms = [];
  const zeroSeen = new Set();
  const agg = new Map();
  for (const lane of lanes) {
    for (const term of lane.terms) {
      const stat = queryTerm(term);
      if (!stat.ids.length) {
        const key = term.toLowerCase();
        if (!zeroSeen.has(key)) {
          zeroSeen.add(key);
          zeroTerms.push(term);
        }
        continue;
      }
      const termWeight = lane.weight * stat.idf;
      stat.ids.forEach((id, index) => {
        const current = agg.get(id) ?? { matched: 0, score: 0 };
        current.matched += termWeight;
        current.score += termWeight / (60 + index + 1);
        agg.set(id, current);
      });
    }
  }
  const allTerms = [
    ...new Set(lanes.flatMap((lane) => lane.terms).map((term) => term)),
  ];
  const buildRows = (source) => {
    const result = [];
    for (const [id, stat] of source) {
      const meta = entries.get(id);
      if (!meta) continue;
      const kind = String(meta.kind);
      if (!includeReasoning && kind === "reasoning") continue;
      if (!includeTools && kind === "tool") continue;
      const ts = Number(meta.ts) || 0;
      if (since && ts < since) continue;
      if (until && ts > until) continue;
      const sessionId = String(meta.session_id);
      const sessionInfo = sessions.get(sessionId);
      result.push({
        segment_id: id,
        message_id: String(meta.message_id),
        session_id: sessionId,
        kind,
        ts,
        title: String(sessionInfo?.title || ""),
        directory: String(sessionInfo?.directory || ""),
        matched: stat.matched,
        rrf: stat.score,
      });
    }
    return result;
  };
  const sortRows = (rows) =>
    rows.sort(
      (a, b) =>
        b.matched - a.matched ||
        b.rrf - a.rrf ||
        b.ts - a.ts ||
        a.segment_id - b.segment_id,
    );

  const rows = sortRows(buildRows(agg));
  const matched = rows.length;

  const chosenIds = new Set();
  const perSession = new Map();
  const selected = [];
  const fallbackIds = new Set();
  const takeRow = (row, cap) => {
    if (chosenIds.has(row.segment_id)) return false;
    const count = perSession.get(row.session_id) ?? 0;
    if (count >= cap) return false;
    perSession.set(row.session_id, count + 1);
    chosenIds.add(row.segment_id);
    selected.push(row);
    return true;
  };

  const primaryQuota =
    fallbackReserve > 0 && zeroTerms.length > 0
      ? Math.max(1, limit - fallbackReserve)
      : limit;
  for (const row of rows) {
    takeRow(row, maxPerSession);
    if (selected.length >= primaryQuota) break;
  }
  if (selected.length < primaryQuota && overflowMaxPerSession > maxPerSession) {
    for (const row of rows) {
      takeRow(row, overflowMaxPerSession);
      if (selected.length >= primaryQuota) break;
    }
  }

  const usedDerived = [];
  if (zeroTerms.length > 0 && selected.length < limit) {
    const derived = deriveZeroHitTerms(zeroTerms, allTerms);
    const fallbackAgg = new Map();
    let usedUnits = 0;
    for (const unit of derived) {
      if (usedUnits >= SMART_FALLBACK_MAX_UNITS) break;
      const ids = querySmartTermIds(db, unit.text, perTermLimit, filterOptions);
      bumpSmartStat(stats, "termQueries");
      if (!ids.length) continue;
      usedUnits += 1;
      usedDerived.push(unit.text);
      ids.forEach((id, index) => {
        const current = fallbackAgg.get(id) ?? { matched: 0, score: 0 };
        current.matched += unit.weight;
        current.score += unit.weight / (60 + index + 1);
        fallbackAgg.set(id, current);
      });
    }
    const fallbackRows = sortRows(buildRows(fallbackAgg));
    for (const row of fallbackRows) {
      if (takeRow(row, overflowMaxPerSession)) fallbackIds.add(row.segment_id);
      if (selected.length >= limit) break;
    }
  }
  if (selected.length < limit) {
    for (const row of rows) {
      takeRow(row, overflowMaxPerSession);
      if (selected.length >= limit) break;
    }
  }

  const rawCandidates = selected.map((row) => ({
    segmentId: row.segment_id,
    sessionId: row.session_id,
    messageId: row.message_id,
    kind: row.kind,
    ts: row.ts,
    title: row.title,
    directory: row.directory,
    score: row.matched + row.rrf,
    // 零命中拆分出的派生词只对兜底候选参与定位/高亮，避免主命中被旁词带偏。
    excerptTerms: fallbackIds.has(row.segment_id)
      ? uniqueTermList([...allTerms, ...usedDerived], 96)
      : allTerms,
  }));
  if (options.hydrate === false) {
    return { terms: cleanTerms, matched, hitTerms: [], candidates: rawCandidates };
  }
  const candidates = hydrateSmartCandidates(db, rawCandidates, maxChars, stats);
  const hitTerms = uniqueTermList(
    candidates.flatMap((candidate) => candidate.matchedTerms ?? []),
    48,
  );
  return { terms: cleanTerms, matched, hitTerms, candidates };
}

const SMART_GROUP_DEFAULT_LIMIT = 96;
const SMART_GROUP_DEFAULT_CAP = 24;
const SMART_GROUP_DEFAULT_SESSION_CAP = 4;
const SMART_GROUP_DEFAULT_COMMON_RATIO = 0.02;

/**
 * 大模型猜词后的本地分组召回 + 索引校验 + 加权 RRF 融合（确定性，无 LLM）。
 *
 * groups 含原始查询 base 组与 must/synonym/alt/hypothetical 扩展组：
 * - 扩展词先做索引校验：去重、丢弃 df=0、丢弃超过总量 commonRatio 的泛词；
 * - 每组只取前 groupCap 条（base 保留原每会话限额），按 weight×RRF(k=60) 融合；
 * - 最终按会话多样性 sessionCap 取 limit 条。若扩展组全部被过滤，则退回普通 base 召回。
 */
export function smartGroupedCandidates(db, groups, options = {}) {
  const limit = Math.max(
    1,
    Math.min(Number(options.limit) || SMART_GROUP_DEFAULT_LIMIT, 128),
  );
  const groupCap = Math.max(
    1,
    Math.min(Number(options.groupCap) || SMART_GROUP_DEFAULT_CAP, 64),
  );
  const sessionCap = Math.max(
    1,
    Math.min(Number(options.sessionCap) || SMART_GROUP_DEFAULT_SESSION_CAP, 10),
  );
  const rawRatio = Number(options.commonRatio);
  const commonRatio = Number.isFinite(rawRatio) && rawRatio >= 0
    ? Math.min(rawRatio, 1)
    : SMART_GROUP_DEFAULT_COMMON_RATIO;
  const maxChars = Math.max(40, Math.min(Number(options.maxChars) || 280, 1200));
  const since =
    Number.isFinite(Number(options.since)) && Number(options.since) > 0
      ? Number(options.since)
      : 0;
  const until =
    Number.isFinite(Number(options.until)) && Number(options.until) > 0
      ? Number(options.until)
      : 0;
  const includeReasoning = options.includeReasoning === true;
  const includeTools = options.includeTools !== false;
  const baseMaxPerSession = Math.max(
    1,
    Math.min(Number(options.maxPerSession) || 2, 10),
  );
  const baseOverflowMaxPerSession = Math.max(
    baseMaxPerSession,
    Math.min(Number(options.overflowMaxPerSession) || 4, 10),
  );
  const filterOptions = { includeReasoning, includeTools, since, until };

  const normalized = [];
  let baseSet = new Set();
  for (const raw of Array.isArray(groups) ? groups.slice(0, 8) : []) {
    if (!raw || typeof raw !== "object") continue;
    const name = String(raw.name ?? "group").trim().slice(0, 32) || "group";
    const base = raw.base === true || name === "base";
    const terms = [];
    const seen = new Set();
    for (const value of Array.isArray(raw.terms) ? raw.terms.slice(0, 16) : []) {
      const term = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
      if (!term) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      terms.push(term);
    }
    if (!terms.length) continue;
    const weightValue = Number(raw.weight);
    const weight = Number.isFinite(weightValue) && weightValue > 0
      ? Math.min(weightValue, 4)
      : 1;
    let lanes;
    if (base && Array.isArray(raw.lanes)) {
      lanes = raw.lanes
        .slice(0, 6)
        .map((lane) => {
          if (Array.isArray(lane)) return { terms: lane, weight: 1 };
          if (!lane || typeof lane !== "object") return null;
          const laneTerms = Array.isArray(lane.terms) ? lane.terms : [];
          const laneWeight = Number(lane.weight);
          return {
            terms: laneTerms,
            weight: Number.isFinite(laneWeight) ? laneWeight : 0.8,
          };
        })
        .filter((lane) => lane && Array.isArray(lane.terms) && lane.terms.length);
    }
    normalized.push({ name, terms, weight, base, lanes });
    if (base && !baseSet.size) {
      baseSet = new Set(terms.map((term) => term.toLowerCase()));
    }
  }
  if (!normalized.length) {
    return { terms: [], matched: 0, hitTerms: [], hitGroups: [], candidates: [] };
  }

  const cache = getMetaCache(db);
  const totalDocs = Math.max(1, cache.entries.size);
  const maxCommon = Math.max(20, Math.floor(totalDocs * commonRatio));
  const stats = options.stats && typeof options.stats === "object" ? options.stats : null;
  const dfCache = new Map();
  const termCache = new Map();
  const effective = [];
  for (const group of normalized) {
    if (group.base) {
      effective.push({ ...group, keptTerms: group.terms });
      continue;
    }
    const kept = [];
    const seen = new Set();
    for (const term of group.terms) {
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (baseSet.has(key)) continue;
      let hits = dfCache.get(key);
      if (hits === undefined) {
        // 只需判断是否超过阈值：无序取 maxCommon+1 即可，避免全量排序与固定 2000 行读取。
        hits = querySmartTermIds(db, term, maxCommon + 1, {
          ...filterOptions,
          unordered: true,
        }).length;
        dfCache.set(key, hits);
        bumpSmartStat(stats, "dfQueries");
      }
      if (hits <= 0 || hits > maxCommon) continue;
      kept.push(term);
    }
    if (kept.length) effective.push({ ...group, keptTerms: kept });
  }
  if (!effective.length) {
    return { terms: [], matched: 0, hitTerms: [], hitGroups: [], candidates: [] };
  }

  if (effective.length === 1) {
    const only = effective[0];
    const result = smartCandidates(db, only.keptTerms, {
      lanes: only.base ? only.lanes : [{ terms: only.keptTerms, weight: 1 }],
      limit,
      maxPerSession: only.base ? baseMaxPerSession : sessionCap,
      overflowMaxPerSession: only.base ? baseOverflowMaxPerSession : sessionCap,
      fallbackReserve: only.base ? undefined : 0,
      maxChars,
      since,
      until,
      includeReasoning,
      includeTools,
      stats,
      termCache,
    });
    const hitTerms = uniqueTermList(result.hitTerms, 48);
    const hitGroups = hitTerms.length ? [{ name: only.name, terms: hitTerms }] : [];
    return { ...result, hitTerms, hitGroups };
  }

  const groupResults = [];
  for (const group of effective) {
    const result = smartCandidates(db, group.keptTerms, {
      lanes: group.base ? group.lanes : [{ terms: group.keptTerms, weight: 1 }],
      limit: groupCap,
      maxPerSession: group.base ? baseMaxPerSession : sessionCap,
      overflowMaxPerSession: group.base ? baseOverflowMaxPerSession : sessionCap,
      fallbackReserve: 0,
      maxChars,
      since,
      until,
      includeReasoning,
      includeTools,
      perTermLimit: 800,
      stats,
      termCache,
      hydrate: false,
    });
    groupResults.push({ group, result });
  }

  const fused = new Map();
  const groupCandidateTerms = new Map();
  for (const { group, result } of groupResults) {
    const rows = Array.isArray(result?.candidates) ? result.candidates.slice(0, groupCap) : [];
    const termsBySegment = new Map();
    for (let index = 0; index < rows.length; index += 1) {
      const candidate = rows[index];
      const contribution = group.weight / (60 + index + 1);
      const candidateTerms = uniqueTermList(candidate.excerptTerms, 96);
      if (candidateTerms.length) termsBySegment.set(candidate.segmentId, candidateTerms);
      const existing = fused.get(candidate.segmentId);
      if (existing) {
        existing.score += contribution;
        existing.candidate.excerptTerms = uniqueTermList(
          [...(existing.candidate.excerptTerms ?? []), ...candidateTerms],
          96,
        );
      } else {
        fused.set(candidate.segmentId, {
          candidate: { ...candidate, excerptTerms: candidateTerms },
          score: contribution,
        });
      }
    }
    if (termsBySegment.size) groupCandidateTerms.set(group.name, termsBySegment);
  }
  const sorted = [...fused.values()].sort(
    (a, b) =>
      b.score - a.score || a.candidate.segmentId - b.candidate.segmentId,
  );
  const selected = [];
  const perSession = new Map();
  for (const entry of sorted) {
    const sessionId = entry.candidate.sessionId;
    const count = perSession.get(sessionId) ?? 0;
    if (count >= sessionCap) continue;
    perSession.set(sessionId, count + 1);
    selected.push({ ...entry.candidate, score: Number(entry.score.toFixed(6)) });
    if (selected.length >= limit) break;
  }
  const candidates = hydrateSmartCandidates(db, selected, maxChars, stats);
  const hitTerms = uniqueTermList(
    candidates.flatMap((candidate) => candidate.matchedTerms ?? []),
    48,
  );
  const hitGroups = [];
  for (const group of effective) {
    const termsBySegment = groupCandidateTerms.get(group.name);
    if (!termsBySegment) continue;
    const groupHitTerms = [];
    for (const candidate of candidates) {
      const candidateTerms = termsBySegment.get(candidate.segmentId);
      if (!candidateTerms) continue;
      const matched = new Set(
        (candidate.matchedTerms ?? []).map((term) => term.toLowerCase()),
      );
      for (const term of candidateTerms) {
        if (matched.has(term.toLowerCase())) groupHitTerms.push(term);
      }
    }
    const terms = uniqueTermList(groupHitTerms, 48);
    if (terms.length) hitGroups.push({ name: group.name, terms });
  }
  const matched = Math.max(
    fused.size,
    ...groupResults.map(({ result }) => Number(result?.matched) || 0),
  );
  const terms = [
    ...new Set(effective.flatMap((group) => group.keptTerms)),
  ].slice(0, 48);
  return { terms, matched, hitTerms, hitGroups, candidates };
}

const SMART_EXPAND_MAX_CANDIDATES = 24;
const SMART_EXPAND_MAX_SIBLINGS = 3;
const SMART_EXPAND_NEIGHBOR_TEXT_CHARS = 4000;
const SMART_EXPAND_CONTEXT_RATIO = 0.4;
const SMART_EXPAND_SEPARATOR = " ｜ ";

const NEIGHBOR_KIND_LABELS = {
  user: "用户",
  assistant: "助手",
  reasoning: "思考",
  tool: "工具",
  system: "系统",
  synthetic: "合成",
  compaction: "摘要",
};

function neighborRoleLabel(kind) {
  return NEIGHBOR_KIND_LABELS[String(kind ?? "")] || String(kind ?? "消息");
}

function neighborTimeLabel(ts) {
  const value = Number(ts) || 0;
  if (!value) return "";
  const date = new Date(value);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 精读阶段：围绕命中密度最高的窗口截取较长正文（默认 ≤900 字），支持多个命中词。 */
function makeExpandedExcerpt(text, terms, maxChars) {
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return { snippet: "", matchStart: 0, matchEnd: 0 };
  const needles = [
    ...new Set(
      (Array.isArray(terms) ? terms : [])
        .map((term) => String(term ?? "").trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const lower = collapsed.toLowerCase();
  const hits = [];
  for (const needle of needles) {
    let from = 0;
    let count = 0;
    while (count < 30) {
      const pos = lower.indexOf(needle, from);
      if (pos < 0) break;
      hits.push({ pos, key: needle });
      count += 1;
      from = pos + Math.max(1, needle.length);
    }
  }
  let bestStart = 0;
  if (collapsed.length > maxChars && hits.length) {
    const window = Math.max(40, maxChars - 2);
    let bestScore = -1;
    const starts = new Set();
    for (const hit of hits.slice(0, 300)) {
      const start = Math.max(
        0,
        Math.min(collapsed.length - window, hit.pos - Math.floor(window * 0.3)),
      );
      if (starts.has(start)) continue;
      starts.add(start);
      const distinct = new Set();
      let inside = 0;
      for (const candidate of hits) {
        if (candidate.pos >= start && candidate.pos < start + window) {
          distinct.add(candidate.key);
          inside += 1;
        }
      }
      const score = distinct.size * 100 + inside;
      if (score > bestScore || (score === bestScore && start < bestStart)) {
        bestScore = score;
        bestStart = start;
      }
    }
  } else if (collapsed.length > maxChars) {
    bestStart = 0;
  }
  let start = Math.max(0, Math.min(bestStart, Math.max(0, collapsed.length - 1)));
  let end;
  if (collapsed.length <= maxChars) {
    start = 0;
    end = collapsed.length;
  } else {
    const prefixLen = start > 0 ? 1 : 0;
    const bodyBudget = Math.max(20, maxChars - prefixLen - 1);
    end = Math.min(collapsed.length, start + bodyBudget);
    if (end >= collapsed.length) end = collapsed.length;
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  let snippet = `${prefix}${collapsed.slice(start, end)}${suffix}`;
  if (snippet.length > maxChars) {
    snippet = snippet.slice(0, maxChars);
  }
  const snippetLower = snippet.toLowerCase();
  let relative = -1;
  let hitTerm = "";
  for (const term of needles) {
    const at = snippetLower.indexOf(term);
    if (at >= 0 && (relative < 0 || at < relative)) {
      relative = at;
      hitTerm = term;
    }
  }
  if (relative < 0) relative = 0;
  return {
    snippet,
    matchStart: Math.max(0, Math.min(relative, snippet.length)),
    matchEnd: Math.max(0, Math.min(relative + hitTerm.length, snippet.length)),
  };
}

function makeNeighborPiece(kind, ts, text, budget, terms) {
  const time = neighborTimeLabel(ts);
  const marker = `[${neighborRoleLabel(kind)}${time ? ` ${time}` : ""}] `;
  if (budget <= marker.length + 8) return "";
  const excerpt = makeExpandedExcerpt(text, terms, budget - marker.length).snippet;
  if (!excerpt) return "";
  return `${marker}${excerpt}`;
}

function buildSiblingPiece(siblings, budget, terms) {
  if (!siblings.length || budget <= 0) return "";
  const parts = [];
  let used = 0;
  for (let index = 0; index < siblings.length; index += 1) {
    const row = siblings[index];
    const remaining = budget - used;
    const sep = parts.length ? 1 : 0;
    const slots = siblings.length - index;
    const share = Math.floor((remaining - sep) / slots);
    if (share < 16) break;
    const piece = makeNeighborPiece(row.kind, row.ts, row.text, share, terms);
    if (!piece) continue;
    parts.push(piece);
    used += piece.length + sep;
  }
  return parts.join(" ");
}

/**
 * 把粗筛选中的片段扩展为有界消息邻域正文（≤1200 字）：
 * 保留锚点片段，附带同消息其他片段、前一条用户提问与后一条助手结论（带角色与时间）。
 * 只查最多 24 个锚点及其相邻消息，不读取整段会话。
 */
export function expandSmartCandidates(db, items, terms, options = {}) {
  const cleanTerms = [
    ...new Set(
      (Array.isArray(terms) ? terms : [])
        .map((term) => String(term ?? "").trim())
        .filter(Boolean),
    ),
  ].slice(0, 48);
  const maxChars = Math.max(120, Math.min(Number(options.maxChars) || 900, 1200));
  const includeReasoning = options.includeReasoning === true;
  const includeTools = options.includeTools !== false;
  const ids = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const value =
      typeof raw === "number" || typeof raw === "string"
        ? { segmentId: Number(raw) }
        : raw && typeof raw === "object"
          ? raw
          : null;
    if (!value) continue;
    const segmentId = Number(value.segmentId);
    if (!Number.isInteger(segmentId) || segmentId <= 0 || seen.has(segmentId)) continue;
    seen.add(segmentId);
    ids.push(segmentId);
    if (ids.length >= SMART_EXPAND_MAX_CANDIDATES) break;
  }
  if (!ids.length) return { terms: cleanTerms, candidates: [] };
  const stats = options.stats && typeof options.stats === "object" ? options.stats : null;

  const cache = getMetaCache(db);
  const entries = cache.entries;
  const sessions = cache.sessions;
  const texts = new Map();
  const chunkSize = 200;
  for (let index = 0; index < ids.length; index += chunkSize) {
    const chunk = ids.slice(index, index + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    for (const found of db
      .prepare(`SELECT id, text FROM segment WHERE id IN (${placeholders})`)
      .all(...chunk)) {
      texts.set(Number(found.id), String(found.text ?? ""));
    }
  }
  const messageStmt = db.prepare(
    "SELECT time_created, seq FROM message WHERE message_id = ?",
  );
  const siblingStmt = db.prepare(
    `SELECT id, kind, ts, substr(text, 1, ?) AS text FROM segment
     WHERE message_id = ? AND id <> ?
       AND (? = 1 OR kind <> 'reasoning')
       AND (? = 1 OR kind <> 'tool')
     ORDER BY ordinal, id
     LIMIT ?`,
  );
  const prevUserStmt = db.prepare(
    `SELECT s.kind, s.ts, substr(s.text, 1, ?) AS text
     FROM segment s
     JOIN message m ON m.message_id = s.message_id
     WHERE s.session_id = ? AND s.kind = 'user' AND s.message_id <> ?
       AND (m.time_created, m.seq, s.id) < (?, ?, ?)
     ORDER BY m.time_created DESC, m.seq DESC, s.id DESC
     LIMIT 1`,
  );
  const nextAssistantStmt = db.prepare(
    `SELECT s.kind, s.ts, substr(s.text, 1, ?) AS text
     FROM segment s
     JOIN message m ON m.message_id = s.message_id
     WHERE s.session_id = ? AND s.kind = 'assistant' AND s.message_id <> ?
       AND (m.time_created, m.seq, s.id) > (?, ?, ?)
     ORDER BY m.time_created ASC, m.seq ASC, s.id ASC
     LIMIT 1`,
  );

  const candidates = [];
  for (const id of ids) {
    const meta = entries.get(id);
    if (!meta) continue;
    const sessionId = String(meta.session_id);
    const messageId = String(meta.message_id);
    const sessionInfo = sessions.get(sessionId);
    const anchorText = texts.get(id) ?? "";
    const anchorMessage = messageStmt.get(messageId);
    const anchorTime = Number(anchorMessage?.time_created ?? meta.ts) || 0;
    const anchorSeq = Number(anchorMessage?.seq ?? 0) || 0;

    const maxContext =
      maxChars >= 180 ? Math.floor(maxChars * SMART_EXPAND_CONTEXT_RATIO) : 0;
    let prevPart = "";
    let siblingPart = "";
    let nextPart = "";
    if (maxContext >= 32) {
      const prevBudget = Math.floor(maxContext * 0.4);
      const siblingBudget = Math.floor(maxContext * 0.25);
      const nextBudget = maxContext - prevBudget - siblingBudget;
      const prevUser = prevUserStmt.get(
        SMART_EXPAND_NEIGHBOR_TEXT_CHARS,
        sessionId,
        messageId,
        anchorTime,
        anchorSeq,
        id,
      );
      if (prevUser) {
        prevPart = makeNeighborPiece(
          prevUser.kind,
          prevUser.ts,
          prevUser.text,
          prevBudget,
          cleanTerms,
        );
      }
      const siblings = siblingStmt.all(
        SMART_EXPAND_NEIGHBOR_TEXT_CHARS,
        messageId,
        id,
        includeReasoning ? 1 : 0,
        includeTools ? 1 : 0,
        SMART_EXPAND_MAX_SIBLINGS,
      );
      if (siblings.length) {
        siblingPart = buildSiblingPiece(siblings, siblingBudget, cleanTerms);
      }
      const nextAssistant = nextAssistantStmt.get(
        SMART_EXPAND_NEIGHBOR_TEXT_CHARS,
        sessionId,
        messageId,
        anchorTime,
        anchorSeq,
        id,
      );
      if (nextAssistant) {
        nextPart = makeNeighborPiece(
          nextAssistant.kind,
          nextAssistant.ts,
          nextAssistant.text,
          nextBudget,
          cleanTerms,
        );
      }
    }

    const contextParts = [prevPart, siblingPart, nextPart].filter(Boolean);
    const separatorChars = contextParts.length * SMART_EXPAND_SEPARATOR.length;
    const contextChars =
      prevPart.length + siblingPart.length + nextPart.length;
    const anchorBudget = Math.max(
      20,
      maxChars - contextChars - separatorChars,
    );
    const anchorExcerpt = makeExpandedExcerpt(anchorText, cleanTerms, anchorBudget);

    let snippet = "";
    let anchorOffset = 0;
    if (prevPart) snippet += prevPart;
    if (anchorExcerpt.snippet) {
      if (snippet) snippet += SMART_EXPAND_SEPARATOR;
      anchorOffset = snippet.length;
      snippet += anchorExcerpt.snippet;
    }
    if (siblingPart) {
      if (snippet) snippet += SMART_EXPAND_SEPARATOR;
      snippet += siblingPart;
    }
    if (nextPart) {
      if (snippet) snippet += SMART_EXPAND_SEPARATOR;
      snippet += nextPart;
    }
    if (snippet.length > maxChars) snippet = snippet.slice(0, maxChars);
    const matchStart = Math.min(
      snippet.length,
      Math.max(0, anchorExcerpt.matchStart + anchorOffset),
    );
    const matchEnd = Math.min(
      snippet.length,
      Math.max(matchStart, anchorExcerpt.matchEnd + anchorOffset),
    );

    candidates.push({
      segmentId: id,
      sessionId,
      messageId,
      kind: String(meta.kind),
      ts: Number(meta.ts) || 0,
      title: String(sessionInfo?.title || ""),
      directory: String(sessionInfo?.directory || ""),
      snippet,
      matchStart,
      matchEnd,
      score: candidates.length + 1,
    });
  }
  bumpSmartStat(stats, "hydratedCandidates", candidates.length);
  bumpSmartStat(stats, "snippetChars", candidates.reduce((sum, item) => sum + item.snippet.length, 0));
  return { terms: cleanTerms, candidates };
}

/** 生成命中窗口，并返回关键词在 snippet 内的偏移。 */
export function makeSnippet(text, terms, before = 120, after = 180) {
  const source = String(text ?? "");
  const lower = source.toLowerCase();
  let hitAt = -1;
  let hitTerm = "";
  for (const term of terms) {
    const at = lower.indexOf(term.toLowerCase());
    if (at >= 0 && (hitAt < 0 || at < hitAt)) {
      hitAt = at;
      hitTerm = term;
    }
  }
  if (hitAt < 0) hitAt = 0;

  const start = Math.max(0, hitAt - before);
  const end = Math.min(source.length, hitAt + Math.max(hitTerm.length, 1) + after);
  const window = source.slice(start, end);
  const collapsed = window.replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";

  let matchStart = collapsed.toLowerCase().indexOf(hitTerm.toLowerCase());
  if (matchStart < 0) matchStart = 0;
  const snippet = prefix + collapsed + suffix;

  return {
    snippet,
    matchStart: matchStart + prefix.length,
    matchEnd: matchStart + prefix.length + hitTerm.length,
  };
}

/**
 * 分级检索。
 *
 * - 词长 ≥3 走 FTS5 trigram；
 * - 出现 1–2 字词时整体走 LIKE 兜底；
 * - BM25 + 段/会话 RRF(k=60) 排序。
 */
export function searchSegments(db, query, options = {}) {
  const limit = Math.max(1, Math.min(Number(options.limit) || 20, 100));
  const offset = Math.max(0, Number(options.offset) || 0);
  const includeReasoning = options.includeReasoning === true;
  const includeTools = options.includeTools !== false;
  const terms = splitTerms(query);

  if (!terms.length) {
    return { mode: "none", query: "", terms: [], candidates: 0, items: [] };
  }

  const shortTerms = terms.filter((term) => Array.from(term).length <= 2);
  const longTerms = terms.filter((term) => Array.from(term).length >= 3);
  const useFts = shortTerms.length === 0;
  const candidateLimit = Math.min(Math.max((limit + offset) * 10, 200), 1000);
  const base = {
    includeReasoning,
    includeTools,
    candidateLimit,
  };

  let rows;
  let mode;
  let deferredText = false;
  if (useFts) {
    try {
      rows = ftsCandidates(db, terms, base);
      mode = "fts";
      deferredText = true;
    } catch (error) {
      // 只对「查询本身被 trigram 拒绝」降级（如非法 MATCH 语法）。
      // 磁盘 I/O、索引损坏等真实故障必须向上抛，不能伪装成空结果。
      if (!isFtsQueryError(error)) throw error;
      rows = likeCandidates(db, terms, base);
      mode = "like";
    }
  } else {
    try {
      rows = shortFtsCandidates(db, shortTerms, longTerms, base);
      deferredText = true;
    } catch (error) {
      // 只读打开旧索引（尚无短词表）或查询语法被 FTS 拒绝时退回 LIKE；真实 I/O/损坏仍抛。
      const message = error instanceof Error ? error.message : String(error ?? "");
      const missingShort = /no such table: segment_short_fts/i.test(message);
      if (!missingShort && !isFtsQueryError(error)) throw error;
      rows = likeCandidates(db, terms, base);
    }
    mode = "like";
  }

  if (mode === "like" && !deferredText) {
    const needles = terms.map((term) => term.toLowerCase());
    for (const row of rows) {
      const haystack = String(row.text).toLowerCase();
      let score = 0;
      for (const needle of needles) score += countOccurrences(haystack, needle);
      row.raw_score = score;
    }
  }

  const segmentRank = new Map();
  rows.forEach((row, index) => {
    segmentRank.set(Number(row.segment_id), index + 1);
  });

  // 会话级排序：FTS 取该会话最好（最小）的 BM25；短词段/会话 RRF 取候选 id 序（不读正文）。
  const sessionAgg = new Map();
  for (const row of rows) {
    const id = String(row.session_id);
    const score = Number(row.raw_score) || 0;
    const current = sessionAgg.get(id);
    if (current === undefined) {
      sessionAgg.set(id, score);
    } else if (mode === "fts") {
      if (score < current) sessionAgg.set(id, score);
    } else {
      sessionAgg.set(id, current + score);
    }
  }
  const sessionOrder = [...sessionAgg.entries()].sort((a, b) =>
    mode === "fts" ? a[1] - b[1] : b[1] - a[1],
  );
  const sessionRank = new Map(sessionOrder.map(([id], index) => [id, index + 1]));

  const ranked = rows.map((row) => {
    const segRank = segmentRank.get(Number(row.segment_id)) || rows.length;
    const sessRank = sessionRank.get(String(row.session_id)) || sessionOrder.length;
    return {
      row,
      score: 1 / (60 + segRank) + 1 / (60 + sessRank),
    };
  });
  ranked.sort(
    (a, b) => b.score - a.score || Number(b.row.ts || 0) - Number(a.row.ts || 0),
  );
  const page = ranked.slice(offset, offset + limit);
  const rawSnippetLimit = Number(options.snippetLimit);
  const snippetLimit = Number.isFinite(rawSnippetLimit)
    ? Math.max(0, Math.min(Math.trunc(rawSnippetLimit), limit))
    : limit;
  if (deferredText && snippetLimit > 0) {
    hydrateRows(db, page.slice(0, snippetLimit).map((entry) => entry.row));
  }

  const items = page.map(({ row, score }) => {
    const hasText = typeof row.text === "string";
    const { snippet, matchStart, matchEnd } = hasText
      ? makeSnippet(row.text, terms)
      : { snippet: "", matchStart: 0, matchEnd: 0 };
    return {
      segmentId: Number(row.segment_id),
      sessionId: String(row.session_id),
      messageId: String(row.message_id),
      kind: String(row.kind),
      ts: Number(row.ts) || 0,
      title: String(row.title || ""),
      directory: String(row.directory || ""),
      snippet,
      matchStart,
      matchEnd,
      score,
    };
  });

  return {
    mode,
    query: terms.join(" "),
    terms,
    candidates: rows.length,
    items,
  };
}

/**
 * 会话流水：按 id 顺序分页取片段，供侧栏「整段回放」使用。
 *
 * - `anchorSegmentId`：命中片段 id。命中时返回它在会话里的下标，并把首页定位到命中附近；
 * - `offset`：显式指定起始下标时以它为准；
 * - `maxChars`：单条截断上限（默认 4000），完整正文仍可用 readSegment 取。
 *
 * @returns 会话不存在时返回 null。
 */
export function sessionStream(db, sessionId, options = {}) {
  const session = db
    .prepare("SELECT id, title, directory FROM session WHERE id = ?")
    .get(String(sessionId));
  if (!session) return null;

  const limit = Math.max(1, Math.min(Number(options.limit) || 40, 80));
  const maxChars = Math.max(200, Math.min(Number(options.maxChars) || 4000, 20000));

  const totalRow = db
    .prepare("SELECT count(*) AS c FROM segment WHERE session_id = ?")
    .get(String(sessionId));
  const total = Number(totalRow?.c) || 0;

  let anchorIndex = -1;
  const anchor = Number(options.anchorSegmentId);
  if (Number.isInteger(anchor) && anchor > 0) {
    const hit = db
      .prepare(
        `SELECT s.id, m.time_created AS tc, m.seq AS sq
         FROM segment s LEFT JOIN message m ON m.message_id = s.message_id
         WHERE s.id = ? AND s.session_id = ?`,
      )
      .get(anchor, String(sessionId));
    if (hit) {
      // 会话内位置按 (time_created, seq, id) 计——增量重抽会换片段 id，
      // id 序不再等于时间序（实测 333 个片段错位）。
      const before = db
        .prepare(
          `SELECT count(*) AS c FROM segment s
           LEFT JOIN message m ON m.message_id = s.message_id
           WHERE s.session_id = ?
             AND (m.time_created, m.seq, s.id) <= (?, ?, ?)`,
        )
        .get(String(sessionId), Number(hit.tc) || 0, Number(hit.sq) || 0, anchor);
      anchorIndex = (Number(before?.c) || 0) - 1;
    }
  }

  let offset = Number(options.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    offset = anchorIndex >= 0 ? Math.max(0, anchorIndex - Math.floor(limit / 2)) : 0;
  }
  offset = Math.min(offset, Math.max(0, total - 1));

  const rows =
    total === 0
      ? []
      : db
          .prepare(
            `SELECT s.id, s.message_id, s.kind, s.ts, s.text FROM segment s
             LEFT JOIN message m ON m.message_id = s.message_id
             WHERE s.session_id = ?
             ORDER BY m.time_created, m.seq, s.id
             LIMIT ? OFFSET ?`,
          )
          .all(String(sessionId), limit, offset);

  const items = rows.map((row) => {
    const text = String(row.text || "");
    const cut = text.length > maxChars;
    return {
      segmentId: Number(row.id),
      messageId: String(row.message_id),
      kind: String(row.kind),
      ts: Number(row.ts) || 0,
      text: cut ? text.slice(0, maxChars) : text,
      truncated: cut,
      length: text.length,
    };
  });

  return {
    sessionId: String(session.id),
    title: String(session.title || ""),
    directory: String(session.directory || ""),
    total,
    anchorIndex,
    offset,
    hasMore: offset + items.length < total,
    items,
  };
}

/** 读取一条片段的完整正文。 */
export function readSegment(db, segmentId) {
  const row = db.prepare(
    `SELECT s.id, s.message_id, s.session_id, s.kind, s.ts, s.text,
            m.type AS message_type,
            COALESCE(ss.title, '')     AS title,
            COALESCE(ss.directory, '') AS directory
     FROM segment s
     LEFT JOIN message m ON m.message_id = s.message_id
     LEFT JOIN session ss ON ss.id = s.session_id
     WHERE s.id = ?`,
  ).get(Number(segmentId));

  if (!row) return null;
  return {
    segmentId: Number(row.id),
    messageId: String(row.message_id),
    sessionId: String(row.session_id),
    kind: String(row.kind),
    ts: Number(row.ts) || 0,
    messageType: String(row.message_type || ""),
    title: String(row.title || ""),
    directory: String(row.directory || ""),
    text: String(row.text || ""),
  };
}

/** 索引计数（不含状态判断），供同步结果使用。 */
export function indexCounts(db) {
  const row = db.prepare(
    `SELECT
       (SELECT count(*) FROM session) AS sessions,
       (SELECT count(*) FROM message) AS messages,
       (SELECT count(*) FROM segment) AS segments`,
  ).get();
  return {
    sessions: Number(row?.sessions) || 0,
    messages: Number(row?.messages) || 0,
    segments: Number(row?.segments) || 0,
  };
}