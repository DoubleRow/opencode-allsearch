# Psychoscript Desktop GUI（v1.3.0）实施记录

> 状态：代码与自动化门禁已落地；**桌面端真机加载与交互待用户验收**（首次加载信任弹窗
> 需本人在 OpenCode Desktop 2.6.4 确认）。检索/索引核心未改动。

## 1. 背景

OpenCode 2.6.0 起 Desktop 改用 Rune / Psychoscript GUI，旧的 legacy Electron `.cjs`
（`@opencode/plugin/gui` + Vite 构建）不再加载。1.2.5 已把旧 SolidJS GUI 移到
`legacy/gui-solid/`，并从构建/类型检查链退役。

1.3.0 以 contract 1.22 重写 Desktop GUI：`plugin/gui/plugin.toml` + 零构建 `init.ts`。

## 2. M0 真机 Spike 结论（已确认 / 待确认）

| 项 | 结果 |
| --- | --- |
| 宿主版本 | `opencode v2.6.4`（server/TUI/CLI 正常，日志曾提示旧 `.cjs` GUI 被忽略） |
| 包导出 | `plugin/package.json` 的 `./gui-experimental` → `./gui/plugin.toml`；`plugin/gui/plugin.toml` `id=opencode-fine-search`、`contract=1.22`、`entry=init.ts`、`capabilities=["server-rpc"]` |
| RPC 路由 | 经本机 HTTP 实测：`POST /api/rpc/opencode-fine.search/status` body `{"input":{}}` 返回 `{"output":{…}}`；未知方法返回 HTTP 400 `{"_tag":"RpcError","type":"rpc.method_not_found","message":"..."}`。GUI `callRpc()` 解包 `output` 并把错误 message/reason 显示到界面 |
| `Server.RpcAsync` | 类型声明（contract 1.22）签名 `RpcAsync<T,TInput>(rpcId, method, input?, options?) => Promise<ServerResponse<T>>`；`ServerResponse.ok/json/status/error`。桌面端实际调用仍待用户点信任后复验 |
| 类型检查 | `pnpm typecheck:gui` 通过（`extends @opencode/plugin/gui-experimental/tsconfig.json`，ambient `UiNode`/`View`/`WindowContext` 类型） |
| GUI 加载/信任弹窗 | **【未验】** 当前运行中的 Desktop 进程缓存了旧 `plugin/package.json` 导出（`opencode reload` 日志仍解析到已删除的 `dist/gui-experimental.cjs`）；需重启 Desktop 或 Settings > Extensions > Plugins > Reload 后，由用户本人确认来源/能力弹窗 |
| `window.overlay` 布局 / `Tabs.Open` / `Layout.OpenPanel` / `System.CopyText` | 均按 contract 1.22 类型实现；真实坐标、焦点不抢占、面板开合行为待桌面端验收 |

## 3. 实现结构

```text
plugin/gui/
├── plugin.toml   清单（schema 指向根 node_modules）
├── tsconfig.json extends @opencode/plugin/gui-experimental/tsconfig.json
├── init.ts       defineWindow：状态、RPC、信号、窗口/面板/命令/标题栏注册与 ui.* 渲染
└── model.ts      纯逻辑（筛选/selection/折叠/截断/高亮/回放分页），tests/gui-psychoscript.test.mjs 覆盖
```

- **入口**：`AddTitlebarItem`（id `search`，`alwaysInTitlebar: true`，magnifying-glass /
  「全文」）、`AddCommand`（id `search`，bind `mod+shift+g`；id `status` 自检）。
- **浮层**：`AddSlot({ id:"search-overlay", at:"window.overlay" })`；`ui.frame` 卡片 +
  `ui.field`（`ctx.CreateEditor`；`keys:["ArrowUp","ArrowDown","Escape"]` 转交
  `Editor.KeyPressed`，`onSubmit` 打开当前命中）+ `ui.segmented` 类型筛选 +
  `ui.virtualList` 结果行（`estimatedRowHeight:48`，`scrollToIndex:active`）。
  Esc 同时挂在卡片 `frame` 的 `keys` 上，输入框聚焦时由 Editor.KeyPressed 处理。
- **详情面板**：`AddPanel({ id:"detail", title:"详情", icon:"magnifying-glass", order:20,
  mobile:{title:"详情", order:20, kind:"drawer", icon:"magnifying-glass"} })`。
  `ui.frame` 根（`focusable` + `keys:["Escape","ArrowUp","ArrowDown"]`）；选中命中时
  `Layout.OpenPanel("detail", { sessionId: routed.id, mode:"select" })`（仅未 visible 时），
  随后 `task.defer` 把焦点还给搜索框，避免打开面板打断输入。
- **数据**：`summary` + `read` 并行加载（各自 token 丢弃过期响应）；`Tabs.Open({ sessionId,
  server: session?.serverId, focus:true })` 打开会话，失败 `Toast.Error`；复制用
  `System.CopyText` + `Toast.Success`；只读回放 `stream` 40 条/页，`mergeStreamItems`
  按 `(ts, segmentId)` 排序合并，思考默认收起，单条 2000 字截断可 `read` 展开。
- **高亮**：`ui.rich`（命中段 `color:"accent", bold:true`），不复用 CSS / DOM。
- **不迁移**：`plugin/palette-search.ts`（旧原生 `session.list` 补丁默认关闭，仅保留测试）。

## 4. 验收门禁（本轮真实输出）

```text
pnpm typecheck       → 通过（tsc --noEmit，exit 0）
pnpm typecheck:gui   → 通过（tsc --noEmit -p plugin/gui/tsconfig.json，exit 0）
pnpm lint            → 通过（oxlint plugin lib tests bin，0 告警）
pnpm test            → tests 123 / pass 123 / fail 0
node plugin/worker.mjs status → 就绪，索引可用
```

## 5. 桌面端人工验收清单（待用户执行）

1. 重启 OpenCode Desktop 2.6.4（或 Settings > Extensions > Plugins 重新加载本地插件），
   在信任弹窗核对来源 `.../opencode-fine.search/plugin` 与能力 `server-rpc` 后确认。
2. 标题栏出现「全文」入口；命令面板可搜「全文检索：搜索全部会话」；`Ctrl/Cmd+Shift+G`
   打开浮层，主界面不变暗、输入框获得焦点。
3. 输入「连接池」出结果，`↑↓` 切换时右侧详情栏同步摘要/原文/来源；`Enter` 打开会话并关闭浮层；
   `Esc` 关闭浮层。
4. 输入「向量」2 字查询走 LIKE 命中且不卡死。
5. 详情栏：20 行折叠/展开、高亮、上一条/下一条、复制原文成功、打开会话成功；
   「展开为只读回放」分页、加载更早/更后、思考收起、展开全文、返回预览。
6. 断网/索引缺失/索引损坏时显示显式错误（`index_error` / `not_ready`），不显示伪空结果。
7. 重载插件后状态不残留；检查 `ps -eo args | grep 'worker.mjs --serve'` 仍只有 1 个共享 worker。

## 6. 已知风险 / 若 M0 实测不符

- 若桌面端实测提示 `entry = init.ts` / `import` 模块加载与该 contract 不符（例如只接受
  CommonJS `.js`）、`window.overlay` 尺寸或 `Layout.OpenPanel`/`Tabs.Open` 行为与预期不同：
  记录原始宿主日志与现象后停下汇报，不修改 `~/.config/opencode/*`、不绕过信任弹窗。
- 旧 `legacy/gui-solid/` 仅留档，默认在后续版本删除。
