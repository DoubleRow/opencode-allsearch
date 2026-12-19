# Psychoscript Desktop GUI（v1.3.0）实施记录

> 状态：代码与自动化门禁已落地；**桌面端正在做真机交互复验**（首次加载信任弹窗
> 已在 OpenCode Desktop 2.6.4 由用户确认；检索/索引核心未改动）。

## 1. 背景

OpenCode 2.6.0 起 Desktop 改用 Rune / Psychoscript GUI，旧的 legacy Electron `.cjs`
（`@opencode/plugin/gui` + Vite 构建）不再加载。1.2.5 已把旧 SolidJS GUI 移到
`legacy/gui-solid/`，并从构建/类型检查链退役。

1.3.0 以 contract 1.22 重写 Desktop GUI：`plugin/gui/plugin.toml` + 零构建 `init.ts`。
首版桌面端可用后按旧 GUI（`legacy/gui-solid/`）的交互模式重写了浮层、预览与回放逻辑。

## 2. M0 真机 Spike 结论（已确认 / 待复验）

| 项 | 结果 |
| --- | --- |
| 宿主版本 | `opencode v2.6.4`（server/TUI/CLI 正常） |
| 包导出 | `plugin/package.json` 的 `./gui-experimental` → `./gui/plugin.toml`；`plugin/gui/plugin.toml` `id=opencode-fine-search`、`contract=1.22`、`entry=init.ts`、`capabilities=["server-rpc"]` |
| RPC 路由 | 经本机 HTTP 实测：`POST /api/rpc/opencode-fine.search/status` body `{"input":{}}` 返回 `{"output":{…}}`；未知方法返回 HTTP 400 `{"_tag":"RpcError","type":"rpc.method_not_found","message":"..."}`。GUI `callRpc()` 解包 `output` 并把错误 message/reason 显示到界面 |
| `Server.RpcAsync` | 类型声明（contract 1.22）签名 `RpcAsync<T,TInput>(rpcId, method, input?, options?) => Promise<ServerResponse<T>>`；`ServerResponse.ok/json/status/error`。桌面端实际调用已可用 |
| 类型检查 | `pnpm typecheck:gui` 通过（`extends @opencode/plugin/gui-experimental/tsconfig.json`，ambient `UiNode`/`View`/`WindowContext` 类型） |
| GUI 加载/信任弹窗 | 用户确认后已可加载；重启 Desktop 后 `/api/plugin/gui?id=opencode-fine-search` 返回 `plugin/gui/plugin.toml`，旧导出告警消失 |
| 交互重写 | 按旧 SolidJS GUI 的交互重写（见 §3、§5）；真实坐标、焦点恢复、虚拟列表锚定、面板开合仍需桌面端复验 |

## 3. 实现结构（交互重写后）

```text
plugin/gui/
├── plugin.toml   清单（schema 指向根 node_modules）
├── tsconfig.json extends @opencode/plugin/gui-experimental/tsconfig.json
├── init.ts       defineWindow：状态、RPC、信号、窗口/面板/命令/标题栏注册与 ui.* 渲染
└── model.ts      纯逻辑（筛选/selection/折叠/截断/高亮/回放分页/消息分组/浮层几何）
tests/
├── gui-psychoscript.test.mjs  纯逻辑与清单/导出约束（8 项）
└── gui-runtime.test.mjs       宿主模拟驱动 init.ts 的浮层/预览/两段式 Enter/回放（2 项）
```

- **入口**：`AddTitlebarItem`（id `search`，`alwaysInTitlebar: true`，magnifying-glass /
  「全文」）、`AddCommand`（id `search`，bind `mod+shift+g`；id `status` 自检）。
- **浮层**：`AddSlot({ id:"search-overlay", at:"window.overlay" })`；`ui.frame` 卡片用 `pin`
  计算落位（`overlayLayout`：最宽 720、避让右侧详情栏、maxH 为窗口 74% 上限）；
  透明遮罩 `pin.right = 面板宽度`，只覆盖左侧可点击关闭，让出详情栏可交互。
  `ui.field`（`ctx.CreateEditor`；`keys:["ArrowUp","ArrowDown","Escape"]` 转交
  `Editor.KeyPressed`，`onSubmit` 走两段式）+ `ui.segmented` 类型筛选 +
  `ui.virtualList` 结果行（`estimatedRowHeight:48`，`scrollToIndex:active`，悬停/↑↓ 120ms
  防抖预览）。`Esc` 同时挂在卡片 `frame` 的 `keys` 上，输入框聚焦时由 Editor.KeyPressed 处理。
- **两段式 Enter / 点击**：第一次在右侧展开只读回放（命中处锚定，浮层保持打开）；同一条
  再按/再点一次才 `Tabs.Open` 打开会话并关闭浮层；首页无 routed 会话时直接打开。
  `serverForSession` 依次查已开标签、`Sessions.Get`、`Sessions.Open`、已列 server，最后本机。
