# 变更记录

版本号遵循 [Semantic Versioning](https://semver.org/)：`MAJOR.MINOR.PATCH`，修复与兼容性改进走 PATCH，
新增能力走 MINOR，破坏性变更走 MAJOR。每个正式版本发布时同步更新 `package.json` 与 `plugin/package.json`
的 `version`，并把「未发布」段落切成带日期的版本标题。条目按 `新增 / 变更 / 修复 / 移除 / 性能 / 文档` 归类。

## 1.6.0 — 2026-12-29

合并三个优化阶段：sidecar 稳定性、索引同步一致性与智能模糊检索质量提升。保持运行时零依赖、不改索引 schema、不写源库；智能搜索仍单查询最多 2 次模型调用、24 条 × 1200 字精读上限、猜词 2k / 精筛 36k / 累计 45k prompt 预算，不做本地向量推理。

### 新增

- **sidecar 超时隔离与分组召回优化**：智能召回/扩段调用超时由固定 10 秒调整为 30 秒，超时只取消当前请求并通知 worker 跳过未开始任务，不再立即终止共享 worker 并连累精确搜索/摘要/回放等并发请求；仅当超时后宽限期仍无任何 stdout 输出时才由看门狗重启进程。df 校验只做无序阈值计数，同一次分组召回共享词项缓存，各组先完成加权 RRF 融合，只为最终选中的候选读取正文并生成 excerpt；`OC_ALLSEARCH_VERBOSE=1` 输出 `queueWaitMs / execMs / termQueries / dfQueries / hydratedCandidates / snippetChars` 诊断。
- **抽取与同步一致性**：工具 `state.output` 入库；`input.content` 不再全局排除，仅排除 `write.input.content`；part 行无正文时回退内联正文，part 有正文仍优先；part 水位变化但消息行指纹未变时按 part 时间戳补抽相关消息，part 删除/数量减少保守重抽，完成写入后才提交新水位。
- **缓存代次与跨进程写协议**：成功增量同步/重建递增 `meta.index_revision`，`segment_meta` 内存缓存按 revision 重新加载，智能结果缓存键加入 revision，结束时代次变化不写缓存；新增 `lib/lock.mjs`，同步/重建、worker 摘要写入与 `scripts/backfill-summary.mjs` 共用带 owner token 的锁，存活 PID 不因超时被抢锁，重建读取旧摘要失败时中止并保留旧索引，WAL/SHM 先改名退役再清理，sidecar 关停时对隔离同步子进程 SIGTERM→SIGKILL 并等待退出。
- **有界消息邻域扩段**：`expandSmartCandidates` 保留锚点片段，并附带同消息其他片段、前一条用户提问与后一条助手结论（带角色与时间），每条仍 ≤1200 字；相邻消息查询用 `substr` 限制读取长度，不读取整段会话。
- **精读会话配额与排序**：`selectSmartFinalists` 按宽召回会话置信顺序分配名额（前 2 个会话各最多 4 条、随后 4 个会话各 2 条、其余 1 条），会话内按时间/角色排序；精筛 prompt 增加会话编号与分组说明。
- **实际命中组/词输出**：sidecar 召回返回 `hitTerms` 与 `hitGroups`（只统计真正进入最终候选的分组与词，含零命中拆分派生词）；`smartSearch` RPC 输出新增 `hitTerms` / `hitGroups`，GUI 显示「实际命中」并将实际命中词纳入列表/详情高亮。
- **分阶段指标**：`executeSmartSearch` 支持 `onStage` 回调输出 `broad / finalists / expanded / included / picks / plannerPromptChars / finePromptChars / degraded`；server 插件在 `OC_ALLSEARCH_VERBOSE=1` 时打印 `smartStage` 日志，便于复跑评测。

### 变更

- `lib/index-db.mjs`：`smartCandidates` 单组候选上限由 64 统一到 96；分组与单组召回均延后到最终候选再读正文（保留派生词 excerpt 定位）；零命中拆分派生词参与命中词输出与高亮。
- `plugin/smart.ts`：索引 revision 纳入缓存键与写回校验；新增请求级 `localDateString` 供猜词与精筛共用；精筛解析移除 `segmentId` 序号别名；扩段失败保留降级原因并继续用短候选执行精筛；扩段调用会收到实际命中词（优先于计划词用于定位）。
- `plugin/index.ts`：`smartSearch` 接入 sidecar `revision` 校验与 30 秒智能调用超时；扩段透传 `includeReasoning` / `includeTools`；`OC_ALLSEARCH_VERBOSE=1` 输出分阶段指标。
- `plugin/worker.mjs`：`smartExpand` 透传扩段上下文过滤与统计；同步/摘要/重建路径统一使用写锁与退出清理。

### 修复

- sidecar 单请求超时不再误杀共享进程；审计发现的分组重复计数、未选中候选提前读正文等性能问题修复。
- base-only / 单组召回路径不再在 64 条处截断，与分组路径统一 96 条。
- 派生词命中不再因只用原始查询词定位而丢失 snippet 位置与高亮。
- 扩段失败不再直接跳过第 2 次精筛；降级原因仍保留在结果说明中。
- 模型若把 `segmentId` 当 1-based 序号返回会被拒绝，不再把片段 id 映射到错误候选。
- 猜词与精筛的「当前日期」改为请求开始时计算的本地日期，避免 UTC 日界线导致两阶段不一致。
- 修复抽取缺字段、part-only 同步漏索引、索引换代缓存陈旧、后台同步与在途搜索缓存竞态、跨进程写锁误抢与重建失败丢失旧索引等问题。

### 测试

- 合并覆盖：sidecar 超时隔离/挂死看门狗、分组词项去重与最终候选 hydrate、同步锁/外部增量刷新/摘要锁/重建摘要保护/回填换代、抽取与 part 水位、邻域扩段、会话配额与会话内排序、base-only 96 上限、派生词 excerpt/高亮/命中词、实际命中组/词透传、扩段失败继续精筛、`segmentId` 解析拒绝、请求级本地日期跨时区、分阶段指标回调与 GUI 展示/高亮；测试总数 **199**。

### 文档

- 中英 README、`docs/plan-smart-search.md`、`docs/plan-index-v3.md`、`AGENTS.md`（随机无命中验收词）同步新流程、RPC 输出字段、降级语义与诊断/指标说明。

## 1.5.0 — 2026-12-23

智能模糊搜索从「本地拆词 → 模型粗筛/补搜 → 模型精筛」升级为「模型猜词（查询理解）→ 本地索引校验与分组加权 RRF 宽召回 → 本地扩段 → 模型精筛」，保持单查询最多 2 次宿主模型调用，并保留猜词失败回退本地拆词的显式降级语义。

### 新增

- **模型猜词阶段（第 1 次模型调用，超时 20s）**：只发送用户查询与当前日期，要求严格 JSON
  `intent / must_guess / synonym_guess / alt_queries / hypothetical`（prompt ≤2,000 字符）；
  兼容 `must` / `synonyms` / `rewrites` 别名，限制数量与长度；失败、超时或非法 JSON 时回退本地拆词并标
  `degraded=true`，仍继续后续召回与精筛。
- **索引级猜词校验**：sidecar 对扩展词确定性去重、丢弃与原查询重复词，按索引查询 `df` 丢弃 0 命中词与
  命中片段超过索引总量 2% 的泛词；`base` 锚点词不参与过滤。新增 `lib/index-db.mjs::smartGroupedCandidates`
  与 worker `smartCandidates` 分组入口；扩展词全部被过滤时自动退回普通 base 召回。
- **分组加权 RRF 宽召回**：`base` 权重 2.0、`must_guess` 0.9、`synonym_guess` 0.8、`alt_queries` 0.65
  （多条均摊）、`hypothetical` 0.45；每组最多取 24 条，按组权重 × RRF(k=60) 融合为 ≤96 条短片段
  （≤200 字），融合后每会话最多 4 条；保留 1–2 字短词索引、0 命中词拆分兜底、类型/时间过滤。
- **扩段与精筛升级（第 2 次模型调用，超时 45s）**：`smartExpand` 只读前 24 条并截取 ≤1200 字正文；
  精筛 prompt 携带猜词意图/高置信词/同义词/关键词改写与扩展片段，≤36,000 字符，单查询累计 ≤45,000 字符，
  返回 ≤20 条结果与 ≤24 字理由；`rewritten` 展示模型关键词改写；完整未降级结果沿用 5 分钟 TTL LRU 缓存。
- **压力验证**：使用 9 道固定自然语言题（`B01–B05/B07/B09/B11/B12`）与干净只读索引快照，完整链路
  （`executeSmartSearch` + 生产分组召回/扩段）连续 5 轮共 45 次冷查询：45/45 正常返回、0 失败，
  6/45 显式降级（5 次猜词 20s 超时回退本地拆词、1 次精筛 45s 超时降级本地候选）；候选精确召回 25/45、
  目标会话召回 45/45；最终目标片段 Top1 9/45、Top3 17/45，目标会话 Top1 27/45、Top3 39/45；
  端到端中位 26.1s、P90 45.4s、最大 60.4s；每查询平均 2.0 次模型调用，prompt 中位 31,208 字符。

### 变更

- `plugin/smart.ts`：移除粗筛/补搜解析与编排，新增 `buildPlannerPrompt`、`parsePlannerResponse`、
  `buildPlannedSearchPlan`；常量更新为 96 候选、每组 24、融合后每会话 4、24 条×1200 字、猜词 2k/精筛 36k/总计 45k。
- `plugin/index.ts`：`smartSearch` 改为向 sidecar 转发分组召回（`groups` / `groupCap` / `sessionCap` /
  `commonRatio`），扩段 `maxChars` 提升到 1200。
- `plugin/worker.mjs`：`smartCandidates` 支持 `groups` 分组校验与融合路径，兼容原 `terms+lanes` 调用；
  `smartExpand` 支持 ≤24 条与 ≤1200 字。
- 文档与中英 README、`docs/plan-smart-search.md`、`AGENTS.md` 同步新链路与预算；版本号 bump 至 `1.5.0`
  （`package.json`、`plugin/package.json`、`plugin/gui/plugin.toml`）；测试 176 项。

## 1.4.0 — 2026-12-23

项目更名为 **OpenCode AllSearch**，新增可选的大模型智能模糊搜索，并完成品牌、文档与 npm 包规范化。检索逻辑、索引 schema、片段格式与默认精确搜索路径未变。

### 新增

- **大模型模糊搜索（GUI「智能模糊」模式，默认关闭）**：在搜索浮层筛选行增加独立的
  `ui.segmented`「精确 / 智能模糊」开关；默认仍走原精确 `search`，RPC/排序/结果不变，
  TUI/CLI 不受影响。开启后采用最多两次模型调用「本地确定性拆词 → 本地多 lane 宽召回 →
  模型粗筛/补搜 → 本地扩段 → 模型精筛」：
  - 本地拆词：`plugin/smart.ts` 从自然语言查询提取英文/代码标识、数字与中文分词，过滤虚词去重，
    最多 16 词（前 8 个主词 lane 权重 1，其余备选 lane 权重 0.75），不调用模型；`rewritten` 恒为空数组；
  - 本地宽召回：`smartCandidates` 按主/备选词多 lane OR 查询，lane 权重 × 词 IDF × 词内 RRF 融合；
    每会话默认 2 条（不足放宽到 4 条）、0 命中词拆分兜底、最多 64 条候选（每段 ≤200 字），
    类型/时间过滤下推到 SQL `LIMIT` 之前；不新增 schema/索引字段；
  - 粗筛/补搜/扩段/精筛：候选 >16 时模型粗筛只回编号 `ids` + 最多 4 个补搜短词 `missing`
    （prompt ≤22,000 字符、超时 35s），本地补搜最多 8 条并扩为 ≤16 条 × ≤900 字正文（`smartExpand`）；
    模型精筛返回最多 20 条与 ≤24 字短理由（prompt ≤18,000 字符、超时 25s）；单查询累计 prompt
    ≤45,000 字符、最多 2 次模型调用，候选 ≤16 时跳过粗筛只做 1 次精筛；
  - 高亮改用本地检索词而非整句查询，浮层展示「检索词」、实际模型与降级/空结果原因；
    粗筛/补搜/扩段/精筛失败、超时或非法 JSON → `degraded=true` 返回本地候选并明确标注；
    模型不可用 → `model_unavailable`；索引未就绪/损坏 → `not_ready` / `index_error`；
    完整未降级结果使用 5 分钟 LLM 缓存，事件同步成功后清空缓存。
- **模型选择（官方 API）**：优先级为插件设置固定覆盖 > 当前会话 `Composer.Model()` >
  服务端 `ctx.model.default()`；只继承 provider/model id，不继承 reasoning 档位；不静默换模型。
  Settings › Plugins 新增 `ctx.AddSetting` 设置项 + `ui.select`，与浮层模型下拉共用
  `smart-model` 全局 Store（`plugin/gui/plugin.toml` 新增 `[[stores]]`），`Models.Changed` /
  `Store.Changed` 刷新；切换模型自动重跑当前查询。
- RPC 契约新增独立 `smartSearch`（`plugin/rpc.ts` 严格 schema，错误类型
  `model_unavailable`/`llm_failed`/`not_ready`/`index_error`）；server 编排逻辑拆入纯模块
  `plugin/smart.ts` 便于单测；`plugin/worker.mjs` 新增 `smartCandidates` 与 `smartExpand` 处理并纳入搜索串行队列。
- 测试新增 `tests/smart-search.test.mjs`、`tests/smart-candidates.test.mjs`、
  `tests/smart-gui-model.test.mjs`、`tests/smart-server-plugin.test.mjs`，并扩充
  `tests/gui-runtime.test.mjs` 覆盖精确模式隔离、模型跟随/固定/默认回退、设置与浮层同步、
  本地检索词高亮、降级/空结果/错误重试、模式切换丢弃在途旧响应、手动 Enter/搜索按钮提交、
  server RPC 胶水与 worker `--serve` 分发；合并审计回归后测试总数为 **174**。

### 变更

- `plugin/gui/init.ts` / `model.ts` / `types.ts` / `view-overlay.ts` / `view-detail.ts`：
  增加搜索模式状态、智能模式手动提交（Enter/「搜索」按钮，输入停顿不自动发请求）、序号丢弃过期响应、
  检索词/模型/降级态、模型栏与智能元信息行高度估算；精确模式保持 120ms 防抖与 35s RPC 超时，
  `smartSearch` 130s；会话顶部入口改为 `AddSlot session.header`（`glasses` 图标 +「全文」按钮）。
- `lib/index-db.mjs` 新增/增强 `smartCandidates`（多 lane RRF + IDF、候选不足时单会话上限放宽 2→4、
  零命中词拆分兜底、64 条宽召回/200 字短片段）与 `expandSmartCandidates`（≤900 字精读窗口）；
  `searchSegments` 等精确路径未改动。
- `AGENTS.md` 红线按任务确认修订：默认离线、仅显式智能模糊可发查询与有限候选给宿主模型；
  禁止全库上传/本地向量推理/日志密钥泄露，保留原有只读、不改全局配置、不新增运行时依赖红线。

### 修复（全量代码审计）

- **增量同步水位崩溃一致性**：先写消息/片段，最后再提交会话水位与源库指纹；中途 SIGTERM/异常不再导致会话被误判为已同步而永久漏消息。
- **同步并发与索引换代**：同步/重建加跨进程锁并避免主 worker 与隔离子进程同时写 `.new`；重建临时文件带进程/时间后缀；`getIndex` 记录 inode 身份，换代后旧句柄会在节流检查前被关闭重开；隔离同步成功/失败都会刷新元数据缓存；关停时终止并等待隔离子进程。
- **重建分页与校验**：按 `(COALESCE(seq,0), id)` 复合游标分页，修复 `seq=0` 死循环与重复 seq 漏行；校验只统计挂在 `session_v2` 下的消息，孤儿行不再导致重建永久失败。
- **sidecar 健壮性**：旧子进程的 `close/error` 不再清空新子进程的 pending；旧 stdout/stderr 不再污染新缓冲区；超时按实际超时值报错并先 SIGTERM 宽限再 SIGKILL。
- **智能模糊硬上限与分页**：粗筛/精筛提示词在函数内部封死 22,000/18,000 字符与 64/16 条候选上限，首条也参与预算检查；`offset ≥ 20` 显式说明结果范围；事件同步成功后清空智能模糊结果缓存。
- **CLI 与抽取**：`bin/oc-allsearch` 复用索引核心抽取口径（优先 `session_part` 行、支持顶层 `text`、排除规则一致），修复用户消息被误标工具导致 `--no-tools` 隐藏；`--json` 无命中返回退出码 1；`extract.mjs` 仅把真正的 `base64` data URI 整串丢弃，普通 `data:` 开头正文保留；part 路径仅对 assistant 且非纯控制 part 计 gap。
- **短词召回**：`smartCandidates` 把类型/时间过滤下推到 SQL `LIMIT` 之前，短词按时间倒序取候选；精确短词 `shortFtsCandidates` 同样把过滤与 `LIMIT` 下推 SQL，避免高频短词全量拉 rowid。
- **同步/重建补充**：重建索引保留已回填的 `summary` 摘要并清理已删除会话摘要；`backfill-summary` 的 `source_hash` 纳入项目/标题/工具调用，`--dry-run` 改为只读打开；sidecar 热重载通过 worker 文件签名自动重建旧进程，旧子进程输出与 pending 完全隔离；智能搜索设置页下拉不再丢锚点、侧栏布局不再丢失搜索入口。
- **旧索引状态**：`indexStatus` 在缺 `gap` 列的旧索引（v1–v4）上不再报 `no such column: gap`。
- **GUI/TUI 交互与长文本**：TUI 新搜索立即清空旧结果/旧选中/旧预览并作废在途与防抖请求；清空查询不再被旧响应回写；预览切换命中不再串摘要/原文；回放分页/展开错误显式显示；初始回放失败可 `Ctrl+J` 重试；打开会话失败不再伪装成搜索错误；TUI 搜索传 `snippetLimit=10`；GUI 回放不再拦截 ↑/↓ 方向键；预览展开与回放文本分页/超长行截断并缓存折行结果；焦点重试会正确 `SelectAll`；重新打开浮层不再销毁正在查看的回放；窄卡片智能模型下拉自适应宽度；palette-search 尊重调用方较小 `limit`。
- **回归测试**：新增普通 `data:` 正文、粗筛/精筛硬上限、`smartCandidates` 时间段/超过 500 候选、TUI 超长单行预览截断、offset 越界说明、重建保留摘要等回归，测试总数为 **174**。

### 文档

- 中英双语 README 覆盖智能模糊使用方式、模型选择、预算/失败语义、检索分层与 RPC 说明；
  新增 `docs/plan-smart-search.md` 记录架构、预算、探针与验收清单。

### 更名与规范化

- **统一更名为 `allsearch`**：GitHub 仓库 `DoubleRow/opencode-allsearch`、npm/package 名称
  `opencode-allsearch`、插件 id `opencode-allsearch`、RPC id `opencode-allsearch`、CLI
  `bin/oc-allsearch`（`.mjs`）、环境变量 `OC_ALLSEARCH_*`、索引目录
  `~/.local/share/opencode-allsearch/index.db`（旧 `opencode-oc-search` 目录不再使用，可删除并
  自动重建）。
- **中英双语规范化文档**：`README.md` 为完整中文主页（首要语言），`README.en.md` 为可选英文页；
  保留 `README.zh-CN.md` 作为旧链接跳转。两份主页统一结构（Badges / Demo / Why /
  Human-first UI / Smart fuzzy search / Features / Install / GUI / TUI / Architecture / CLI /
  Development / Limitations / Changelog / License），突出以人为本的界面交互与高效率大模型模糊搜索。
- **npm 发布准备**：根 `package.json` 补齐 `exports`（server / rpc / tui / gui-experimental）、
  `bin`、`files`（含 `plugin/` 与 `lib/`）、`peerDependencies`、`repository`/`homepage`/`bugs`、
  `engines`、`publishConfig` 与 `keywords`，支持 `npm pack --dry-run` 与 `opencode plugin add
  opencode-allsearch@1.4.0` 安装；`package.json` 与 `plugin/package.json` 版本 1.4.0。
- 依赖保持 1.3.1 对齐结果：`@opencode/{plugin,client,theme}` 2.6.7、`@opentui/*` 0.9.18、
  `effect` 4.1.0、`solid-js` 1.9.18；插件契约保持 contract 1.22。

### 说明

- 智能模糊所用 API（`ctx.experimental.generate.text`、`ctx.model.default()`、GUI
  `Composer.Model()`、`Models.List()`、`Store.Value()`、`ctx.AddSetting`、`ui.select`、
  `ui.segmented`）均在 contract 1.22 内，宿主为 OpenCode v2.6.7。
- Desktop 真机运行时【待复验】：本次改名同时修改 `plugin/gui/plugin.toml`（id/name/version 与
  `smart-model` Store），需在 Desktop 重新确认信任并完全退出重启；两段式链路已用 mock/纯逻辑
  测试验证，真机探针步骤见 `docs/plan-smart-search.md`。

## 1.3.1 — 2026-12-22

版本维护，无功能变更：对齐 OpenCode 2.6.7。检索逻辑、排序、索引、片段格式与 GUI 行为一律未变。

### 变更

- `@opencode/{plugin,client,theme}` 2.6.6 → **2.6.7**（对齐宿主 `opencode v2.6.7`；
  2.6.6 → 2.6.7 无 API 破坏，仅插件契约 1.22 → 1.23，新增音视频播放速率 / 音频位置控制，
  本项目未使用）；`plugin/package.json` peer `@opencode/plugin` 同步 2.6.7；`@opentui/*`
  维持 0.9.18、`effect` 4.1.0、`solid-js` 1.9.18，运行时不新增依赖。
- `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 追加 2.6.7 系列包。
- `plugin/gui/plugin.toml` 保持 `contract = "1.22"`：1.x 大版本兼容，宿主较新时不告警；
  且不改 `plugin/gui/*` 文件，桌面端无需重新确认信任。
- 文档同步：README（中英文版本号与依赖版本）、`docs/plan-gui-psychoscript.md`；
  `tests/gui-psychoscript.test.mjs` 的版本断言同步 1.3.1。

## 1.3.0 — 2026-12-21

恢复 Desktop GUI：用 OpenCode 2.6 Psychoscript（contract 1.22）重写，替代 1.2.5 退役的旧
SolidJS GUI。检索逻辑、索引、排序、片段格式未变。

### 新增

- `plugin/gui/plugin.toml`（`id = "opencode-allsearch"`、`contract = "1.22"`、
  `entry = "init.ts"`、`capabilities = ["server-rpc"]`）、`init.ts`（控制器）、`model.ts`
  （纯逻辑）、`types.ts` 与 `view-shared.ts` / `view-overlay.ts` / `view-stream.ts` /
  `view-detail.ts` 渲染模块；`plugin/package.json` 的 `./gui-experimental` 指向
  `./gui/plugin.toml`，根 `package.json` 新增 `typecheck:gui`。
- **入口**：标题栏右侧蓝色放大镜图标按钮（`AddTitlebarItem`，`alwaysInTitlebar`；
  宿主渲染为纯图标，悬停提示「全文检索（Ctrl/Cmd+Shift+G）」）、命令面板
  「全文检索：搜索全部会话」（`mod+shift+g`）与「状态与自检」命令。
- **非模态搜索浮层**：`window.overlay` 插槽 + `ui.*` 语义 token（无 CSS 注入）；
  `ui.field` 输入（120ms 防抖调用 `search`，序号丢弃过期响应）、
  `ui.segmented` 类型筛选（全部 / 回答 / 工具 / 思考 / 提问）、`ui.virtualList` 结果列表、
  `↑↓` / 悬停选择（120ms 防抖预览）、`Esc` / 点击遮罩关闭，loading / error / empty 三态显式。
- **详情面板**（`AddPanel "detail"`）：项目 / 时间 / 类型、标题、查询徽标、摘要
  （`LLM > 记忆 > 自动`）、原文默认 20 行可展开、命中高亮、上一条 / 下一条、
  `System.CopyText` 复制原文、`Tabs.Open` 打开会话；摘要与原文各有加载/错误/重试态。
- **只读回放**：`stream` 分页 40 条、加载更早/加载更后、锚点命中、思考默认收起、
  单条 2000 字截断可展开全文（展开后按 120 段分页、超长行每 2000 字分块），返回预览。
- RPC 通过 `Server.RpcAsync("opencode-allsearch", method, input, { timeout })` 调用并解包
  `{ output }`（成功）与 `RpcError`（错误，展示到界面，不伪装空结果）；GUI 统一 35 秒
  超时（sidecar 单次上限 30 秒先返回真实超时原因）。
- 新增 `tests/gui-psychoscript.test.mjs` 9 项（清单/导出约束、筛选与步进、selection、
  折叠/截断/高亮/标签、回放分页合并、消息分组/主角色、浮层几何避让与筛选换行、
  长文本分页分块）与 `tests/gui-runtime.test.mjs` 6 项（宿主模拟下的浮层/预览/两段式
  Enter、详情缓存与窄栏、分页失败重试与锚点、过期结果/回调与关闭取消、悬停/键盘滚动分离），
  以及 `tests/index-db.test.mjs` 复合索引补建/查询计划、短词索引同步/迁移与 `snippetLimit`，
  测试总数 118 → **135**。

### 修复

- 按旧 GUI 交互重写 Psychoscript GUI：浮层卡片按右侧详情栏宽度避让、遮罩让出详情栏
  （可点击/滚动面板，点浮层外关闭）、悬停/键盘选中 120ms 防抖预览、`↑↓` 到首尾停住。
- 结果点击 / `Enter` 恢复两段式：第一次在右侧展开只读回放并在命中处锚定，同一条再次
  `Enter` / 点击才打开会话标签并关闭浮层；未选中会话（首页）直接打开；从详情面板/回放
  打开会话同样关闭浮层并清空旧选中。
- 新搜索立即清空旧结果与旧预览，加载期 `Enter`/点击不可操作旧命中；延迟选中回调按
  `query/filter/hostId/segmentId` 与递增序号校验；关闭浮层取消防抖/使在途响应失效，
  重开时不会卡在 loading。
- 详情栏：摘要改为会话级 Map 缓存（同会话切换/切回不重复请求），换会话显示自己的加载态
  而非旧会话摘要；原文同会话切换保留淡化过渡、换会话不显示旧内容；输入框聚焦用有界
  重试（20/60/140ms）并在面板打开/筛选后恢复，卡片与面板支持 `Enter`/`Esc`/方向键。
- 结果列表：键盘导航与悬停分离，`scrollToIndex` 仅由键盘/新搜索/筛选驱动，悬停不清空
  或抖动列表；`ui.virtualList` 用 `version` + `rowVersions` 只重建受影响行，浮层 Memo
  版本不再随预览摘要/原文加载变化。
- 浮层几何：卡片顶部与 chrome 高度按窗口/卡片宽度是否触发筛选换行计算；右侧面板展开、
  收起、拖宽由 150ms 轻量轮询发现签名变化后重算（替代单次 360ms 假设）。
- 只读回放：按消息分组渲染（不再逐片段平铺或暴露内部片段 id），用户/助手/思考/工具/
  系统分样式；命中本身是思考片段时自动展开；加载更早后按新增块数平移阅读锚点并合并；
  分页失败与初始失败分开，面板内显式报错且重试只重放失败页；展开全文分页渲染避免单行
  生成海量节点。
- 窄详情栏 / 移动端抽屉（`PanelProps.width`/`placement`）自适应：隐藏次要提示、项目与
  时间纵向排列、按钮栏与回放顶栏允许换行。
- 修正旧实现中用 `ui.box` 叠放多行内容导致文字重叠的问题，统一垂直用 `ui.col`、
  水平用 `ui.row`、`ui.box` 只用于分层/绝对定位。
- 修复冷盘下 1–2 字查询「不出结果」：原 LIKE 全表扫描 324MB 索引需 4–25 秒并阻塞
  sidecar 30 秒被杀；新增短词 FTS 索引（schema v7：`segment_short_fts` 隔字符 trigram +
  `segment_meta` 窄元数据表与内存缓存，触发器随增删改同步，旧索引写打开自动迁移/回填），
  候选只查 FTS + 内存元数据，首屏仅补 10 条正文 snippet（`snippetLimit`，其余选中由详情
  read 补，列表显示「选中查看命中上下文」）；同步改独立子进程执行并在批间 yield、搜索
  触发同步延迟 1 秒且每次查询重排，检索/预览不再被后台同步或实时 FTS 冷读阻塞。
- 修复真机冷盘下详情预览超时失败：摘要取首尾片段查询缺 `(session_id, kind, ts, id)`
  复合索引，SQLite 按 `segment_kind` 全扫并临时排序，冷盘同步阻塞 sidecar 超过 10 秒，
  导致摘要与随后原文请求一起超时；`lib/index-db.mjs` 增加 `segment_session_kind_ts`
  （旧索引写打开自动补建，无需重建），GUI 原 10 秒摘要/原文与 20 秒搜索超时统一放宽为
  35 秒（sidecar 30 秒先返回真实原因）。

### 变更

- `@opencode/{plugin,client,theme}` 2.6.4 → **2.6.6**（对齐宿主 `opencode v2.6.6`；
  2.6.4 → 2.6.6 无 API 破坏，GUI contract 仍为 1.22）；`plugin/package.json` peer
  `@opencode/plugin` 同步 2.6.6；`@opentui/*` 维持 0.9.18、`effect` 4.1.0、`solid-js` 1.9.18，
  运行时不新增依赖；`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 追加 2.6.6 系列包。
- `plugin/package.json` 增加 `files`（含 `gui`）并暴露 Psychoscript GUI；Psychoscript GUI
  按 `init.ts`（控制器）/ `view-*.ts`（渲染）/ `model.ts`（纯逻辑）拆分，仍零构建。

### 文档

- 新增 `docs/plan-gui-psychoscript.md`（M0 结论、结构、API/信封、验收门禁与待人工验收项）；
  README 更新 GUI 章节、交互口径、安装/信任说明、目录与开发命令。

### 说明

- 自动化门禁（`typecheck` / `typecheck:gui` / `lint` / `test` 135）通过；桌面端加载后的
  信任弹窗与真机交互验收已在 OpenCode 2.6.6 Desktop 由用户确认。改动 `plugin/gui/*`
  会改变文件修订号，需要重新确认信任并**完全退出重启 Desktop**（仅点 Reload 可能只保存
  信任记录而不加载新窗口实例）。

## 1.2.5 — 2026-12-19

兼容性维护：对齐 OpenCode 2.6.4，退役 2.6.x 已不再加载的旧 Electron/SolidJS Desktop GUI。
检索逻辑、排序、片段格式未变。

### 变更

- `@opencode/{plugin,client,theme}` 2.5.1 → **2.6.4**（对齐本机宿主 `opencode v2.6.4`；
  plugin@2.6.4 的 peer 精确要求 theme 2.6.4）。
- `@opentui/{core,solid}` 0.9.13 → **0.9.18**（宿主 2.6.0 起升级，plugin@2.6.4 的
  devDependencies 官方配对即 0.9.18）。
- `effect` 维持 **4.1.0**（plugin 依赖与 client peer 精确锁定）；`solid-js` 维持 **1.9.18**。
- 根 `package.json` 删除仅旧 GUI 构建使用的 `build:gui` / `dev:gui` 脚本与
  `electron` / `vite` / `vite-plugin-solid` 开发依赖；`plugin/package.json` 删除
  `scripts.build:gui` 与 `./gui-experimental` 导出，`peerDependencies` 同步
  `@opencode/plugin` 2.6.4、`@opentui/*` `>=0.9.18`。

### 移除

- OpenCode 2.6.0 起 Desktop 改用 Rune / Psychoscript GUI，不再加载 legacy Electron
  `.cjs` GUI bundle（宿主会记 warning）；`@opencode/plugin@2.6.4` 也已移除 `dist/gui/`
  与 `./gui` 导出。旧 SolidJS GUI 源码（`gui.tsx` / `overlay.tsx` / `panel.tsx` /
  `stream.tsx` / `detail-parts.tsx` / `header-entry.tsx` / `vite.config.ts`）移入
  `legacy/gui-solid/` 留档，并从 `tsconfig.json` 排除；不再构建
  `plugin/dist/gui-experimental.cjs`。
- `plugin/` 保留 server RPC、TUI 与共享纯逻辑（`overlay-model.ts` / `panel-model.ts` /
  `stream-model.ts` / `shortcut.ts` / `palette-search.ts`）。

### 修复

- `lib/summary.mjs` 记忆摘要拉取改用 opencode-mem 3.1.1 的 `/api/v2/memories`
  （旧 `/api/memories` 路径已不匹配）；失败仍降级空 Map。

### 文档

- README 更新版本、安装与开发说明，明确 OpenCode 2.6.x 下 Desktop GUI 暂缺
  （计划 1.3.0 以 Psychoscript 重写恢复），TUI `/as` 与 CLI 正常；测试数更新为 118。

## 1.2.4 — 2026-12-18

性能修复：搜索响应不再等待后台同步，并收敛重复 sidecar。检索逻辑、排序、片段格式未变。

### 修复

- **搜索不再被同步阻塞**：常驻 sidecar（`--serve`）遇到过期索引时先按现有数据应答，
  同步排到响应之后后台执行；CLI 单次命令保留「先同步再查」，脚本验收拿到最新结果。
- **取消排队中的旧查询**：GUI 浮层与 TUI 搜索传入 `AbortSignal`；sidecar 转发 `cancel`，
  worker 搜索串行排队并跳过尚未开始的已取消请求（已进入 SQLite 的查询无法中断）。
- **多 location 共用 sidecar**：宿主按项目 location 多次加载插件，原来每个实例各起一个
  `worker.mjs --serve`；现改为进程内引用计数共享同一 worker，最后一个引用释放后空闲
  5 分钟回收（`OC_ALLSEARCH_SIDECAR_IDLE_MS` 可调）。
- **事件订阅显式传 `types`**：只订阅 `session.execution.succeeded` / `session.idle` /
  `session.created` / `session.deleted`，不再接收全部事件流。
- 新增 5 项回归测试（后台同步、CLI 兼容、队列取消、共享引用与空闲回收）。

### 说明

- 本版本为止血：1–2 字查询仍走 LIKE 全表扫描，冷盘慢的问题留待下一阶段二元组索引解决。
- 同一 OpenCode 服务进程内共享一个 sidecar；多个独立 server 进程仍各有一个。

## 1.2.3 — 2026-12-10

版本维护，无功能变更：仅 SDK 版本对齐。检索逻辑、排序、片段格式一律未变。

### 变更

- `@opencode/{plugin,client,theme}` 2.4.6 → **2.5.1**（对齐本机宿主 `opencode v2.5.1`；
  plugin@2.5.1 的 peer 精确要求 theme 2.5.1）。实查 plugin dist 2.4.6 → 2.5.1 无任何运行时变化，
  类型面只有 `gui/icon-name.d.ts` 的图标目录增量（新增 `bolt` / `star` / `star-filled`）。
- `@opentui/{core,solid}` 维持 **0.9.13**（plugin@2.5.1 的 devDependencies 仍为 0.9.13）。
- `effect` 维持 **4.1.0**（plugin 依赖与 client peer 精确锁定，npm 上的 4.2.1 不跟）。

### 文档

- 记录宿主 2.5.x 的行为要点：`plugin.use` 策略改为按 npm 实际安装源校验
  （Git/URL 来源需显式放行）；本项目的插件以本地路径加载，不受影响。
- 记录 revert 语义调整（2.5.1 #68219：回退按被回退消息的位置截断）——索引删除逻辑已覆盖，
  P2 事件层测试需补一条 revert 用例。

## 1.2.2 — 2026-12-08

版本维护，无功能变更：仅 SDK 版本对齐与文档补注。检索逻辑、排序、片段格式一律未变。

### 变更

- `@opencode/{plugin,client,theme}` 2.4.5 → **2.4.6**（对齐本机宿主 `opencode v2.4.6`；
  plugin@2.4.6 的 peer 精确要求 theme 2.4.6）。用到的 `Plugin.define`、`ctx.rpc.register`、
  `@opencode/plugin/gui`、`tui/context` 均未破坏。
- `@opentui/{core,solid}` 维持 **0.9.13**：plugin@2.4.6 的 devDependencies 仍是 0.9.13，
  无需变动。
- `effect` 维持 **4.1.0**：plugin 依赖与 client peer 都精确锁定 4.1.0，不跟随 npm 上的 4.2.1。

### 文档

- `docs/plan-index-v3.md` 新增「P2 事件层约束（2.4.6 定稿）」：事件订阅显式传 `types`、
  `session.idle` 的 `background` 反向判断、30 秒硬上限兜底。

## 1.2.1 — 2026-12-06

版本维护，无功能变更：仅依赖版本对齐与文档修正。检索逻辑、排序、片段格式一律未变。

### 变更

- `@opencode/{client,plugin,theme}` 2.4.2 → **2.4.5**（对齐本机宿主 `opencode v2.4.5`；
  plugin@2.4.5 的 peer 精确要求 theme 2.4.5）。用到的 `Plugin.define`、`ctx.rpc.register`、
  gui 类型与 `tui/context` 的 `Context`/`Route` 均未破坏。
- `@opentui/{core,solid}` 0.9.9 → **0.9.13**（plugin@2.4.5 devDependencies 的官方配对）。
- `effect` 维持 **4.1.0**：plugin 依赖与 client peer 都精确锁定 4.1.0，不跟随 npm 上的 4.2.0。

### 文档

- 修正 README 安装写法：本项目未发布到 npm（`npm view` 404），删去错误的
  `opencode-allsearch@^1.1.2` 区间写法与 #64764 自动更新说明（该机制只对 npm/Git 来源
  生效），改为本地路径加载 + `git pull` 更新说明。

## 1.2.0 — 2026-11-30

同步模型从「被动补抓」升级为「事件驱动」，并把抽取空洞变成可查、可解释的存量数据。
检索逻辑、排序与片段格式一律未变。

### 新增

- **事件驱动增量同步（P2）**：插件通过 `ctx.event.subscribe` 订阅
  `session.execution.succeeded` / `session.idle` / `session.created` / `session.deleted`，
  去抖 2 s 后调用 worker 的 `sync`。每轮回复结束即入库，首搜不再等补抓；
  重复调用由 L0 源库指纹门吸收（约 1 ms）。CLI 无事件源，仍按 10 s 间隔查询前补同步。
- **空洞可观测（schema v5）**：`message` 新增 `gap` 列，`status` 分别报告
  「存量空洞」与「上次同步新增」，并持久化最近 50 条样本（id / 会话 / 类型 / 原因）。
  原因三档：`empty-assistant`（无正文无 part，设计内）、`empty-parts`（part 文本全空，
  模型合法空输出）、`unknown-part`（出现未知 part 类型，**格式变化哨兵**，CLI 红色警告）。
  v4 索引写打开时原地迁移并重建一次补齐存量标记。

### 修复

- **回放顺序错乱**：会话流水此前按片段 id 排序当时间序，增量重抽会换片段 id 导致
  乱序（现役索引实测 333/20,987 片段错位）。后端改为按 `(time_created, seq, id)` 排序，
  前端分页合并（GUI/TUI 共用的 `mergeItems`）改为 `(ts, id)`；锚点定位同口径。
- **1–2 字查询召回损失**：LIKE 候选此前按时间倒序截断，老会话被系统性挤出
  （实测「会话」1668 命中只剩 200）。改为 id 升序候选，老片段不再丢失。
- **重建时 segment id 冲突**：增量落库按「变更顺序」分配的旧 id 与重建的会话顺序不一致，
  新片段自增 id 可能先占用旧 id 再撞 UNIQUE。重建前把 `sqlite_sequence` 预推到旧 id 上界；
  重建仍沿用旧 id，检索结果逐字节不变。
- **重建未写 part 水位**：重建现在同时写 `part_count` / `part_max_updated`，避免重建后
  首轮增量把所有会话误判为变化。
- **Sidecar 健壮性**：单请求超时分级（sync 5 分钟，其余 30s），大积压重建不再被反复
  SIGKILL；`failAll` 按子进程分代，旧进程退出不再误杀新进程上的在途请求；serve 改为
  按 id 乱序并发应答，同步批间让出事件循环（实测 19.8s 重建期间搜索 893ms 应答）；
  外部 CLI 重建换代后，常驻 sidecar 通过索引文件 inode 变化自动重开句柄；
  用户取消（signal abort）不再被伪装成索引故障。
- **palette 正文补丁**：`session.get` 与 `list` 同样解 `{ data }` 信封（否则标题缺真实
  会话名）；list/get 共用搜索超时信号；restore 无条件清补丁标记；裸 `catch` 失败留痕。
- **杂项**：rpc status schema 补齐 `gen`/`lastSyncMs`/`lastSyncSkipped`/`sourceSig`；
  自动摘要时间戳用 `max(会话时间, 当前时间)`，时钟回拨不再卡住摘要刷新；
  TUI 展开全文的 wrap 加 2 万行预算；`doRead` 补索引新鲜度检查。

### 性能

- `ensureFresh` 改为读内存水位，不再每次搜索打开源库统计 part 行。

## 1.1.2 — 2026-11-26

依赖对齐：SDK 2.3.0 → 2.4.2（宿主现运行 2.4.2）。无破坏性变更，
检索逻辑、索引行为与片段格式一律未变。

### 变更

- `@opencode/{client,plugin,theme}` 2.3.0 → **2.4.2**：plugin dist 运行时仅
  `promise/adapter.js` 变化（tool hook 语义，本插件未使用 hook）；GUI vite 运行时未变；
  类型为增量新增（如 `tui/context.d.ts` 的 `api.data.job.list`）。图标目录
  `IconName` 改名 `AppIconName`（本插件只传字符串字面量，不受影响）。
- `@opentui/{core,solid}` 0.8.4 → **0.9.9**：宿主 2.4.0 起 TUI 新设计默认开启，
  plugin 2.4.2 的 devDependencies 与 0.9.9 官方配对，跟宿主走。
- **`effect` 保持 4.1.0**：npm 已有 4.1.5，但 plugin / client 精确锁 4.1.0，
  不跟浮。

## 1.1.1 — 2026-11-26

修复：适配宿主 2.4.0 的 `session_part` 行式存储。检索逻辑、排序、片段格式一律未变。

### 修复

- **适配 `session_part` 行式存储**（宿主 2.4.0 起 assistant 消息正文改存 part 行，
  `content` 恒为空数组）：抽取改为双源——优先读 part 行（text → assistant、
  reasoning → reasoning、tool → tool），part 为空时回退原内联 `content` 路径，
  内联输出与旧实现逐字节一致。
- **水位五元组**：session 维度在 `count / max(seq) / max(time_updated)` 基础上新增
  `part_count / part_max_updated`，part 行流式落库（消息行 time_updated 随之推进）
  的会话能被 L1 识别并重抽。
- **gap 可观测**：content 与 part 均为空的消息计入 gap，`sync` 输出与 `status`
  新增 `partRows` / `gaps` 字段；gap > 0 时 CLI 输出黄色提示（可能是存储格式变化）。
- schema 升到 v4：`session` 新增 `part_count` / `part_max_updated`，写打开时原地迁移。

## 1.1.0 — 2026-11-19

索引架构 v3：把「每次同步扫全库」换成三级变更检测，并给写入加双模式。
检索逻辑、排序、片段格式一律未变。

### 新增

- **三级变更检测（L0/L1/L2/L3）**：源库文件指纹不变即返回；按会话聚合
  `count / max(seq) / max(time_updated)` 筛出变化的会话；只对变化会话逐条比对消息水位；
  只对真正变化的 id 读正文并重切片段。删除只比对变化会话的 id 集合。
- **双模式写入**：待处理改动 ≥ `2000`（`OC_ALLSEARCH_REBUILD_THRESHOLD` 可覆盖）、索引为空、
  或刚完成 schema 迁移时走重建——写 `<索引>.new`、校验计数、原子 `rename` 换代、`gen + 1`；
  失败则删半成品、保留旧索引。其余情况每批 500 条就地补丁。
- **`status` 新增字段**：`gen`、`lastSyncMs`、`lastSyncSkipped`、`sourceSig`；`sync` 输出区分
  「空转跳过 / 增量 / 重建」。

### 变更

- schema 升到 v3：`session` 新增 `seq_max` / `msg_count` / `last_msg_updated`，`message` 新增 `seq`。
  v1 / v2 索引在写打开时原地 `ALTER` 迁移（失败整体回滚并保留原版本），随后自动重建一次补齐水位。
  只读打开仍接受 v1 / v2，升级前后状态查询不中断。
- 重建按 `(message_id, ordinal)` 沿用旧片段 id：重建与迁移前后 `segmentId` 不变，
  GUI / TUI 里已打开的定位锚点不会失效。

### 性能

- 空转同步：**330–432 ms → 1 ms**（新进程读 meta）/ **0 ms**（进程内缓存，零查询）。
- 小增量：**≈47 ms/条 → 86 ms / 2 条、151 ms / 19 条**。
- 全量重建（19,000 段）：tmpfs **17.5 s**；机械盘 **18.7 s**（改动前同一份数据、同一版本代码为 55.8 s，
  重建临时库关闭回滚日志与 fsync 后追平）。

### 测试

- 新增 `tests/sync-v3.test.mjs` 7 项：空库建库、L0 跳过且不写、单会话增量、消息改写替换、
  消息/会话删除、阈值触发重建（并与增量路径逐字段比对）、v2 → v3 迁移（含片段 id 稳定）。
- 门禁 **97 项全绿**：`typecheck` 无输出、`lint` 0 告警、`test` 97 pass / 0 fail。

### 文档

- 新增 `docs/plan-index-v3.md`：三张闸门职责、双模式阈值与理由、schema v3 DDL、
  性能预算与实测、失效模式对策。

## 1.0.3 — 2026-11-16

对齐 OpenCode 2.3.0：SDK 类型依赖与连带 peer 升级，插件 API 无破坏性变更，本机宿主已是 2.3.0。

### 维护

- 类型依赖 `@opencode/client` / `@opencode/plugin` / `@opencode/theme` 由 2.2.7 升至 2.3.0。
- 连带升级 peer 链：`@opentui/core` / `@opentui/solid` 0.8.2 → 0.8.4（`plugin@2.3.0` 要求 `>=0.8.4`），
  `effect` 4.0.6 → 4.1.0（`client@2.3.0` 要求精确 `4.1.0`）；插件 `peerDependencies` 同步为
  `@opencode/plugin` `2.3.0`、`@opentui/*` `>=0.8.4`。
- 本插件依赖的三个入口 `Plugin.define`、`ctx.rpc.register`、`ctx.event.subscribe` 类型签名未变；
  `dist/gui/*.js` 与 2.2.7 逐字节一致，GUI 产物 `dist/gui-experimental.cjs` 保持 55.91 kB
  （sha256 `99a8ad4e…` 前后相同）。
- 2.2.7 → 2.3.0 的 API 变更为增量：会话请求消息增加只读 `metadata`、工具上下文新增 `cancel` 协作停止信号、
  OAuth `integration.submit` 透传粘贴的跳转 URL、图标集新增 `outline-maximize`；本项目均未接用，无需改代码。

### 测试

- 门禁保持 90 项全绿：`typecheck` 无输出、`lint` 0 告警、`test` 90 pass / 0 fail；`pnpm peers check` 无残留告警。

## 1.0.2 — 2026-11-12

对齐 OpenCode 2.2.7：类型依赖升级，插件 API 无破坏性变更，运行时行为不变。

### 维护

- 类型依赖 `@opencode/client` / `@opencode/plugin` / `@opencode/theme` 由 2.2.6 升至 2.2.7，
  插件 `peerDependencies` 同步；GUI 产物字节不变（`dist/gui-experimental.cjs` 55.91 kB）。
- 2.2.7 的插件 API 变更为纯新增：`experimental.model.resolve` hook（单次请求前可改写所用模型，
  用于 Copilot Auto 之类的路由模型），本项目未接用，类型与行为均未受影响。
- 2.2.7 已知运行时变化（不涉及本插件）：`rpc.call` / `artifact.*` / `integration.list` 等端点不再等待
  插件加载完成，插件提供的条目改为在加载完成后由 `*.updated` 事件补上。
- 桌面端侧栏标签新增 `⌘W` 关闭、`⌘⇧T` 重开、右键「关闭右侧标签」；本插件的详情栏按普通侧栏标签使用，
  无需改动。

### 测试

- 门禁保持 90 项全绿：`typecheck` 无输出、`lint` 0 告警、`test` 90 pass / 0 fail。

## 1.0.1 — 2026-11-10

一次代码审查 + 交互回归后的修复版本：CLI 输入校验与内存占用、索引就绪语义、RPC 超时、
GUI / TUI 的滚动跟随与回放宽度，以及首尾导航行为统一。

### 修复

- **CLI `oc-allsearch` 输入校验**：`--limit abc` / `--limit 0` / 选项缺值不再静默回退默认值，
  统一按用法错误退出（返回码 2），并补了对应测试。
- **索引就绪状态**：FTS 查询失败只在「查询被 trigram 拒绝」时降级 LIKE，磁盘 I/O、索引损坏改为向上抛错，
  不再伪装成空结果；sidecar 的「索引未就绪」改为结构化 `not_ready { reason }` 返回前端。
- **增量同步**：统一使用 `fingerprintOf` 生成消息指纹，消除 `plugin/worker.mjs` 与 `lib/extract.mjs`
  的两份口径，并注明仅凭时间戳/长度判断的局限。
- **RPC 超时**：单次调用 30s 未响应即终止 sidecar 并在下次调用时重建，避免请求永久悬挂。
- **GUI / TUI 竞态**：切换命中时立即作废在途的摘要 / 原文 / 展开请求；切换命中后旧全文不再写进新状态；
  已在本页再次 `/as <关键词>` 会真正执行新检索，而不是被忽略。
- **错误可见性**：复制原文、展开全文失败都会弹出错误提示，不再静默吞掉。
- **GUI 浮层列表滚动**：`↑↓` 切换结果时按选中行位置滚动列表，上下各留一个行高余量，选中项不再滚出可视区。
- **GUI 悬停抢选中**：行悬停改用 `onMouseMove`（滚动时行经过静止指针不再触发），自动滚动只服务键盘导航；
  重新打开浮层时把选中行滚回视野。
- **GUI 回放宽度自适应**：补齐 `min-width: 0` 链与 `overflow-wrap: anywhere`，回放正文 / 工具输出
  按详情栏宽度换行，不再被右侧裁掉。
- **GUI 回放滚动**：移除回放块的 `content-visibility`，避免换行后高度估算变化导致的滚动跳动；
  锚点定位只调整流列表自身 `scrollTop`，不再连带滚动外层容器。
- **TUI 列表滚动**：下移越界时窗口也留一行底部余量（与上移对称）；可视窗口改为从 `start + sel` 派生，
  终端变矮或结果变少时自动收敛，选中行不会再落到可见选框之外。
- **TUI 回放宽字符**：`displayWidth` 补齐 emoji（`U+1F000–1FAFF` 等）与零宽组合符的占位估算，
  回放换行宽度额外让出 1 格（`replayWidth`），避免行尾被终端裁掉。

### 变更

- **首尾导航不环回**：GUI 浮层 `stepIndex`、详情栏「上一条 / 下一条」、TUI `stepHits` 全部改为到边界停住，
  不再从最后一条跳回第一条。

### 性能

- **CLI 检索**：改为流式 `iterate()` 逐行读取，并把类型、会话、目录、日期条件下推到 SQL，
  避免全量载入 `session_message.data`（本机实测数百 MB）导致内存暴涨。
- **GUI 浮层测量**：去掉 600ms 常驻 `setInterval` 轮询，改为打开时补测 + `ResizeObserver` + 窗口 resize。

### 文档

- **AGENTS.md**：结构说明与实际文件对齐（`lib/summary.mjs`，同步与 RPC 协议内嵌于 `plugin/worker.mjs`）。
- **CHANGELOG.md**：合并重复的 `1.0.0` 段落，补齐本版本条目与发布约定。

### 测试

- 测试数 84 → 90：新增 CLI 参数校验（4 项）、指纹稳定性（1 项）、emoji/零宽宽度与滚动余量断言。

## 1.0.0 — 2026-11-05

首个同时提供 **Desktop GUI** 与 **TUI** 的版本。

### 维护

- 类型依赖 `@opencode/client` / `@opencode/plugin` / `@opencode/theme` 由 2.2.5 升至 2.2.6，插件 `peerDependencies` 同步；
  无业务改动，GUI 产物字节不变。2.2.6 的类型变更为纯新增（`Panel.width`、`CodeBlock`、`Ui.Select`、
  `Ui.SettingsLayout`、`Theme` 等），本项目未接用。

### 新增

- **GUI 非模态搜索浮层**
  - 会话标题行 `👓 全文` 入口，命令面板 / `Ctrl+Shift+G` 亦可打开；
  - 主界面不变暗、侧边栏保持可见；
  - `↑↓` / 悬停即时预览，`Enter` 打开会话，`Esc` 关闭；
  - 浮层按右侧详情栏是否展开自动避让宽度。
- **GUI 右侧详情栏**
  - 项目 / 时间 / 命中类型、会话标题、命中原文（默认 20 行可展开）；
  - 「当时在做 / 解决」摘要，来源徽标 `LLM` / `记忆` / `自动`；
  - 整段会话只读回放，分页加载。
- **TUI 全文检索页**
  - `<leader>f`、命令面板、`/allsearch`（`/as`）三通道入口；
  - 占满主内容区的路由页，宽屏两栏、窄屏单栏自适应；
  - 键盘导航、筛选、思考显隐、只读回放分页；
  - `Enter` 在后台标签打开会话，`Esc` 返回原页面。
- **共享能力**
  - `summary` / `stream` RPC 与摘要来源优先级；
  - CLI 新增 `summary` / `stream` / `serve` 子命令。

### 改进

- 引入 `oxlint`（仅 devDependency），`pnpm lint` 作为门禁，当前 0 告警；
- 测试增至 84 项，覆盖 TUI 布局与导航纯函数；
- 索引同步按消息指纹增量执行，源库始终只读。

### 说明

- 语义检索（向量 lane）**未实现**，当前仅支持精确 / 模糊检索；
- 原生 `Ctrl+Shift+F` 搜索补丁默认关闭，避免与自建浮层重复入口；
- GUI / TUI 插件 API 仍为 experimental，OpenCode 升级后需回归。

## 0.1.0 — 2026-11-04

- 旁路 FTS5 索引、抽取规则、增量同步；
- RPC `search` / `read` / `status` 与 Node sidecar；
- CLI `oc-allsearch`；
- Desktop 插件骨架与原生搜索正文补丁（后续默认关闭）。