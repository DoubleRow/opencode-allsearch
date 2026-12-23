# opencode-fine.search

把 OpenCode 本地会话库变成**可检索的资产**：正文、工具输出、思考过程都能搜；
不切页面，在当前会话里就能看另一个会话的全文。默认精确检索；需要时可在浮层显式开启
「智能模糊」，由宿主当前模型理解自然语言问题后检索有限候选片段。

当前版本 **1.3.0**（2026-12-21）· 变更见 [CHANGELOG](./CHANGELOG.md) · [Releases](https://github.com/DoubleRow/opencode-fine.search/releases)

## English

**opencode-fine.search** turns your local OpenCode session database into a searchable asset:
full-text search across user prompts, assistant replies, reasoning, tool inputs/outputs, and
compaction summaries — without leaving the current page.

Current version **1.3.0** (2026-12-21) · [CHANGELOG](./CHANGELOG.md) ·
[Releases](https://github.com/DoubleRow/opencode-fine.search/releases)

- **Search**: exact-first — SQLite FTS5 trigram for queries of 3+ characters, plus a short-word
  FTS index for 1–2 character queries (e.g. CJK words); BM25 + segment/session RRF ranking.
- **Optional smart fuzzy search**: off by default; an in-overlay toggle sends the natural-language
  query through a two-call host-model pipeline (query planner guesses intent / high-confidence terms /
  synonyms / keyword rewrites / hypothetical lexical clues → local index-validated grouped weighted-RRF
  recall ≤96 candidates → expand ≤24 × ≤1200 chars → rerank ≤20 results). Prompt budgets 2k/36k/45k
  chars; smart mode submits only on Enter or the Search button; planner failure falls back to local
  terms with explicit `degraded` flag; strict JSON validation, short TTL caches, explicit error/degraded/
  empty states; never sends the full database or uses local vector inference.
- **Local & read-only by default**: the source `opencode.db` is opened read-only; the sidecar index
  lives at `~/.local/share/opencode-oc-search/index.db` (safe to delete and rebuild). Indexing,
  sync and exact search make zero network/LLM calls; runtime dependencies remain zero.
- **Two front ends**: Desktop GUI (non-modal search overlay + detail panel with read-only replay,
  Psychoscript contract 1.22, aligned with OpenCode **2.6.6** dev types / verified against **2.6.7**
  host APIs) and a terminal TUI (`/fs` two-pane route). Both share the same RPC:
  `search` / `smartSearch` / `read` / `summary` / `stream` / `status`.
- **CLI**: `./bin/oc-search <query> [--any] [--limit N] [--session ID] [--dir PATH] [--json]`.
- **Install**: `pnpm install` (dev-only dependencies), then add
  `"/path/to/opencode-fine.search/plugin"` to `"plugins"` in your OpenCode config. On first load,
  OpenCode 2.6.x Desktop asks you to confirm the plugin's `server-rpc` capability; after changing
  `plugin/gui/*` (including adding the `smart-model` store), re-approve trust and fully restart Desktop.
- **Links**: [Demo video (Chinese narration)](https://www.bilibili.com/video/BV1pd4t6XErW/) ·
  [MIT License](./LICENSE) · [中文详细说明见下文](#opencode-finesearch)
- **Limitations**: vector/semantic embedding search is not implemented; smart fuzzy search depends
  on a host-configured model and `ctx.experimental.generate.text`; detailed docs, UI, and release
  notes are primarily in Chinese.

[![更好的opencode搜索演示封面](docs/media/opencode-search-cover.png)](https://www.bilibili.com/video/BV1pd4t6XErW/)

▶ **[观看 42 秒演示（B 站）](https://www.bilibili.com/video/BV1pd4t6XErW/)** ·
[下载演示片](docs/media/opencode-search-demo.mp4)（3.8 MB）

> 演示数据取 2026-11-05 本机快照（48 会话 / 7,573 消息 / 14,703 片段），命中文案为示例。

## 视频里演示了什么

多开几个会话后，结论散在各处：想引用另一个会话的结果，只能切过去、复制、再切回来。
这个插件把「搜索 → 预览 → 回放 → 带走 → 贴回」压进当前会话：

| 动作 | 行为 |
| --- | --- |
| 搜索 | `👓 全文` / `Ctrl+Shift+G`，非模态浮层，主界面不变暗 |
| 预览 | `↑↓` 看摘要与命中原文，只切换选中项，不切会话 |
| 回放 | `Enter` 打开整段只读流水，命中处有锚点 |
| 带走 | 框选原文，`Ctrl+C` |
| 贴回 | `Esc` 收起浮层，草稿和上下文原样保留，`Ctrl+V` 贴回输入框 |
| 终端 | `/fs` 两栏检索页，`Enter` 后台开标签，搜索页不动 |

## 两个入口

| 入口 | 形态 | 适合 |
| --- | --- | --- |
| **GUI（Desktop）** | 非模态搜索浮层 + 右侧详情栏（OpenCode 2.6 Psychoscript） | 桌面端日常使用，主界面不中断 |
| **TUI（终端）** | 占满主内容区的两栏路由页 | 纯终端环境，键盘流操作 |

> 现状：GUI（Psychoscript）与 TUI 均已落地，自动化门禁全绿。
> **向量语义检索尚未实现**，不依赖 opencode-mem / 向量插件；本项目提供的是可选的
> 「大模型智能模糊搜索」（默认关闭，仅显式开启时调用宿主模型），精确/模糊检索保持原样。

## 特性

- **跨会话全文**：用户提问、助手正文、思考过程、工具输入 / 输出；排除 base64 附件与文件正文。
- **精确优先**：FTS5 trigram（≥3 字符）+ 1–2 字短词 FTS 索引（隔字符 trigram，元数据缓存、首屏 snippet 懒读正文）。
- **可选大模型智能模糊**：默认关闭；显式开启后两次调用「模型猜词（意图/高置信词/同义词/改写/假想术语）→ 本地索引过滤与分组加权 RRF 宽召回（≤96 条短片段）→ 本地扩段（≤24 条 × ≤1200 字）→ 模型精筛（≤20 条）」，最多 2 次模型调用；prompt 预算 2k/36k、总计 ≤45k 字符；猜词失败回退本地拆词并显式标记降级；模型优先级为固定覆盖 > 当前会话模型 > 宿主默认。智能模式按 Enter 或点击「搜索」按钮手动提交，不随输入停顿自动发请求。
- **默认本地闭环**：旁路索引，只读源库；索引/同步/精确搜索零模型调用，索引可删可重建。
- **只读回放**：命中会话整段分页加载，不写回源库。
- **GUI / TUI 共用一套 RPC**：`search` / `smartSearch` / `read` / `summary` / `stream` / `status`。
- **CLI 保留**：脚本与验收可直接调用 `./bin/oc-search`（精确模式，不受智能模糊影响）。

## 设计原则

| 原则 | 说明 |
| --- | --- |
| 精确优先 | FTS5 字面子串命中；BM25 只负责排序 |
| 默认零 LLM | 索引、同步、精确搜索全程零模型调用；仅用户显式开启智能模糊时按有界预算调用宿主模型 |
| 只读源库 | `opencode.db` 以 `readOnly` 打开 |
| 默认本地闭环 | 不联网；智能模糊仅发查询与有限候选片段给宿主当前配置的模型，禁止全库上传/本地向量推理 |
| 可删可重建 | 索引是派生数据，损坏就重建 |
| 不伪装 | 索引缺失/降级/模型失败/空结果必须显式提示，不返回「看似成功的空结果」 |

---

## 安装

前置：Node ≥ 22.5（使用内置 `node:sqlite`）、pnpm、OpenCode ≥ 2.2.5（开发/类型依赖对齐 2.6.6；
宿主 2.6.7 复用同一组插件 API，已在本地类型中核实，镜像最新公开版为 2.6.6）。

```bash
pnpm install      # 只有开发依赖；运行时依赖为 0（TUI 源码直载，无需构建）
```

把插件目录加入 OpenCode 全局配置（本地路径加载）：

```jsonc
{
  "plugins": ["/path/to/opencode-fine.search/plugin"]
}
```

> 本项目未发布到 npm（`npm view opencode-fine.search` 为 404），只能用本地路径加载。
> 更新方式：在仓库目录 `git pull`，宿主重载插件（Desktop：Settings > Extensions > Plugins >
> Reload）。本地路径安装不参与宿主 2.4.0 起的 npm/Git 来源区间自动更新机制（#64764）。

插件目录导出：

- `.` → server 插件（RPC 注册与事件同步）
- `./rpc` → RPC 契约类型
- `./tui` → 终端 TUI（源码直载，无需构建）
- `./gui-experimental` → `gui/plugin.toml`（OpenCode 2.6 Psychoscript GUI，零构建源码）

> OpenCode 2.6.x Desktop 首次加载本地插件时会要求确认来源与权限（本插件只申请
> `server-rpc`）；改动 `plugin/gui/` 后修订号变化，需要在 Settings > Extensions > Plugins
> 重新确认信任，并**完全退出重启 Desktop** 以确保新版本窗口插件加载（仅点 Reload 可能
> 只保存信任记录而不替换正在运行的旧窗口实例）。
> 旧 SolidJS GUI（legacy Electron `.cjs`）已在 1.2.5 退役，源码留档 `legacy/gui-solid/`。

---

## GUI（Desktop，Psychoscript）

### 入口

- 会话顶部标题行动作区（`AddSlot` `session.header`，位于原生查找右侧、上下文/详情按钮附近）**`glasses` 眼镜图标 +「全文」文字按钮**（沿用旧 GUI 样式，悬停提示「全文检索全部会话（Ctrl/Cmd+Shift+G）」）
- 命令面板：**全文检索：搜索全部会话**（`Ctrl/Cmd+Shift+G`）

### 交互

| 操作 | 行为 |
| --- | --- |
| 打开浮层 | 主界面不变暗，输入框自动聚焦并选中已有查询；会话顶部按钮可再次点击关闭 |
| 输入 | 120ms 防抖调用本地 `search` RPC，结果按会话分组；新词立即清空旧结果与旧预览，加载中不可操作旧结果；旧响应按序号丢弃 |
| `↑` / `↓` / 悬停 | 只切换选中项，**右侧详情栏预览**（120ms 防抖），不切会话；到首尾停住；仅键盘导航滚动列表，悬停不驱动滚动 |
| `Enter` / 点击结果 | **两段式**：第一次在右侧展开该会话只读回放（命中处锚定），浮层保持打开；同一条再按一次才在标签页打开命中会话并关闭浮层 |
| 展开为只读回放 | 预览里点「展开为只读回放 ›」进入回放；「返回预览」退回摘要/原文预览 |
| `Esc` / 点击浮层外 | 关闭浮层（不影响右侧详情栏）；浮层遮罩让出详情栏宽度，面板可点击/滚动 |
| 筛选条（类型） | `ui.segmented` 切换「全部 / 回答 / 工具 / 思考 / 提问」；保持输入并回到第一条；当前筛选无命中时清空预览 |
| 搜索模式 | 同一筛选行左侧 `ui.segmented` 切换「精确 / 智能模糊」，默认精确；精确模式保持原 120ms 防抖、`search` RPC 与结果完全不变 |
| 智能模糊开关 | 开启后占位改为自然语言描述并出现「搜索」按钮；**输入停顿不发请求，按 Enter 或点击「搜索」按钮才调用 `smartSearch`**；展示「检索词」、改写、实际模型与降级/空结果原因；模型下拉与设置页共用 `smart-model` Store |
| 模型选择 | 默认跟随当前会话 composer 模型（每次请求读取，不继承 reasoning 档位）；Settings › Plugins 可固定覆盖并全局持久化；都没有时服务端回退宿主默认模型，不静默换模型 |
| 降级/失败 | 精筛失败显示「AI 精筛失败，以下为本地候选」；猜词失败回退本地拆词并标注「AI 猜词失败」，仍继续精筛；模型/索引失败显式报错可重试；空结果说明原因，不伪装成功 |
| 浮层宽度 | 按可用窗口宽度计算，最宽 720px；右侧详情栏展开/收起/拖宽时轮询重算并自动避让；智能模式为模型栏与元信息行预留高度 |
| RPC 超时 | 精确/详情统一 35 秒（sidecar 单次上限 30 秒，先返回真实超时原因）；`smartSearch` 130 秒（最坏猜词 20s + 精筛 45s + 本地召回/扩段 10s×2）；失败显示错误可重试，关闭浮层取消在途搜索并丢弃迟到响应 |

#### 大模型模糊搜索（可选显式开启）

- **不改变默认路径**：默认关闭，关闭时仍走精确 `search`；TUI/CLI 完全不受影响。
- **两次模型调用**（智能模式需按 Enter 或点击「搜索」按钮手动提交，不在输入停顿时发请求）：
  1. 本地确定性拆词：从自然语言查询提取英文/代码标识、数字与中文分词，过滤虚词去重，最多 16 个词；前 8 个主词 lane 权重 1、其余备选词 lane 权重 0.75，作为不可被猜词覆盖的 base 锚点（RRF 权重 2.0）；
  2. 猜词（第 1 次模型调用，超时 20s）：模型只输出严格 JSON：`intent` / `must_guess` / `synonym_guess` / `alt_queries` / `hypothetical`；prompt 只含用户查询与当前日期，≤2,000 字符；失败/超时/非法 JSON 回退本地拆词并标 `degraded=true`；
  3. 本地索引校验 + 分组宽召回：sidecar 对猜词先做确定性的去重、丢弃 `df=0` 与超过总量 2% 的泛词，再按组分别查询（`base` 2.0、`must_guess` 0.9、`synonym_guess` 0.8、`alt_queries` 0.65、`hypothetical` 0.45）；每组最多取 24 条，按 `weight×RRF(k=60)` 融合为最多 96 条短片段（≤200 字）；保留 1–2 字短词 FTS、0 命中词拆分兜底与每会话多样性（融合后每会话最多 4 条），可选类型过滤；
  4. 本地扩段：只读入选前 24 条，围绕多命中窗口截取 ≤1200 字长片段；
  5. 精筛（第 2 次模型调用，超时 45s）：把原始查询、猜词意图/高置信词/同义词/改写与扩展片段交给模型排序，最多 20 条、带 ≤24 字短理由；精筛 prompt ≤36,000 字符，单查询累计 ≤45,000 字符。
- **模型选择**：插件设置固定覆盖（`smart-model` 全局 Store，重启保留）> 当前会话 `Composer.Model()` >
  服务端 `ctx.model.default()`；只继承 provider/model id，不继承 reasoning 档位。GUI 浮层智能模式也有紧凑模型下拉，
  切换后自动重跑当前查询。模型不可用/未返回时显式报错，不静默换模型。
- **缓存与失败语义**：完整成功结果有短 TTL LRU 缓存（5 分钟，不缓存降级结果）；
  猜词失败回退本地拆词并标注原因；精筛失败、超时或非法 JSON → `degraded=true` 返回本地候选并明确标注；
  模型不可用 → `model_unavailable`；索引未就绪/损坏 → `not_ready` / `index_error`；合法空结果给出明确原因。
- **边界**：不把整库或全量正文发给模型，不使用 opencode-mem/向量插件，不做本地向量推理；
  单次最多 2 次模型调用、96 条宽召回候选、24 条×1200 字精读片段，各阶段与累计 prompt 长度均受硬上限约束。删除 `/path/to/index.db` 可随时重建索引，无需迁移。

### 详情栏

- 项目 / 时间 / 命中类型、会话标题与 `[类型]` `[tool]` `[查询：…]` 标记；智能模糊命中附带「AI 理由」
- **当时在做** / **解决** 两段摘要，来源徽标 `LLM` / `记忆` / `自动`（优先级 `LLM > 记忆 > 自动`）
- 摘要按会话缓存（同会话切命中、切回已加载会话都不重复请求）；加载新会话显示自己的加载态，不挂旧会话摘要
- 命中原文默认 20 行，可展开全部/收起；命中词高亮；同会话切换命中保留旧原文淡化过渡，换会话不显示旧会话原文
- 底部：打开会话、复制原文；`↑ / ↓` 上一条 / 下一条（同会话命中，首尾停住并同步结果选中）；从面板/回放打开会话成功后会关闭浮层并清空旧选中
- 只读回放：整段会话按消息分组（用户 / 助手 / 思考 / 工具 / 系统样式），**虚拟列表分页**（40 条/页，初始滚动锚定命中）、加载更早/更后并保持阅读位置、命中在思考片段时自动展开；展开全文按 120 段分页渲染并可从长行分块；分页失败在面板内显式报错，重试只重放失败页（清空已加载内容只在初始加载失败时重载）
- 窄详情栏 / 移动端抽屉（`PanelProps.width` / `placement`）隐藏次要提示、按钮与顶栏允许换行
- 所有视图都有加载 / 错误 / 空三态，索引异常时显式报错，不伪装成空结果

> Psychoscript 不再支持注入 CSS：界面全部用 `ui.*` 节点与语义 token 实现；
> 旧 `palette-search.ts` 的原生搜索正文补丁默认关闭并保留为测试/参考，不迁入新 GUI。

---

## TUI（终端）

### 入口

三条通道等价：

- 键位 **`<leader>f`**（默认 `Ctrl+X` 再按 `f`）
- 命令面板：**全文检索（历史会话）**
- 斜杠命令 **`/finesearch`**（别名 `/fs`，支持 `/fs 关键词` 预填查询）

### 形态

- 占满主内容区的路由页，不再是固定宽度对话框；
- 宽 ≥ 96 列：左栏结果、右栏详情（复刻 GUI 侧栏）；
- 窄屏：单栏，`Tab` 在「列表 → 摘要 → 回放」之间循环；
- 随终端 resize 实时重排。

### 按键

| 键 | 摘要视图 | 回放视图 |
| --- | --- | --- |
| `↑` / `↓`（或 `Ctrl+P/N`） | 上一条 / 下一条命中 | 上滚 / 下滚一行 |
| `PgUp` / `PgDn` | 跳 10 条命中 | 加载更早 / 加载更后 |
| `Tab` | 切到只读回放 | 切回摘要 |
| `Ctrl+J` | — | 用 `read` 取命中条全文 |
| `Ctrl+T` | 思考显隐 | 思考显隐 |
| `Ctrl+O`（兼容 `Ctrl+0`） | 筛选循环：全部 / 回答 / 工具 / 思考 / 提问 | 同左 |
| `Ctrl+U` | 清空查询 | 清空查询 |
| `Enter` | 命中会话在**后台标签**打开，搜索页保持 | 同左 |
| `Esc` | 返回进入搜索页之前的页面（home / 原会话） | 同左 |

> 宿主限制：插件页不能单独占一个标签，只能占用当前标签的路由；
> 因此 TUI 搜索页会暂时接管当前标签，`Esc` 返回原页面。

---

## 索引与检索

### 索引范围

覆盖全部历史会话（含子会话、挂起会话），入库字段：

- 用户提问、助手正文、思考过程（默认隐藏，可开关）
- 工具输入 / 工具输出
- 系统注入、合成消息、压缩摘要

排除：

- `data:` URI（图片/附件 base64，本机实测约 324 MB）
- `write` 的文件正文、`edit` 的 old/new 字符串
- 快照 diff、模型元数据

旁路索引：`~/.local/share/opencode-oc-search/index.db`（权限 600，可删除重建）。
按消息指纹增量同步，不写源库。插件在场时由宿主事件驱动（`session.execution.succeeded` /
`session.idle` / 会话增删，去抖 2 s）随时补增量，搜索时只做源库指纹校验；CLI 无事件源，
仍按 10 s 间隔在查询前自动补同步。

### 检索分层

| 层 | 手段 | 状态 |
| --- | --- | --- |
| L0 精确 | FTS5 trigram（≥3 字符）；1–2 字走短词 FTS 索引（`segment_short_fts`） | 已实现 |
| L1 排序 | BM25 + 段/会话 RRF(k=60) | 已实现 |
| L2 智能模糊（可选） | 模型猜词 → 本地索引过滤与分组加权 RRF 宽召回（`smartCandidates`/`smartGroupedCandidates`）→ 本地扩段（`smartExpand`）→ 模型精筛 | 已实现（`smartSearch`，默认关闭；最多 2 次模型调用；Enter/搜索按钮提交） |
| L3 向量语义 | `opencode-mem` / 向量插件 | **未实现**（不设为必需依赖） |

### RPC

`search` / `smartSearch` / `read` / `summary` / `stream` / `status`，由 server 插件注册、
Node sidecar（`plugin/worker.mjs`）执行确定性索引操作。GUI 与 TUI 复用同一套精确接口；GUI 通过
`Server.RpcAsync("opencode-fine.search", method, input)` 调用并解包 `{ output }` 响应。

- 精确 `search`：完全不变，参数 `query / limit / offset / includeReasoning / includeTools / snippetLimit`。
- 智能 `smartSearch`：在 server 插件内做两次模型调用编排（`plugin/smart.ts` + `plugin/index.ts`），
  输入额外支持可选 `model: { providerID, id, variant? }`；输出 `mode / query / terms / rewritten / candidates /
  modelUsed / degraded / reason / items`（`rewritten` 为模型关键词改写的展示字段），错误类型
  `model_unavailable / llm_failed / not_ready / index_error`。
  sidecar 方法 `smartCandidates` 支持按组校验猜词、加权 RRF 融合与最多 96 条短片段召回（≤200 字），
  `smartExpand` 只读选中片段生成 ≤24 条 × ≤1200 字精读片段。

---

## CLI

```bash
./bin/oc-search 连接池
./bin/oc-search 向量化 webui --any --limit 5
./bin/oc-search embedding --since 2026-10-20
./bin/oc-search 随机森林 --dir 考研
./bin/oc-search --list
```

| 选项 | 说明 |
| --- | --- |
| `--any` | 多个关键词取「或」，默认「且」 |
| `--limit <n>` | 最多输出条数，默认 20 |
| `--session <id>` | 限定会话 ID（前缀匹配） |
| `--dir <path>` | 限定会话目录（子串匹配） |
| `--type user\|assistant` | 限定消息类型 |
| `--since <YYYY-MM-DD>` | 只看该日期之后 |
| `--include-reasoning` | 也搜思考过程 |
| `--no-tools` | 不搜工具调用内容 |
| `--json` | 输出 JSON |
| `--list` | 列出全部会话 |
| `--no-color` | 关闭高亮 |

sidecar 子命令：`status` / `sync` / `search` / `read` / `summary` / `stream` / `serve`
（`serve` 模式额外处理 server 插件转发的内部方法 `smartCandidates`，无 CLI 入口）。

```bash
node plugin/worker.mjs status
node plugin/worker.mjs sync
node plugin/worker.mjs search 连接池 --limit 3
```

环境变量：

| 变量 | 作用 |
| --- | --- |
| `OPENCODE_DB` | 覆盖源库路径 |
| `OC_SEARCH_INDEX` | 覆盖索引路径 |
| `OC_SEARCH_NODE` | 指定 node 绝对路径 |
| `OC_SEARCH_MEMORY_URL` | opencode-mem 地址（默认 `http://127.0.0.1:4747`） |
| `OC_SEARCH_VERBOSE=1` | 输出同步进度 |

---

## 目录

```
bin/oc-search          CLI 启动器（sh）
bin/oc-search.mjs      CLI 实现
lib/                   抽取 / 索引 / 同步 / 检索 / 摘要核心
plugin/index.ts        server 插件：RPC 注册、事件同步、智能搜索模型编排
plugin/smart.ts        智能模糊检索纯逻辑（本地拆词、猜词/精筛提示词预算、JSON 校验、两次调用编排）
plugin/gui/            Psychoscript Desktop GUI（plugin.toml + init.ts 控制器 + model.ts 纯逻辑 + types.ts + view-*.ts 渲染）
plugin/tui.tsx         TUI 入口：路由页、键位、斜杠命令
plugin/tui-page.tsx    TUI 路由页
plugin/worker.mjs      Node sidecar（node:sqlite）
plugin/sidecar.ts      共享 sidecar 进程管理与引用计数
legacy/gui-solid/      旧 SolidJS Desktop GUI 源码留档（不参与构建/类型检查）
tests/                 node --test
docs/                  方案、交接与实现记录
```

---

## 开发

```bash
pnpm lint            # oxlint（0 告警基线）
pnpm typecheck       # tsc --noEmit（覆盖 plugin 根下的 ts/tsx）
pnpm typecheck:gui   # Psychoscript GUI 单独类型检查（plugin/gui/tsconfig.json）
pnpm test            # node --test，174 项
pnpm check           # lint + typecheck + typecheck:gui + test
```

运行时依赖为 0；`devDependencies` 只用于类型与 lint。Psychoscript GUI 零构建（`plugin/gui/` 源文件
由 Desktop 直接加载，新增/修改后重载插件即可，无需 Vite / Electron）。

---

## 已知限制

- Desktop GUI 依赖 OpenCode 2.6.x 的 Psychoscript 实验 API（contract 1.22）；首次加载或改动
  `plugin/gui/*`（含新增 `smart-model` Store）后需在桌面端重新确认插件来源与 `server-rpc` 能力并完全重启。
- 智能模糊搜索依赖宿主 `ctx.experimental.generate.text` 与已配置模型：不可用时显式报错或降级；
  桌面端真机运行时探针（首次加载信任、模型切换实时生效）仍需按 `docs/plan-smart-search.md` 人工验收。
- 语义检索（向量 lane）未实现，不要按「已支持语义」使用；智能模糊不依赖也不等同于本地向量检索。
- 原文可能已被 OpenCode 截断，索引无法恢复。
- `opencode.db` 中 V1 旧表数据量极少（本机 `message` 4 行），未纳入索引。
- TUI 插件 API 仍为 experimental，升级 OpenCode 后需要回归。
- 左侧会话列表无法由插件写入，因此不做「搜索时同步高亮侧栏」。

## 变更记录

见 [CHANGELOG.md](./CHANGELOG.md)。

## 许可

[MIT](./LICENSE)