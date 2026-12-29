# OpenCode AllSearch

[English](./README.en.md) | 简体中文

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#变更记录与许可)
![Version](https://img.shields.io/badge/version-1.6.0-blue)
![OpenCode](https://img.shields.io/badge/OpenCode-2.6.7-2f6fed)
![Tests](https://img.shields.io/badge/tests-199%20passing-brightgreen)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-0-lightgrey)

> **以人为本的 OpenCode 全会话搜索。** 搜遍过去每一段对话——用户提问、助手回复、思考过程与工具
> 输出——不离开当前页面。精确搜索本地、确定性、零 LLM；可选 **智能模糊搜索** 先由模型猜词做
> 索引校验与分组加权 RRF 宽召回，再由宿主模型精筛（最多 2 次调用）。

[![OpenCode AllSearch 演示封面](docs/media/opencode-search-cover.png)](https://www.bilibili.com/video/BV1pd4t6XErW/)

▶ **[观看 42 秒演示（B 站）](https://www.bilibili.com/video/BV1pd4t6XErW/)** ·
[下载演示片](https://github.com/DoubleRow/opencode-allsearch/blob/main/docs/media/opencode-search-demo.mp4)（3.8 MB）

> 演示数据取 2026-11-05 本机快照（48 会话 / 7,573 消息 / 14,703 片段），命中文案为示例。

---

## 为什么是 AllSearch

多开几个会话后，结论散在各处：想引用另一个会话的结果，只能切过去、复制、再切回来。
AllSearch 把 **搜索 → 预览 → 回放 → 带走 → 贴回** 压进当前会话。

| 动作 | 行为 |
| --- | --- |
| 搜索 | 会话顶部 `👓 全文` 按钮（`session.header` 槽位）/ `Ctrl+Shift+G` 打开非模态浮层，主界面不变暗 |
| 预览 | `↑↓` 或悬停，在右侧详情栏看摘要与命中原文；只切换选中项，不切会话 |
| 回放 | `Enter` 打开只读回放，命中处自动锚定 |
| 带走 | 框选原文，`Ctrl+C` |
| 贴回 | `Esc` 收起浮层，草稿和上下文原样保留，`Ctrl+V` 贴回输入框 |
| 终端 | `/as` 两栏检索页，`Enter` 在后台标签打开命中会话，搜索页保持 |

## 以人为本的界面交互

AllSearch 的设计核心是**让人保持在自己的操作流里**，而不是在脸前弹一个对话框。

- **非模态搜索浮层**：主界面不变暗，当前会话、草稿、上下文始终可见可用。
- **先预览、再离开**：移动命中只更新右侧详情与只读回放，打开会话必须再确认一次。
- **两段式 Enter**：第一次 `Enter` / 点击展开命中处的只读回放，浮层保持打开；同一条再按一次才在
  标签页打开会话并关闭浮层，避免误跳上下文。
- **光标待在它该在的地方**：打开即聚焦输入框；只有键盘导航才驱动结果列表滚动，悬停不引起跳行。
- **保留阅读位置的只读回放**：分段加载更早/更后、命中锚定、思考命中自动展开、分页失败仅重试
  失败页、长文本分块与虚拟列表渲染。
- **键盘优先、鼠标友好**：`↑↓`、`Enter`、`Esc`、类型筛选与悬停共用同一选中状态；浮层自动避让
  右侧详情栏，适配窄面板。
- **状态诚实**：加载 / 错误 / 空三态显式呈现（含模型降级）；索引异常不伪装成「没有结果」。

## 智能模糊搜索（可选，默认关闭）

想不起原话、只记得意图时，在搜索浮层打开 **「智能模糊」**。精确搜索、TUI、CLI 保持零 LLM 不变。

- **单次查询最多 2 次宿主模型调用；智能模式仅在按 Enter 或点击「搜索」按钮时提交**：
  1. **本地确定性拆词（不调模型）**：提取英文/代码标识、数字与中文分词，过滤虚词去重，最多 16 个词
     （前 8 个主词 lane 权重 1，其余备选词 lane 权重 0.75）；作为不可被猜词覆盖的 base 锚点（RRF 权重 2.0）。
  2. **模型猜词（第 1 次模型调用，超时 20s）**：只发送用户查询与当前日期，要求严格 JSON：
     `intent / must_guess / synonym_guess / alt_queries / hypothetical`（prompt ≤2,000 字符）。
     猜词失败/超时/非法 JSON → 回退本地拆词并标 `degraded=true`，仍继续后续精筛。
  3. **索引校验 + 分组宽召回**：sidecar 先确定性过滤猜词（去重、丢弃与原查询重复、丢弃 `df=0`
     与命中片段超过索引总量 2% 的泛词），再按组分别检索（`base` 2.0、`must_guess` 0.9、
     `synonym_guess` 0.8、`alt_queries` 0.65、`hypothetical` 0.45）；每组最多取 24 条，按
     `weight×RRF(k=60)` 融合为最多 96 条短片段（≤200 字，单组与分组路径统一上限 96），融合后每
     会话最多 4 条；支持类型过滤、0 命中词拆分兜底（派生词参与 excerpt 定位与高亮）；返回经索引
     校验与正文确认的实际命中组/词（`hitGroups` / `hitTerms`）；不新增 schema、不写源库。
  4. **会话配额 + 有界邻域扩段**：精读名额按会话置信度分层（前 2 个会话各最多 4 条、随后 4 个
     会话各 2 条、其余 1 条），会话内按时间/角色排序；`smartExpand` 保留锚点片段，附带同消息其他
     片段、前一条用户提问与后一条助手结论（带角色与时间），每条仍 ≤1200 字、总候选 ≤24 条，不读
     整段会话。
  5. **模型精筛（第 2 次模型调用，超时 45s）**：携带原始查询、猜词意图/高置信词/同义词/改写与
     按会话编号组织的扩展片段，返回 ≤20 条结果与 ≤24 字理由；精筛 prompt ≤36,000 字符，单查询累计
     ≤45,000 字符；精筛编号只接受 1-based 候选序号（不接受 `segmentId`）。请求开始时计算一次本地
     日期供猜词与精筛共用。
- **模型选择**：插件设置固定覆盖（`smart-model` 全局 Store，重启保留）> 当前会话
  `Composer.Model()` > 服务端 `ctx.model.default()`；不继承 reasoning 档位，不静默换模型。
- **本地召回效率与超时隔离**：索引校验只按阈值取无序计数、不排序；同一次分组召回共享词项缓存；各组先融合，最终候选才读取正文。`smartCandidates/smartExpand` 单请求超时（30s）只取消当前调用，不杀共享 worker；仅在宽限期内仍无输出时重启。`OC_ALLSEARCH_VERBOSE=1` 输出 `queueWaitMs/execMs/termQueries/dfQueries/hydratedCandidates`。
- **缓存与失败语义**：完整成功且未降级结果使用 5 分钟 TTL LRU 缓存（不缓存降级结果）；
  猜词失败回退本地拆词并明确标注；扩段失败/超时保留降级原因，但仍用短候选继续精筛；精筛失败、
  超时或非法 JSON → `degraded=true` 返回本地候选并明确标注；模型不可用 → `model_unavailable`；
  索引未就绪/损坏 → `not_ready` / `index_error`；合法空结果说明原因。`OC_ALLSEARCH_VERBOSE=1`
  可输出 broad → finalists → expanded → included → picks 分阶段指标。
- **隐私边界**：不发送整库或全量正文，不使用本地向量推理或 opencode-mem，不调用其他外部服务；
  精确搜索全程离线。

## 特性

- **跨会话全文**：用户提问、助手正文、思考过程、工具输入 / 输出、系统/合成消息、压缩摘要；
  排除 `data:` base64 附件、工具负载中的文件正文、快照 diff 与模型元数据。
- **精确优先**：FTS5 trigram（≥3 字符）+ 1–2 字短词 FTS 索引（隔字符 trigram、元数据缓存、
  首屏 snippet 懒读正文）；BM25 + 段/会话 RRF(k=60)。
- **默认本地只读**：源库 `opencode.db` 以 readOnly 打开；旁路索引位于
  `~/.local/share/opencode-allsearch/index.db`（可删可重建）；建库、同步与精确搜索零联网、零 LLM。
- **双原生入口**：Psychoscript Desktop GUI（contract 1.22；类型依赖对齐 OpenCode **2.6.7**）
  与终端 TUI，共用同一套 RPC：`search` / `smartSearch` / `read` / `summary` / `stream` / `status`。
- **运行时零依赖**：只用 Node 内置模块（`node:sqlite`、`node:fs`、`node:child_process`）；
  GUI/TUI 零构建源码，由 OpenCode 直接加载。
- **CLI 保留**：`./bin/oc-allsearch`（或 npm 提供的 `oc-allsearch` 命令）用于脚本与验收；
  精确模式不受智能模糊影响。

## 安装

前置：Node ≥ 22.5（内置 `node:sqlite`）、pnpm（开发）、OpenCode ≥ 2.2.5（开发/类型依赖对齐 **2.6.7**）。

### npm 包（尚未发布）

`opencode-allsearch@1.6.0` 目前**尚未发布到 npm registry**（查询返回 HTTP 404）。包配置已就绪、
运行时零依赖，但发布前请直接使用下方「本地检出」；发布后的目标用法为：

```bash
opencode plugin add opencode-allsearch@1.6.0
```

发布后也可在 OpenCode 配置中写入包名：

```jsonc
{
  "plugins": ["opencode-allsearch"]
}
```

> 发布后若你的镜像源尚未同步 `opencode-allsearch`，再回退到下方本地路径方式。

### 本地检出

```bash
git clone https://github.com/DoubleRow/opencode-allsearch.git
cd opencode-allsearch
pnpm install      # 只有开发依赖；运行时依赖为 0
```

把插件目录加入 OpenCode 配置：

```jsonc
{
  "plugins": ["/path/to/opencode-allsearch/plugin"]
}
```

包导出：

- `.` → server 插件（RPC 注册、事件同步、智能搜索模型编排）
- `./rpc` → RPC 契约类型
- `./tui` → 终端 TUI（源码直载，无需构建）
- `./gui-experimental` → `plugin/gui/plugin.toml`（Psychoscript Desktop GUI，零构建源码）

> OpenCode 2.6.x Desktop 首次加载会要求确认插件来源与权限（本插件只申请 `server-rpc`）。
> 改动 `plugin/gui/` 后需在 **Settings → Extensions → Plugins** 重新确认信任，并**完全退出
> 重启 Desktop**（仅点 Reload 可能只保存信任而不替换运行中的窗口插件）。本地路径安装不参与
> OpenCode 2.4.0 起的 npm/Git 区间自动更新。旧 SolidJS GUI 已在 1.2.5 退役，源码留档
> `legacy/gui-solid/`。

---

## GUI（Desktop，Psychoscript）

### 入口

- 会话顶部标题行动作区（`AddSlot` `session.header`，位于原生查找/上下文/详情按钮附近）
  **`glasses` 眼镜图标 +「全文」文字按钮**（悬停提示含 `Ctrl/Cmd+Shift+G`）
- 命令面板：**全文检索：搜索全部会话**（`Ctrl/Cmd+Shift+G`）

### 交互

| 操作 | 行为 |
| --- | --- |
| 打开浮层 | 主界面不变暗；输入框自动聚焦并选中已有查询；会话顶部按钮可再次点击关闭 |
| 输入 | 120ms 防抖调用本地 `search` RPC，结果按会话分组；新词立即清空旧结果与旧预览；旧响应按序号丢弃 |
| `↑` / `↓` / 悬停 | 只切换选中并在**右侧详情栏**预览（120ms 防抖），不切会话；到首尾停住；仅键盘导航滚动列表 |
| `Enter` / 点击结果 | **两段式**：第一次在右侧展开只读回放并在命中处锚定，浮层保持打开；同一条再按一次才打开会话标签并关闭浮层 |
| 展开为只读回放 | 预览里点「展开为只读回放 ›」进入回放；「返回预览」退回摘要/原文预览 |
| `Esc` / 点击浮层外 | 关闭浮层（不影响右侧详情栏）；遮罩让出详情栏宽度，面板可点击/滚动 |
| 类型筛选 | `ui.segmented` 切换全部 / 回答 / 工具 / 思考 / 提问；保持输入并回到第一条；无命中时清空预览 |
| 搜索模式 | `ui.segmented` 切换「精确 / 智能模糊」，默认精确；精确模式保持 120ms 防抖、`search` RPC 与结果不变 |
| 智能模糊 | 占位改为自然语言描述并出现「搜索」按钮；输入停顿不自动发请求，按 Enter 或点击「搜索」才调用 `smartSearch`；展示「检索词」、实际命中分组/词、实际模型与降级/空结果原因；实际命中词（含拆分派生词）参与列表与详情高亮；模型下拉与设置页共用 `smart-model` Store |
| 模型选择 | 默认每次请求跟随当前会话 composer 模型（不继承 reasoning 档位）；Settings › Plugins 可固定覆盖并持久化；否则服务端回退宿主默认模型；不静默换模型 |
| 降级/失败 | 猜词失败回退本地拆词并标注「AI 猜词失败」；扩段失败保留原因并用短候选继续精筛；精筛失败显示明确降级原因与本地候选；模型/索引失败显式报错可重试；空结果说明原因 |
| 浮层宽度 | 按窗口可用宽度计算，最宽 720px；详情栏展开/收起/拖宽时自动避让；智能模式为模型栏与元信息行预留高度 |
| RPC 超时 | 精确/详情 35 秒（sidecar 30 秒先返回真实原因）；`smartSearch` 130 秒（猜词 20s + 精筛 45s + 本地召回/扩段各 30s）；关闭浮层丢弃迟到响应；单请求 sidecar 超时只取消当前调用，宽限期内仍无输出才重启 worker |

### 详情栏

- 项目 / 时间 / 命中类型、会话标题与 `[类型]` `[tool]` `[查询：…]` 标记；智能模糊命中附带 **AI 理由**。
- **当时在做** / **解决** 两段摘要，来源徽标 `LLM` / `记忆` / `自动`（`LLM > 记忆 > 自动`）。
- 摘要按会话缓存（同会话切命中、切回已加载会话不重复请求）；换会话显示自己的加载态，不挂旧摘要。
- 命中原文默认 20 行可展开；命中词高亮；同会话切换保留淡化过渡，换会话不显示旧原文。
- 底部：打开会话、复制原文；`↑/↓` 上一条 / 下一条（同会话、首尾停住并同步结果选中）；
  从面板/回放打开会话成功后关闭浮层并清空旧选中。
- 只读回放：按消息分组（用户 / 助手 / 思考 / 工具 / 系统），**虚拟列表分页**（40 条/页，初始
  锚定命中）、加载更早/更后保持阅读位置、思考命中自动展开、展开全文按 120 段分页并分块超长行；
  分页失败面板内显式报错且只重试失败页。
- 窄详情栏 / 移动端抽屉（`PanelProps.width` / `placement`）隐藏次要提示、按钮与顶栏允许换行。
- 所有视图具备加载 / 错误 / 空三态；索引异常显式报错，不伪装空结果。

> Psychoscript 不再支持注入 CSS：界面全部用 `ui.*` 节点与语义 token 实现。旧
> `palette-search.ts` 原生搜索正文补丁默认关闭，保留为测试/参考。

---

## TUI（终端）

三条等价入口：`<leader>f`（默认 `Ctrl+X` 再按 `f`）、命令面板 **全文检索（历史会话）**、
斜杠命令 **`/allsearch`**（别名 `/as`，支持 `/as 关键词` 预填）。

- 占满主内容区的路由页；宽 ≥96 列左右两栏（结果 + 详情）；窄屏单栏，`Tab` 在「列表 → 摘要 →
  回放」循环；随终端 resize 实时重排。

| 键 | 摘要视图 | 回放视图 |
| --- | --- | --- |
| `↑` / `↓`（`Ctrl+P/N`） | 上一条 / 下一条命中 | 上滚 / 下滚一行 |
| `PgUp` / `PgDn` | 跳 10 条命中 | 加载更早 / 更后 |
| `Tab` | 切到只读回放 | 切回摘要 |
| `Ctrl+J` | — | `read` 取命中条全文 |
| `Ctrl+T` | 思考显隐 | 思考显隐 |
| `Ctrl+O`（`Ctrl+0`） | 筛选循环：全部 / 回答 / 工具 / 思考 / 提问 | 同左 |
| `Ctrl+U` | 清空查询 | 清空查询 |
| `Enter` | 在**后台标签**打开命中会话，搜索页保持 | 同左 |
| `Esc` | 返回进入搜索页前的页面 | 同左 |

> 宿主限制：插件页不能单独占一个标签，只能占用当前标签路由；TUI 搜索页会暂时接管当前标签，
> `Esc` 返回原页面。

---

## 架构与索引

### 索引范围

覆盖全部历史会话（含子会话、挂起会话）：

- 用户提问、助手正文、思考过程（默认隐藏，可开关）
- 工具输入 / 工具输出
- 系统注入、合成消息、压缩摘要

排除：`data:` URI（图片/附件 base64，本机实测约 324 MB）、`write` 文件正文、`edit`
old/new 字符串、快照 diff、模型元数据。

旁路索引：`~/.local/share/opencode-allsearch/index.db`（权限 600，可删可重建）。按消息指纹增量
同步，不写源库；part 水位变化即使消息行指纹未动也会补抽相关消息。插件在场时由宿主事件驱动
（`session.execution.succeeded` / `session.idle` / 会话增删，去抖 2s）补增量，搜索时只做源库指纹校验；
CLI 无事件源，仍按 10s 间隔在查询前自动补同步。每次成功同步/重建递增 `meta.index_revision`，用于
常驻 worker 元数据缓存与智能搜索结果缓存失效；同步、重建与摘要回填共用跨进程写锁（活 PID 不因超时被抢锁，
释放核对 owner token），重建前读取旧摘要失败会中止并保留旧索引。

> 更名说明：v1.4.0 将索引目录从 `opencode-oc-search` 迁到 `opencode-allsearch`。旧目录不再使用，
> 可自行删除；新索引会在首次查询时自动重建。

### 检索分层

| 层 | 手段 | 状态 |
| --- | --- | --- |
| L0 精确 | FTS5 trigram（≥3 字符）；1–2 字走短词 FTS 索引（`segment_short_fts`） | 已实现 |
| L1 排序 | BM25 + 段/会话 RRF(k=60) | 已实现 |
| L2 智能模糊（可选） | 模型猜词 → 本地索引过滤与分组加权 RRF 宽召回（`smartCandidates`/`smartGroupedCandidates`）→ 本地扩段（`smartExpand`）→ 模型精筛 | 已实现（`smartSearch`，默认关闭；最多 2 次模型调用） |
| L3 向量语义 | `opencode-mem` / 向量插件 | **未实现**（不设为必需依赖） |

### RPC

`search` / `smartSearch` / `read` / `summary` / `stream` / `status` 由 server 插件注册、Node
sidecar（`plugin/worker.mjs`）执行。GUI 与 TUI 复用同一精确接口；GUI 通过
`Server.RpcAsync("opencode-allsearch", method, input)` 调用并解包 `{ output }`。

- 精确 `search`：不变，参数 `query / limit / offset / includeReasoning / includeTools / snippetLimit`。
- 智能 `smartSearch`：在 `plugin/smart.ts` + `plugin/index.ts` 做最多两次模型调用编排（猜词 + 精筛）；可选输入
  `model: { providerID, id, variant? }`；输出 `mode / query / terms / rewritten / hitTerms /
  hitGroups / candidates / modelUsed / degraded / reason / items`（`rewritten` 展示模型关键词改写；
  `hitTerms` / `hitGroups` 为实际命中的词与分组）；错误类型
  `model_unavailable / llm_failed / not_ready / index_error`。sidecar 方法 `smartCandidates`
  支持按组校验猜词、加权 RRF 融合与最多 96 条候选召回并返回实际命中组/词，`smartExpand` 把入选片段
  扩展为 ≤24 条 × ≤1200 字有界消息邻域窗口。

---

## CLI

```bash
./bin/oc-allsearch 连接池
./bin/oc-allsearch 向量化 webui --any --limit 5
./bin/oc-allsearch embedding --since 2026-10-20
./bin/oc-allsearch 随机森林 --dir 考研
./bin/oc-allsearch --list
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
（`serve` 额外处理 server 插件内部方法 `smartCandidates` 与 `smartExpand`，无 CLI 入口）。

```bash
node plugin/worker.mjs status
node plugin/worker.mjs sync
node plugin/worker.mjs search 连接池 --limit 3
```

环境变量：

| 变量 | 作用 |
| --- | --- |
| `OPENCODE_DB` | 覆盖源库路径 |
| `OC_ALLSEARCH_INDEX` | 覆盖索引路径 |
| `OC_ALLSEARCH_NODE` | 指定 node 绝对路径 |
| `OC_ALLSEARCH_MEMORY_URL` | opencode-mem 地址（默认 `http://127.0.0.1:4747`） |
| `OC_ALLSEARCH_VERBOSE=1` | 输出同步进度与智能检索分阶段指标 |

---

## 目录

```
bin/oc-allsearch          CLI 启动器（sh）
bin/oc-allsearch.mjs      CLI 实现
lib/                   抽取 / 索引 / 同步 / 跨进程锁 / 检索 / 摘要核心
lib/lock.mjs           同步/摘要写锁（存活 PID 不误判 stale、owner token 释放校验）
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

## 开发

```bash
pnpm lint            # oxlint（0 告警基线）
pnpm typecheck       # tsc --noEmit（覆盖 plugin 根下的 ts/tsx）
pnpm typecheck:gui   # Psychoscript GUI 单独类型检查（plugin/gui/tsconfig.json）
pnpm test            # node --test，199 项
npm pack --dry-run   # 检查将发布的 npm 包内容
```

运行时依赖为 0；`devDependencies` 只用于类型与 lint。Psychoscript GUI 零构建：`plugin/gui/`
源文件由 Desktop 直接加载，无需 Vite / Electron。

## 已知限制

- Desktop GUI 依赖 OpenCode 2.6.x 的 Psychoscript 实验 API（contract 1.22）；首次加载或改动
  `plugin/gui/*`（含 `smart-model` Store）后需重新确认信任并完全重启 Desktop。
- 智能模糊搜索依赖宿主 `ctx.experimental.generate.text` 与已配置模型，不可用时显式报错或降级；
  桌面端真机探针仍需按 `docs/plan-smart-search.md` 人工验收。
- 语义向量检索尚未实现；智能模糊不等同于本地向量检索。
- 原文可能已被 OpenCode 截断，索引无法恢复。
- OpenCode V1 旧表数据未纳入索引（本机数据量极少）。
- TUI 插件 API 仍为 experimental，升级 OpenCode 后需要回归。
- 左侧会话列表无法由插件写入，因此不做「搜索时同步高亮侧栏」。

## 关于作者

我本职是一名记者，因为 vibecoding 走进了编程世界。严格来说，我只负责产品经理的角色：判断哪些
体验值得做好、哪些细节不能将就；具体的产品研发全权交给了 AI。

也正因如此，项目难免有所疏漏。发现问题后，我会第一时间修复，也感谢你的理解与包容。

## 变更记录与许可

见 [CHANGELOG.md](./CHANGELOG.md)。采用 [MIT](./LICENSE) 许可。
