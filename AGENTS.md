# opencode-allsearch — 项目规范

> 优先级：本文件 > `~/.config/opencode/AGENTS.md`（全局）> 模型默认行为。

## 目标

把 OpenCode 本地会话库变成**可在 app 内检索的资产**：
对 agent 记录过的所有文字做精确/模糊检索，点击结果直接定位到原文。

产出形态：

1. **GUI 插件**（OpenCode Desktop，优先）——标题栏入口 + 搜索弹窗 + 原文面板。
2. **TUI 插件**（后续）——复用同一 RPC，只换表现层。
3. **CLI `bin/oc-allsearch`**（保留）——同一套检索核心，便于脚本与验收。

## 红线

1. **会话库只读**：一律 `new DatabaseSync(path, { readOnly: true })`。禁止写 `opencode.db`、ALTER、VACUUM、迁移。
   本项目的索引写在独立旁路库，见「结构」。
2. **默认离线；仅显式智能模糊可调用宿主模型**：建库/同步、精确 `search`、CLI/TUI 仍零 LLM、零外网。
   只有用户在 Desktop GUI 搜索浮层显式开启「智能模糊」时，才允许经宿主 `ctx.experimental.generate.text`
   把**用户查询 + 有限候选片段**发给宿主当前配置的模型：单次最多 2 次模型调用（1 次猜词规划 + 1 次精筛）、
   原查询锚点本地宽召回最多 96 条候选（扩展猜词按索引 df 过滤后分组加权 RRF）、精读最多 24 条 × ≤1200 字；
   prompt 预算：猜词 ≤2,000 字符、精筛 ≤36,000 字符、单查询累计 ≤45,000 字符；禁止把整库/全量正文发给模型，
   禁止本地向量推理，禁止把内容发往其他外部服务；token/密钥不得出现在日志、返回值、前端。opencode-mem 仍仅限本机
   `127.0.0.1:4747` 只读访问（语义向量 lane 尚未实现）。
3. **模型选择与失败显式化**：模型优先级为插件设置固定覆盖 > GUI 当前 composer 模型 >
   服务端 `ctx.model.default()`；不继承 composer reasoning 档位，不静默换模型。
   模型/索引失败必须显式报错或返回 `degraded=true` 并说明原因，禁止伪装成功或空结果。
4. **不改全局配置**：`~/.config/opencode/opencode.json`、`opencode-mem.jsonc` 只读参考。
   需要登记插件时，先备份并单独征求同意。
5. **运行时不新增依赖**：索引/检索核心只用 Node 内置模块（`node:sqlite`、`node:fs`、`node:child_process`）；
   允许的依赖仅限 `devDependencies`（打包与类型），不改索引 schema。

## 索引范围（已定）

- 覆盖**全部历史会话**（含子会话、挂起会话）。
- 入库：`user.text`、`assistant.text`、`reasoning`（默认隐藏）、`tool.input`、`tool.output`、
  `system`、`synthetic`、`compaction.summary`。
- **排除**：`data:` URI（本机实测 324 MB）、`write.content`、`edit.oldString/newString`、
  `snapshot`、diff、模型元数据。

## 结构

```
bin/oc-allsearch          CLI 启动器（sh）
bin/oc-allsearch.mjs      CLI 实现（直接读会话库，独立于旁路索引）
lib/extract.mjs        消息 → 片段、数据 URI 清洗、增量指纹
lib/index-db.mjs       FTS5 schema / 建库 / 检索 / 回放（含 query 与排序）
lib/summary.mjs        会话摘要（本项目 + opencode-mem 记忆合并）
plugin/                OpenCode 插件（server + GUI + TUI）
plugin/index.ts        server 插件：RPC 注册、事件同步、智能搜索模型编排
plugin/smart.ts        智能模糊搜索纯逻辑：猜词/精筛提示词预算、JSON 校验、两次调用编排
plugin/gui/            Psychoscript Desktop GUI：plugin.toml + init.ts + model.ts + view-*.ts（零构建）
plugin/tui.tsx         TUI 入口（tui-page.tsx / tui-model.ts / 纯逻辑模型）
plugin/worker.mjs      Node sidecar（node:sqlite）：同步、RPC 协议与 CLI 分发
plugin/sidecar.ts      sidecar 进程管理与进程内共享引用
legacy/gui-solid/      旧 Electron/SolidJS GUI 源码留档（不参与构建与 typecheck）
tests/                 node --test
```

> 注：增量同步（`sync`）与 stdio JSON-RPC 协议目前内嵌在 `plugin/worker.mjs`，
> 尚未拆成独立的 `lib/sync.mjs` / `lib/protocol.mjs`。

旁路索引：`~/.local/share/opencode-allsearch/index.db`（权限 600，可删可重建）。

## 检索约定

- L0 精确：FTS5 trigram（≥3 字符）；1–2 字走短词 FTS 索引（隔字符 trigram）。
- L1 排序：BM25 + 段/会话 RRF(k=60)。
- L2 智能模糊（可选，GUI 显式开启「智能模糊」）：模型猜词（意图/高置信词/同义词/改写/假想术语，1 次调用）
  → 本地索引校验（去重、丢 `df=0` 与 >2% 泛词）→ 原查询锚点 + 猜词组加权 RRF 宽召回（≤96 条）
  → 本地扩段（≤24 条 × ≤1200 字）→ 模型精筛（≤20 条，最多 2 次模型调用）。预算与次数上限见红线 2；
  猜词失败回退本地拆词并标 `degraded`；失败/降级/空结果显式标注；精确 `search` 路径不变。
- L3 语义向量：opencode-mem `/api/search`/向量插件**尚未实现**，不设为必需依赖。
- 索引缺失/损坏必须显式报状态，**禁止返回「看似成功的空结果」**。

## 验收

改动后必须贴真实输出，不能口头断言：

```bash
pnpm check                            # lint + typecheck + typecheck:gui + test
./bin/oc-allsearch 连接池 --limit 3      # 应命中
./bin/oc-allsearch 向量                   # 2 字查询应走短词索引并命中
./bin/oc-allsearch "zzq_no_such_$(date +%s%N)"  # 应输出「没有命中」且退出码 1（不要用固定历史词，可能已被会话记录命中）
```

GUI 验收：`⌘⇧G` → 输入 → Enter → 会话打开 + 面板高亮命中原文。

## Git

- 每个任务独立分支，不直接改 `main`。
- commit：`type(scope): 中文描述`，`type ∈ feat/fix/docs/test/chore`。
- **`git push` 仅在人工明示后执行**，不自动推送。

## 代码约定

- 异步/异常不吞：失败要带路径与原因。
- 参数解析拒绝未知选项，返回码 2。
- 输出默认给人看，`--json` 给机器看。
- 中文输出，字段名英文。