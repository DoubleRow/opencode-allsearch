# opencode-fine.search

把 OpenCode 本地会话库变成**可检索的资产**：正文、工具输出、思考过程都能搜；
不切页面，在当前会话里就能看另一个会话的全文。

当前版本 **1.3.1**（2026-12-22）· 变更见 [CHANGELOG](./CHANGELOG.md) · [Releases](https://github.com/DoubleRow/opencode-fine.search/releases)

## English

**opencode-fine.search** turns your local OpenCode session database into a searchable asset:
full-text search across user prompts, assistant replies, reasoning, tool inputs/outputs, and
compaction summaries — without leaving the current page.

Current version **1.3.1** (2026-12-22) · [CHANGELOG](./CHANGELOG.md) ·
[Releases](https://github.com/DoubleRow/opencode-fine.search/releases)

- **Search**: exact-first — SQLite FTS5 trigram for queries of 3+ characters, plus a short-word
  FTS index for 1–2 character queries (e.g. CJK words); BM25 + segment/session RRF ranking.
- **Local & read-only**: the source `opencode.db` is opened read-only; the sidecar index lives at
  `~/.local/share/opencode-oc-search/index.db` (safe to delete and rebuild). Zero network calls,
  zero LLM calls at index or query time, zero runtime dependencies.
- **Two front ends**: Desktop GUI (non-modal search overlay + detail panel with read-only replay,
  Psychoscript contract 1.22, aligned with OpenCode **2.6.7**) and a terminal TUI (`/fs` two-pane
  route). Both share the same RPC: `search` / `read` / `summary` / `stream` / `status`.
- **CLI**: `./bin/oc-search <query> [--any] [--limit N] [--session ID] [--dir PATH] [--json]`.
- **Install**: `pnpm install` (dev-only dependencies), then add
  `"/path/to/opencode-fine.search/plugin"` to `"plugins"` in your OpenCode config. On first load,
  OpenCode 2.6.x Desktop asks you to confirm the plugin's `server-rpc` capability; after changing
  `plugin/gui/*`, re-approve trust and fully restart Desktop.
- **Links**: [Demo video (Chinese narration)](https://www.bilibili.com/video/BV1pd4t6XErW/) ·
  [MIT License](./LICENSE) · [中文详细说明见下文](#opencode-finesearch)
- **Limitations**: semantic (vector) search is not implemented; detailed docs, UI, and release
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

> 现状：GUI（Psychoscript）与 TUI 均已落地，自动化门禁 135 项测试全绿。
> 语义检索（向量 lane）**尚未实现**，当前只有精确 / 模糊检索；视频片尾也做了标注。

## 特性

- **跨会话全文**：用户提问、助手正文、思考过程、工具输入 / 输出；排除 base64 附件与文件正文。
- **精确优先**：FTS5 trigram（≥3 字符）+ 1–2 字短词 FTS 索引（隔字符 trigram，元数据缓存、首屏 snippet 懒读正文）。
- **本地闭环**：旁路索引，只读源库，查询期零模型调用；索引可删可重建。
- **只读回放**：命中会话整段分页加载，不写回源库。
- **GUI / TUI 共用一套 RPC**：`search` / `read` / `summary` / `stream` / `status`。
- **CLI 保留**：脚本与验收可直接调用 `./bin/oc-search`。

## 设计原则

| 原则 | 说明 |
| --- | --- |
| 精确优先 | FTS5 字面子串命中；BM25 只负责排序 |
| 零 LLM | 建库、查询、排序全程不调用模型 |
| 只读源库 | `opencode.db` 以 `readOnly` 打开 |
| 本地闭环 | 不联网；记忆摘要只读本机 `127.0.0.1:4747` |
| 可删可重建 | 索引是派生数据，损坏就重建 |
| 不伪装 | 索引缺失/降级必须显式提示，不返回「看似成功的空结果」 |

---

## 安装

前置：Node ≥ 22.5（使用内置 `node:sqlite`）、pnpm、OpenCode ≥ 2.2.5（开发与类型依赖已对齐 2.6.7）。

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

- 标题栏右侧**蓝色放大镜图标按钮**（`AddTitlebarItem`，`alwaysInTitlebar: true`；宿主将标题栏项渲染为纯图标，悬停提示「全文检索（Ctrl/Cmd+Shift+G）」）
- 命令面板：**全文检索：搜索全部会话**（`Ctrl/Cmd+Shift+G`）

### 交互

| 操作 | 行为 |
| --- | --- |
| 打开浮层 | 主界面不变暗，输入框自动聚焦并选中已有查询；标题栏按钮可再次点击关闭 |
| 输入 | 120ms 防抖调用本地 `search` RPC，结果按会话分组；新词立即清空旧结果与旧预览，加载中不可操作旧结果；旧响应按序号丢弃 |
| `↑` / `↓` / 悬停 | 只切换选中项，**右侧详情栏预览**（120ms 防抖），不切会话；到首尾停住；仅键盘导航滚动列表，悬停不驱动滚动 |
| `Enter` / 点击结果 | **两段式**：第一次在右侧展开该会话只读回放（命中处锚定），浮层保持打开；同一条再按一次才在标签页打开命中会话并关闭浮层 |
| 展开为只读回放 | 预览里点「展开为只读回放 ›」进入回放；「返回预览」退回摘要/原文预览 |
| `Esc` / 点击浮层外 | 关闭浮层（不影响右侧详情栏）；浮层遮罩让出详情栏宽度，面板可点击/滚动 |
| 筛选条 | `ui.segmented` 切换「全部 / 回答 / 工具 / 思考 / 提问」；保持输入并回到第一条；当前筛选无命中时清空预览 |
| 浮层宽度 | 按可用窗口宽度计算，最宽 720px；右侧详情栏展开/收起/拖宽时轮询重算并自动避让 |
| RPC 超时 | 统一 35 秒（sidecar 单次上限 30 秒，先返回真实超时原因）；失败显示错误可重试，关闭浮层取消在途搜索并丢弃迟到响应 |

### 详情栏

- 项目 / 时间 / 命中类型、会话标题与 `[类型]` `[tool]` `[查询：…]` 标记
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
| L2 语义 | `opencode-mem` 向量检索 | **未实现**（仅摘要读取） |

### RPC

`search` / `read` / `summary` / `stream` / `status`，由 server 插件注册、
Node sidecar（`plugin/worker.mjs`）执行。GUI 与 TUI 复用同一套接口；GUI 通过
`Server.RpcAsync("opencode-fine.search", method, input)` 调用并解包 `{ output }` 响应。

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

sidecar 子命令：`status` / `sync` / `search` / `read` / `summary` / `stream` / `serve`。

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
plugin/index.ts        server 插件：RPC 注册与事件同步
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
pnpm test            # node --test，135 项
```

运行时依赖为 0；`devDependencies` 只用于类型与 lint。Psychoscript GUI 零构建（`plugin/gui/` 源文件
由 Desktop 直接加载，新增/修改后重载插件即可，无需 Vite / Electron）。

---

## 已知限制

- Desktop GUI 依赖 OpenCode 2.6.x 的 Psychoscript 实验 API（contract 1.22）；首次加载需在桌面端确认
  插件来源与 `server-rpc` 能力，升级宿主后需回归。
- 语义检索（向量 lane）未实现，不要按「已支持语义」使用。
- 原文可能已被 OpenCode 截断，索引无法恢复。
- `opencode.db` 中 V1 旧表数据量极少（本机 `message` 4 行），未纳入索引。
- TUI 插件 API 仍为 experimental，升级 OpenCode 后需要回归。
- 左侧会话列表无法由插件写入，因此不做「搜索时同步高亮侧栏」。

## 变更记录

见 [CHANGELOG.md](./CHANGELOG.md)。

## 许可

[MIT](./LICENSE)