- **详情面板**：`AddPanel({ id:"detail", title:"详情", icon:"magnifying-glass", order:20,
  mobile:{title:"详情", order:20, kind:"drawer", icon:"magnifying-glass"} })`。
  `ui.frame` 根（`focusable` + `keys:["Escape","ArrowUp","ArrowDown"]`）；选中命中时
  `Layout.OpenPanel("detail", { sessionId: routed.id, mode:"select" })`（仅未 visible 时），
  随后 `task.defer` 把焦点还给搜索框，避免打开面板打断输入。
- **数据**：`summary` 按会话缓存（同会话切命中不重复请求），`read` 按片段请求；各自 token
  丢弃过期响应；换会话/换命中期间旧内容淡化（opacity 0.55）避免闪烁。`Tabs.Open` 失败
  `Toast.Error`；复制用 `System.CopyText` + `Toast.Success`。
- **只读回放**：`stream` 40 条/页；`groupStreamItems` 按 messageId 分块、`blockKind`
  取主角色（用户 > 助手 > 首条）；`ui.virtualList` 以「加载更早 + 消息块 + 加载更多」为行，
  `scrollToIndex` 初始锚定命中消息块；加载更早后合并 40+40 并按
  `hasMoreAfter(offset, loaded, total)` 重新推导更后状态（不再被更早页 `hasMore` 覆盖）。
  思考默认收起，单条 2000 字截断可 `read` 展开全文/收起；分页失败面板内显式报错可重载。
- **高亮**：`ui.rich`（命中段 `color:"accent", bold:true`），不复用 CSS / DOM。
- **节点方向**：垂直栈用 `ui.col`、水平栈用 `ui.row`，`ui.box` 只用于分层/绝对定位
  （旧草图曾用 `ui.box` 叠放多行，会导致文字重叠）。
- **不迁移**：`plugin/palette-search.ts`（旧原生 `session.list` 补丁默认关闭，仅保留测试）。

## 4. 验收门禁（本轮真实输出）

```text
pnpm typecheck       → 通过（tsc --noEmit，exit 0）
pnpm typecheck:gui   → 通过（tsc --noEmit -p plugin/gui/tsconfig.json，exit 0）
pnpm lint            → 通过（oxlint plugin lib tests bin，0 告警）
pnpm test            → tests 127 / pass 127 / fail 0
node plugin/worker.mjs status → 就绪，索引可用
```

## 5. 桌面端人工验收清单（待用户复验）

1. 重启 Desktop（或 Settings > Extensions > Plugins 点 Reload），确认插件仍加载且无旧导出告警。
2. 标题栏出现「全文」入口；命令面板可搜「全文检索：搜索全部会话」；`Ctrl/Cmd+Shift+G`
   打开浮层，主界面不变暗、输入框获得焦点；已有查询时自动全选。
3. 输入「连接池」出结果：`↑↓` 与鼠标悬停切换选中，右侧详情栏同步项目/摘要/原文/来源；
   列表跟随选中滚动且不因此抢走焦点；`Esc` 或点击浮层外关闭浮层。
4. `Enter` / 点击结果：第一次在右侧展开「全文检索 · 回放」（命中消息有「命中」标记并滚到
   可见处），浮层保持打开；同一条再次 `Enter` / 点击才打开会话标签并关闭浮层。
5. 浮层打开时点击/滚动右侧面板可用（遮罩不挡面板）；浮层卡片不压住右侧面板。
6. 详情栏预览：「展开为只读回放 ›」进入回放、返回预览；20 行折叠/展开；上一条/下一条
   切换命中（同会话不重复拉摘要）；复制原文成功；打开会话成功；X 关闭面板。
7. 回放：按消息分组显示用户/助手/思考/工具/系统；初始定位命中；加载更早/加载更多都可用；
   思考默认收起可展开；截断条可展开全文/收起；分页失败显示错误并可重载。
8. 输入「向量」2 字查询走 LIKE 命中且不卡死；筛选切到无命中的类型时显示空态并清空预览。
9. 断网/索引缺失/索引损坏时显示显式错误（`index_error` / `not_ready`），不显示伪空结果。
10. 重载插件后状态不残留；检查 `ps -eo args | grep 'worker.mjs --serve'` 仍只有 1 个共享 worker。

## 6. 已知风险 / 若真机实测不符

- 若桌面端实测提示 `entry = init.ts` / `import` 模块加载与该 contract 不符（例如只接受
  CommonJS `.js`）、`window.overlay` 尺寸或 `Layout.OpenPanel`/`Tabs.Open` 行为与预期不同：
  记录原始宿主日志与现象后停下汇报，不修改 `~/.config/opencode/*`、不绕过信任弹窗。
- 若 `ui.virtualList` 初始 `scrollToIndex` 不触发滚动或 prepend 后位置跳动，按契约改用
  两阶段设置（先 ready 后设 target）或 `Layout.ScrollSet` 方案复验。
- 旧 `legacy/gui-solid/` 仅留档，默认在后续版本删除。
