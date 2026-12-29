# OpenCode AllSearch

[English](./README.en.md) | [简体中文](./README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#changelog--license)
![Version](https://img.shields.io/badge/version-1.5.0-blue)
![OpenCode](https://img.shields.io/badge/OpenCode-2.6.7-2f6fed)
![Tests](https://img.shields.io/badge/tests-199%20passing-brightgreen)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-0-lightgrey)

> **Human-first all-session search for OpenCode.** Search every past conversation — prompts,
> replies, reasoning, and tool output — without leaving your current page. Exact search is local
> and deterministic; an optional **Smart fuzzy search** lets the host model guess query terms,
> validates them against the local index, recalls grouped weighted-RRF candidates, and reranks
> with the model (≤2 calls).

[![OpenCode AllSearch demo cover](docs/media/opencode-search-cover.png)](https://www.bilibili.com/video/BV1pd4t6XErW/)

▶ **[Watch the 42-second demo (Bilibili, Chinese narration)](https://www.bilibili.com/video/BV1pd4t6XErW/)** ·
[Download demo clip](https://github.com/DoubleRow/opencode-allsearch/blob/main/docs/media/opencode-search-demo.mp4) (3.8 MB)

> Demo data comes from a 2026-11-05 local snapshot (48 sessions / 7,573 messages / 14,703 segments).

---

## Why AllSearch

After a few parallel sessions, conclusions scatter across tabs. Quoting an earlier answer used to
mean switching away, copying, and switching back. AllSearch folds **search → preview → replay →
copy → paste back** into the session you are already in.

| Step | What happens |
| --- | --- |
| Search | `👓 全文` button in the session header (`session.header` slot) / `Ctrl+Shift+G` opens a non-modal overlay; the app does not dim |
| Preview | `↑↓` or hover shows summary + highlighted source in the right-hand panel; no session switch |
| Replay | `Enter` opens a read-only replay anchored at the hit |
| Copy | Select source text and press `Ctrl+C` |
| Paste back | `Esc` closes the overlay; your draft and context stay untouched |
| Terminal | `/as` opens the two-pane TUI route; `Enter` opens the hit in a background tab |

## Human-first UI

AllSearch is designed around **keeping the person in flow**, not around dumping a dialog in front
of them.

- **Non-modal search overlay** — the main interface is not dimmed; the current session, draft, and
  context stay visible and usable while you search.
- **Preview before leaving** — moving through hits only updates the right detail panel and
  read-only replay. Opening a session is an explicit second step.
- **Two-stage Enter** — the first `Enter`/click expands the read-only replay at the hit; the second
  opens the session tab and closes the overlay. No accidental context jump.
- **Cursor stays where it belongs** — the query field takes focus on open; only keyboard navigation
  scrolls the result list, so hovering never causes jumpy scrolling.
- **Read-only replay that keeps your place** — segmented load-more/earlier, anchored hits,
  auto-expanded reasoning hits, per-page retry, and virtualized rendering for long sessions.
- **Keyboard-first, pointer-friendly** — `↑↓`, `Enter`, `Esc`, type filters, and hover produce the
  same selection model; the overlay avoids the detail panel and adapts to narrow widths.
- **Honest states** — loading, error, and empty states are always explicit, including model
  downgrades; indexing failures never masquerade as “no results”.

## Smart fuzzy search (optional, off by default)

Turn on **智能模糊 (Smart fuzzy)** in the search overlay when you remember the intent, not the
exact words. Exact search, TUI, and CLI remain unchanged and zero-LLM by default.

- **At most 2 host-model calls per query; smart mode submits only on Enter or the Search button**:
  1. **Local deterministic term extraction** — no model call: English/code identifiers, numbers, and
     Chinese segmentation with stop-words removed; up to 16 terms (first 8 primary lane weight 1,
     remaining secondary lane weight 0.75), kept as the non-overridable base anchor (RRF weight 2.0).
  2. **Model query guesses (1st model call, timeout 20 s)** — sends only the user query and current
     date; strict JSON `intent / must_guess / synonym_guess / alt_queries / hypothetical` (prompt
     ≤2,000 chars). Failure/timeout/bad JSON falls back to local terms with `degraded=true` and still
     proceeds to fine rerank.
  3. **Index validation + grouped recall** — sidecar filters guesses deterministically (dedupe, drop
     base duplicates, drop `df=0` and terms appearing in >2% of indexed segments), then recalls each
     group separately (`base` 2.0, `must_guess` 0.9, `synonym_guess` 0.8, `alt_queries` 0.65,
     `hypothetical` 0.45); each group contributes at most 24 rows, fused with weighted RRF (k=60)
     into ≤96 short snippets (≤200 chars; the single-group and grouped paths share the 96 cap), then
     ≤4 per session after fusion. Optional type filters, zero-hit term-splitting fallback (derived
     terms take part in excerpt location and highlighting), and actual hit groups/terms
     (`hitGroups` / `hitTerms`) returned after index and text verification. No schema change, no
     source writes.
  4. **Session quotas + bounded neighborhood expansion** — detail slots are allocated by session
     confidence (top 2 sessions up to 4 each, next 4 sessions 2 each, rest 1 each), sorted by
     time/role inside each session; `smartExpand` keeps the anchor segment and adds other segments of
     the same message, the previous user question, and the next assistant conclusion (with role and
     time), still ≤24 rows × ≤1200 chars and never reading a whole session.
  5. **Fine rerank (2nd model call, timeout 45 s)** — sends the original query, guessed intent /
     must-have terms / synonyms / rewrites and expanded snippets grouped by session tag; returns
     ≤20 ranked results with ≤24-char reasons. Fine prompt ≤36,000 chars; total ≤45,000 chars per
     query; rerank IDs accept only 1-based candidate indexes (not `segmentId`). The local date is
     computed once at request start and shared by planner and fine rerank.
- **Model selection**: plugin setting override (`smart-model` global store, persisted) > current
  composer model (`Composer.Model()`) > server default (`ctx.model.default()`). Reasoning variants
  are not inherited; the model is never silently switched.
- **Recall efficiency & timeout isolation**: df validation uses an unordered threshold count; grouped recall shares term caches and hydrates only final fused candidates. A per-call sidecar timeout (30 s) cancels only that call; the shared worker restarts only if it emits no output during the grace period. With `OC_ALLSEARCH_VERBOSE=1`, sidecar reports `queueWaitMs/execMs/termQueries/dfQueries/hydratedCandidates`.
- **Caching & failure semantics**: complete non-degraded successful results use a 5-minute TTL LRU
  cache (degraded results are not cached). Planner failure falls back to local terms and is labelled
  degraded; expansion failure/timeout keeps the reason and still continues to fine rerank with the
  short candidates; fine failure/timeout/bad JSON → `degraded=true` with local candidates clearly
  labelled; model unavailable → `model_unavailable`; missing/broken index → `not_ready` /
  `index_error`; legal empty results explain why. `OC_ALLSEARCH_VERBOSE=1` logs
  broad → finalists → expanded → included → picks stage metrics.
- **Privacy boundary**: never sends the full database or unbounded transcripts, never uses local
  vector inference or opencode-mem, never calls external services. Exact search remains offline.

## Features

- **All-session full text**: user prompts, assistant replies, reasoning, tool input/output,
  system/synthetic messages, compaction summaries; excludes base64 `data:` URIs, file bodies in
  tool payloads, snapshots, diffs, and model metadata.
- **Exact first**: FTS5 trigram (≥3 chars) + short-word FTS index for 1–2 char queries
  (character-skipping trigram, metadata cache, lazy first-screen snippets); BM25 + segment/session
  RRF (k=60).
- **Local & read-only by default**: source `opencode.db` is opened read-only; sidecar index lives
  under `~/.local/share/opencode-allsearch/index.db` (delete and rebuild anytime); zero network or
  LLM calls during indexing, sync, and exact search.
- **Two native front ends**: Psychoscript Desktop GUI (contract 1.22; aligned with OpenCode
  **2.6.7**) and a TUI route — sharing one RPC surface:
  `search` / `smartSearch` / `read` / `summary` / `stream` / `status`.
- **Zero runtime dependencies**: Node built-ins (`node:sqlite`, `node:fs`, `node:child_process`)
  only; zero-build GUI/TUI source loaded directly by OpenCode.
- **CLI preserved**: `./bin/oc-allsearch` (or the npm `oc-allsearch` bin) for scripts and
  verification; exact mode unaffected by Smart fuzzy.

## Install

Requirements: Node ≥ 22.5 (built-in `node:sqlite`), pnpm (development), OpenCode ≥ 2.2.5
(development/type dependencies aligned with **2.6.7**).

### npm package (not yet published)

`opencode-allsearch@1.5.0` is **not published to the npm registry yet** (currently HTTP 404).
The package configuration is ready and zero-runtime-dependency, but until it is published please
use the local checkout below. After publication, the intended usage is:

```bash
opencode plugin add opencode-allsearch@1.5.0
```

Or add the package name to your OpenCode config:

```jsonc
{
  "plugins": ["opencode-allsearch"]
}
```

> After publication, if your registry mirror has not synced `opencode-allsearch` yet, fall back
> to the local checkout below.

### Local checkout

```bash
git clone https://github.com/DoubleRow/opencode-allsearch.git
cd opencode-allsearch
pnpm install      # dev dependencies only; runtime dependencies are zero
```

Add the plugin directory to OpenCode config:

```jsonc
{
  "plugins": ["/path/to/opencode-allsearch/plugin"]
}
```

Package exports:

- `.` → server plugin (RPC registration, event sync, smart-search orchestration)
- `./rpc` → RPC contract types
- `./tui` → terminal TUI (source loaded directly, zero build)
- `./gui-experimental` → `plugin/gui/plugin.toml` (Psychoscript Desktop GUI, zero build)

> On first load OpenCode 2.6.x Desktop asks you to confirm the plugin source and capabilities (this
> plugin requests `server-rpc` only). After changing `plugin/gui/*`, re-approve trust in
> **Settings → Extensions → Plugins** and **fully quit and restart Desktop** (Reload alone may save
> trust without replacing the running window plugin).
> Local-path installs do not participate in OpenCode 2.4.0+ range auto-updates (npm/Git sources).
> The legacy SolidJS GUI was retired in 1.2.5 and archived under `legacy/gui-solid/`.

---

## GUI (Desktop, Psychoscript)

### Entry points

- **`glasses` icon + “全文” button** in the session header action area (`AddSlot` `session.header`,
  next to native find/context/detail actions; tooltip mentions `Ctrl/Cmd+Shift+G`)
- Command palette: **全文检索：搜索全部会话** (`Ctrl/Cmd+Shift+G`)

### Interaction

| Action | Behavior |
| --- | --- |
| Open overlay | Main UI is not dimmed; query field is focused with existing query selected; session header button toggles it closed |
| Type | 120 ms debounce calls local `search` RPC; results grouped by session; new input immediately clears stale results/previews; stale responses dropped by sequence |
| `↑` / `↓` / hover | Only changes selection and previews in the **right detail panel** (120 ms debounce); no session switch; stops at ends; only keyboard navigation scrolls the list |
| `Enter` / click a result | **Two-stage**: first expands the session's read-only replay anchored at the hit, overlay stays open; pressing again on the same hit opens the session tab and closes overlay |
| Open as read-only replay | Preview has “展开为只读回放 ›” and “返回预览” |
| `Esc` / click outside | Closes overlay without touching the right panel; the overlay backdrop yields to the detail panel so panel content stays clickable/scrollable |
| Type filter | `ui.segmented`: All / Answer / Tool / Reasoning / Prompt; keeps query and jumps to first result; clears preview when filter has no hits |
| Search mode | `ui.segmented`: Exact / Smart fuzzy, default Exact; exact mode keeps 120 ms debounce, `search` RPC, and results unchanged |
| Smart fuzzy | Natural-language placeholder plus Search button; typing does not call the model — press Enter or click 搜索 to submit `smartSearch`; shows local terms, actual hit groups/terms, used model, and degradation/empty reason; actual hit terms (including split-derived terms) participate in list/detail highlighting; compact model picker shares the `smart-model` store with plugin settings |
| Model selection | Follows current composer model per request (no reasoning variant inheritance); Settings › Plugins can pin an override globally; otherwise server falls back to host default; never silently switches |
| Degraded / errors | Planner failure falls back to local terms and is labelled; expansion failure keeps the reason and continues fine rerank with short candidates; fine failure shows a degraded local candidate list with explicit reason; model/index failures show explicit retryable errors; empty results state the reason |
| Overlay geometry | Computed from available window width, max 720 px; repositions when the detail panel opens, closes, or is resized; reserves height for model bar/meta row in smart mode |
| RPC timeouts | Exact/detail 35 s (sidecar 30 s cap reports the real cause first); `smartSearch` 130 s (20 s planner + 45 s fine + two 30 s local sidecar calls); closing the overlay drops late responses; a per-call sidecar timeout cancels only that call and restarts the worker only after the grace period with no output |

### Detail panel

- Project / time / hit type, session title, `[type]` `[tool]` `[query: …]` tags; Smart fuzzy hits add
  an **AI reason**.
- **What you were doing** / **Solved** summary sections with source badges `LLM` / Memory / Auto
  (`LLM > Memory > Auto`).
- Summary cached per session (switching hits in the same session or returning does not refetch);
  switching sessions shows that session's own loading state, never the previous session's summary.
- Source preview defaults to 20 lines, expandable; hit terms highlighted; same-session switches keep
  a dimmed transition, cross-session switches never show old source.
- Footer: open session, copy source; `↑/↓` previous/next hit within the session (stops at ends and
  syncs result selection); opening a session from panel/replay closes the overlay and clears old
  selection.
- Read-only replay: grouped by message (user / assistant / reasoning / tool / system), virtualized
  pagination (40 items/page), initially scrolled to the hit; load earlier/later preserves reading
  anchor; reasoning hits auto-expand; expanding long text paginates by 120 chunks and splits very
  long lines; page failures show inline error and retry only the failed page.
- Narrow detail panel / mobile drawer (`PanelProps.width` / `placement`) hides secondary hints and
  wraps footer/header rows.
- Every view has loading / error / empty states; index failures are explicit, never fake empty.

> Psychoscript does not support CSS injection: all UI uses `ui.*` nodes and semantic tokens. The
> legacy `palette-search.ts` native-search patch is disabled by default and kept for tests/reference.

---

## TUI (Terminal)

Three equivalent entry points: `<leader>f` (default `Ctrl+X` then `f`), command palette
**全文检索（历史会话）**, or slash command **`/allsearch`** (alias `/as`, with `/as query`
prefill).

- Full-content route page; width ≥96 columns shows results + detail side by side; narrow screens
  use single column with `Tab` cycling list → summary → replay; reflows on terminal resize.

| Key | Summary view | Replay view |
| --- | --- | --- |
| `↑` / `↓` (`Ctrl+P/N`) | Previous / next hit | Scroll one line |
| `PgUp` / `PgDn` | Jump 10 hits | Load earlier / later |
| `Tab` | Switch to read-only replay | Switch back to summary |
| `Ctrl+J` | — | `read` full text of hit |
| `Ctrl+T` | Toggle reasoning | Toggle reasoning |
| `Ctrl+O` (`Ctrl+0`) | Cycle filter: All / Answer / Tool / Reasoning / Prompt | Same |
| `Ctrl+U` | Clear query | Clear query |
| `Enter` | Open hit session in a **background tab**; search page stays | Same |
| `Esc` | Return to previous page (home / original session) | Same |

> Host limitation: a plugin page cannot own a separate tab, so the TUI search page temporarily
> takes over the current tab; `Esc` returns to the previous page.

---

## Architecture & index

### Index scope

All historical sessions (including sub-sessions and suspended sessions):

- User prompts, assistant replies, reasoning (hidden by default, toggleable)
- Tool input / tool output
- System injections, synthetic messages, compaction summaries

Excluded: `data:` URIs (images/attachments base64, measured ~324 MB locally), `write` file bodies,
`edit` old/new strings, snapshot diffs, model metadata.

Sidecar index: `~/.local/share/opencode-allsearch/index.db` (mode 600, safe to delete and rebuild).
Incremental sync by message fingerprint; never writes the source DB. A part-watermark change re-extracts
the affected message even when the message-row fingerprint is unchanged. While the plugin is active,
host events (`session.execution.succeeded` / `session.idle` / session add/remove, 2 s debounce)
trigger incremental sync and search only checks the source fingerprint; the CLI has no event source
and syncs before queries at a 10 s interval. Every successful sync/rebuild bumps `meta.index_revision`,
invalidating worker metadata and smart-result caches across processes; sync, rebuild and summary backfill
share one cross-process write lock (live PIDs are never considered stale by age; release checks the owner
token), and a rebuild aborts while preserving the old index if reading stored summaries fails.

> Renaming note: v1.4.0 moves the index path from `opencode-oc-search` to `opencode-allsearch`.
> The old directory is no longer used and can be deleted; the new index is built automatically.

### Retrieval layers

| Layer | Mechanism | Status |
| --- | --- | --- |
| L0 Exact | FTS5 trigram (≥3 chars); 1–2 chars via short-word FTS (`segment_short_fts`) | Implemented |
| L1 Ranking | BM25 + segment/session RRF (k=60) | Implemented |
| L2 Smart fuzzy (optional) | Model term guesses → local index validation + grouped weighted RRF recall (`smartCandidates`/`smartGroupedCandidates`) → local expand (`smartExpand`) → host-model fine rerank | Implemented (`smartSearch`, off by default; ≤2 model calls) |
| L3 Vector semantic | `opencode-mem` / vector plugin | **Not implemented** (not a required dependency) |

### RPC

`search` / `smartSearch` / `read` / `summary` / `stream` / `status` are registered by the server
plugin and executed by the Node sidecar (`plugin/worker.mjs`). GUI and TUI share the exact
interface; GUI calls `Server.RpcAsync("opencode-allsearch", method, input)` and unwraps `{ output }`.

- Exact `search`: unchanged; parameters `query / limit / offset / includeReasoning / includeTools /
  snippetLimit`.
- Smart `smartSearch`: two-call orchestration (planner + fine rerank) in `plugin/smart.ts` +
  `plugin/index.ts`; optional `model: { providerID, id, variant? }`; output `mode / query / terms /
  rewritten / hitTerms / hitGroups / candidates / modelUsed / degraded / reason / items`
  (`rewritten` shows model query rewrites; `hitTerms` / `hitGroups` report actual hits); error types
  `model_unavailable / llm_failed / not_ready / index_error`. Sidecar `smartCandidates` performs
  index validation, grouped weighted-RRF recall, returns ≤96 candidates plus actual hit groups/terms;
  `smartExpand` expands finalists to ≤24 × ≤1200-char bounded message-neighborhood windows.

---

## CLI

```bash
./bin/oc-allsearch 连接池
./bin/oc-allsearch 向量化 webui --any --limit 5
./bin/oc-allsearch embedding --since 2026-10-20
./bin/oc-allsearch 随机森林 --dir 考研
./bin/oc-allsearch --list
```

| Option | Description |
| --- | --- |
| `--any` | OR across terms (default AND) |
| `--limit <n>` | Maximum output rows, default 20 |
| `--session <id>` | Restrict to session ID (prefix match) |
| `--dir <path>` | Restrict to session directory (substring) |
| `--type user\|assistant` | Restrict message type |
| `--since <YYYY-MM-DD>` | Only after this date |
| `--include-reasoning` | Also search reasoning |
| `--no-tools` | Exclude tool call content |
| `--json` | Machine-readable JSON |
| `--list` | List all sessions |
| `--no-color` | Disable highlighting |

Sidecar subcommands: `status` / `sync` / `search` / `read` / `summary` / `stream` / `serve`
(`serve` also handles the server-plugin internal methods `smartCandidates` and `smartExpand`, with no CLI entry).

```bash
node plugin/worker.mjs status
node plugin/worker.mjs sync
node plugin/worker.mjs search 连接池 --limit 3
```

Environment variables:

| Variable | Purpose |
| --- | --- |
| `OPENCODE_DB` | Override source database path |
| `OC_ALLSEARCH_INDEX` | Override index path |
| `OC_ALLSEARCH_NODE` | Absolute node binary path |
| `OC_ALLSEARCH_MEMORY_URL` | opencode-mem URL (default `http://127.0.0.1:4747`) |
| `OC_ALLSEARCH_VERBOSE=1` | Print sync progress and smart-search stage metrics |

---

## Repository layout

```
bin/oc-allsearch          CLI launcher (sh)
bin/oc-allsearch.mjs      CLI implementation
lib/                      extraction / index / sync / cross-process lock / search / summary core
lib/lock.mjs              sync/summary write lock (live PID never stale; owner-token release)
plugin/index.ts           server plugin: RPC, event sync, smart-search orchestration
plugin/smart.ts           smart fuzzy pure logic: local terms, planner/fine prompt budget, JSON validation, two-call pipeline
plugin/gui/               Psychoscript Desktop GUI (plugin.toml + init.ts + model.ts + view-*.ts)
plugin/tui.tsx            TUI entry: routes, keys, slash commands
plugin/tui-page.tsx       TUI route page
plugin/worker.mjs         Node sidecar (node:sqlite)
plugin/sidecar.ts         shared sidecar process management
legacy/gui-solid/         retired SolidJS GUI archive (not built/typechecked)
tests/                    node --test
docs/                     design notes, handoffs, implementation records
```

## Development

```bash
pnpm lint            # oxlint (0 warnings baseline)
pnpm typecheck       # tsc --noEmit (plugin root ts/tsx)
pnpm typecheck:gui   # Psychoscript GUI typecheck (plugin/gui/tsconfig.json)
pnpm test            # node --test, 199 tests
npm pack --dry-run   # inspect the publishable npm package
```

Runtime dependencies are zero; `devDependencies` are for types and lint only. The Psychoscript GUI
is zero-build: Desktop loads `plugin/gui/` source directly, no Vite/Electron required.

## Limitations

- Desktop GUI relies on OpenCode 2.6.x experimental Psychoscript APIs (contract 1.22); first load
  or changes under `plugin/gui/*` (including the `smart-model` store) require re-approving trust
  and fully restarting Desktop.
- Smart fuzzy search requires host `ctx.experimental.generate.text` and a configured model; when
  unavailable it errors or degrades explicitly. Desktop runtime probes still need manual
  verification per `docs/plan-smart-search.md`.
- Vector semantic search is not implemented; Smart fuzzy is not local embedding search.
- Source text may already be truncated by OpenCode; the index cannot recover it.
- OpenCode's V1 legacy tables are not indexed (very little data on the test machine).
- TUI plugin API remains experimental; re-check after OpenCode upgrades.
- The sidebar session list cannot be written by plugins, so there is no synchronized sidebar
  highlight while searching.

## About the author

I'm a journalist by trade who wandered into programming through vibecoding. Strictly speaking, I
only play the product manager: deciding which experiences are worth getting right and which
details shouldn't be compromised. The actual product development is fully delegated to AI.

Because of that, there will inevitably be rough edges. I'll fix issues as soon as I find them, and
I truly appreciate your understanding.

## Changelog & License

See [CHANGELOG.md](./CHANGELOG.md). Licensed under [MIT](./LICENSE).
