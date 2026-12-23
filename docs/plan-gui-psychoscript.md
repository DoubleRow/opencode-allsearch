# Psychoscript Desktop GUI（v1.3.0）实施记录

> 状态：代码、依赖对齐、自动化门禁（实施时为 135 项；当前测试数以 `pnpm test` 实跑为准）与真机入口加载已完成（干净 Desktop 进程
> 实测标题栏放大镜按钮注册并可打开浮层；首次信任弹窗已在 OpenCode Desktop 2.6.4 由用户
> 确认）。升级依赖或修改 `plugin/gui/*` 后修订号变化，需在 2.6.x Desktop 重新确认信任并
> **完全退出重启**（仅点 Reload 可能不加载新窗口实例）。
> 1.3.1 依赖对齐 2.6.7，不改 `plugin/gui/*`，无需重新确认信任。

## 1. 背景

OpenCode 2.6.0 起 Desktop 改用 Rune / Psychoscript GUI，旧的 legacy Electron `.cjs`
（`@opencode/plugin/gui` + Vite 构建）不再加载。1.2.5 已把旧 SolidJS GUI 移到
`legacy/gui-solid/`，并从构建/类型检查链退役。

1.3.0 以 contract 1.22 重写 Desktop GUI：`plugin/gui/plugin.toml` + 零构建 `init.ts`。
首版桌面端可用后按旧 GUI（`legacy/gui-solid/`）的交互模式重写浮层、预览与回放逻辑，
随后按 2.6.6 对齐并修复一轮 UI 状态/布局/焦点/回放缺陷。

## 2. 依赖与宿主对齐（P0）

| 项 | 结果 |
| --- | --- |
| 本机宿主 | `opencode v2.6.6`；npm 最新 `@opencode/plugin` 同为 2.6.6 |
| 依赖对齐 | `@opencode/{client,plugin,theme}` 2.6.4 → **2.6.6**；`plugin/package.json` peer `@opencode/plugin` → 2.6.6；`@opentui/*` 维持 0.9.18、`effect` 4.1.0、`solid-js` 1.9.18 |
| 2.6.4 → 2.6.6 差异 | `@opencode/plugin` 仅版本号/依赖/一条 JSDoc 注释变化，无 API 破坏；官方 GUI 文档与 contract 仍为 **1.22** |
| 2.6.6 → 2.6.7（1.3.1） | 宿主 `opencode v2.6.7`；插件契约 1.22 → 1.23（仅新增 `Video.SetRate`、`Audio.Position/Seek/SetRate` 等音视频 API，本项目未使用）；`@opencode/{client,plugin,theme}` 2.6.6 → **2.6.7**，peer 同步 2.6.7；`@opentui/*` 维持 0.9.18；`plugin.toml` 保持 `contract = "1.22"`（1.x 同大版本兼容、较旧契约不告警，且不改 `plugin/gui/*` 避免桌面端重新确认信任） |
| lock / 供应链 | `pnpm install` 更新 lock；`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 追加 2.6.6 系列包 |
| 官方 2.6.6 相关变化 | `GET /api/plugin/gui` 支持拉取插件文件、Web/远程 server 支持；当前本地插件路径不受影响 |
| 包导出 | `plugin/package.json` 的 `./gui-experimental` → `./gui/plugin.toml`；`plugin/gui/plugin.toml` `id=opencode-allsearch`、`contract=1.22`、`entry=init.ts`、`capabilities=["server-rpc"]` |
| RPC 路由 | 经本机 HTTP 实测：`POST /api/rpc/opencode-allsearch/status` body `{"input":{}}` 返回 `{"output":{…}}`；未知方法返回 HTTP 400 `RpcError`。GUI `callRpc()` 解包 `output` 并把错误 message/reason 显示到界面 |
| `Server.RpcAsync` | 签名 `RpcAsync<T,TInput>(rpcId, method, input?, options?)`；`ServerRequestOptions.timeout` 为秒（1–300），GUI 统一传 35，sidecar 单次上限 30 秒先返回真实超时原因 |
| 类型检查 | `pnpm typecheck:gui` 通过（`extends @opencode/plugin/gui-experimental/tsconfig.json`） |
| 真机探针（待用户复验） | `window.overlay` 是否稳定传 `width/height`、面板动画期 `PanelState/SideWidth` 时序、IME 组合态、`view.Memo` 真实重绘节奏 |
| 索引 schema | v7：新增 `segment_session_kind_ts` 摘要复合索引、`segment_short_fts` 1–2 字短词索引（隔字符 trigram/detail=none/contentless_delete）、`segment_meta` 窄元数据表；旧索引写打开自动补建/回填，无重建。worker 启动 warm 元数据缓存，搜索首屏 `snippetLimit=10`，其余选中用 `read` 补正文；后台同步在独立子进程跑 |

## 3. 实现结构（P4 拆分后）

```text
plugin/gui/
├── plugin.toml        清单（schema 指向根 node_modules）
├── tsconfig.json      extends @opencode/plugin/gui-experimental/tsconfig.json
├── init.ts            控制器：状态、RPC 超时、信号、定时器/序号、事件接线与贡献注册
├── types.ts           GuiState / StreamState / SummaryEntry 等类型
├── model.ts           纯逻辑（筛选/selection/折叠/截断/高亮/回放分页/消息分组/几何/长文本分页）
├── view-shared.ts     通用节点（rich/line/code/info/loader/error/empty）
├── view-overlay.ts    搜索浮层渲染
├── view-stream.ts     只读回放渲染
└── view-detail.ts     详情面板渲染（含摘要/原文/回放外壳）
tests/
├── gui-psychoscript.test.mjs  纯逻辑与清单/导出约束（9 项）
└── gui-runtime.test.mjs       宿主模拟驱动 init.ts 的交互（6 项）
```

- **入口**：`AddSlot`（id `search-header`，at `session.header`，order 5，`glasses` 眼镜图标 +「全文」文字按钮，悬停提示「全文检索全部会话（Ctrl/Cmd+Shift+G）」）、`AddCommand`（id `search`，bind `mod+shift+g`；id `status` 自检）。会话顶部动作区带 `header_surfaces_version` 与槽位版本，避免桌面端 2.6.7 垂直布局标题栏缓存不刷新导致的图标时有时无。
- **浮层**：`AddSlot({ id:"search-overlay", at:"window.overlay" })`；`ui.frame` 卡片用 `pin`
  计算落位（`overlayLayout`：最宽 720、避让右侧详情栏、`cardTop` 随窗口高收缩、
  `chromeHeight` 按筛选条是否换行计算 `listMaxHeight`）；透明遮罩 `pin.right = 面板宽度`，
  让出详情栏可点击/滚动。`ui.field`（`ctx.CreateEditor`）`keys` 转交 `Editor.KeyPressed`，
  `onSubmit` 与卡片 `onKey` 的 `Enter` 走两段式 `openActive`；`ui.segmented` 类型筛选 +
  `ui.virtualList` 结果行（`estimatedRowHeight:48`、`version` 内容版本 + `rowVersions` 行版本）。
- **状态正确性**：
  - 新查询立即清空旧结果与旧预览（`itemsRev++`、`clearPreview()`），加载期 `Enter`/点击/
    悬停不会操作旧命中；RPC 序号丢弃过期响应。
  - 关闭浮层取消防抖并递增 `searchSeq`，在途搜索响应丢弃；`loading` 重置为 `idle`，重开
    自动重新搜索。
  - 延迟选中回调校验 `selectSeq + query + filter + hostId + segmentId`，任何关闭/改词/筛选/
    改会话/清预览都会作废旧回调。
  - 浮层 Memo 版本只含浮层状态与几何，不随预览摘要/原文加载重建列表；结果列表
    `scrollToIndex` 只由键盘导航/新搜索/筛选驱动，悬停置空且不滚动。
- **焦点**：打开浮层/打开面板/切筛选后调用 `requestEditorFocus`，按 0/20/60/140ms 有界
  重试并检查 `editor.Focused()`；关闭时递增 `focusSeq` 并 `Blur`。卡片 `frame` 与详情根
  `frame` 均支持 `Enter/Escape/↑/↓`（焦点不在输入框时可用）。
- **面板几何**：浮层打开期间每 150ms 轻量读取路由会话的 `PanelState`/`SideWidth`，签名
  变化才 `refresh()`，覆盖面板动画、收起与用户拖宽；不再依赖单次 360ms 定时。
- **两段式 Enter / 点击**：第一次在右侧展开只读回放（命中处锚定，浮层保持打开）；同一条
  再按/再点一次才 `Tabs.Open` 打开会话；首页无 routed 会话直接打开。打开会话成功后统一
  `closeOverlay()` + `clearPreview()`（从浮层、详情面板或回放触发都关闭浮层并清旧选中）。
  `serverForSession` 依次查已开标签、`Sessions.Get`、`Sessions.Open`、已列 server、本机。
- **详情面板**：`AddPanel({ id:"detail", title:"详情", icon:"magnifying-glass", order:20,
  mobile:{title:"详情", order:20, kind:"drawer", icon:"magnifying-glass"} })`。
  `Layout.OpenPanel("detail", { sessionId: routed.id, mode:"select" })`（仅未 visible 时），
  `task.defer` 把焦点还给搜索框。摘要改会话级 `Map<string, SummaryEntry>` 缓存：同会话切
  命中/切回不重复请求，换会话显示自己的加载/错误态，不把旧会话摘要挂在标题下；原文按片段
  请求，同会话切换保留旧原文淡化过渡，换会话不显示旧内容。`Tabs.Open` 失败 `Toast.Error`；
  复制用 `System.CopyText` + `Toast.Success`。
- **只读回放**：`stream` 40 条/页；`groupStreamItems` 按 messageId 分块、`blockKind` 取
  主角色（用户 > 助手 > 首条）；`ui.virtualList` 行为「加载更早 + 消息块 + 加载更多」，
  `scrollToIndex` 初始锚定命中块，`onVisibleRows` 记录首可见行；加载更早合并后先把原
  首可见行按新增块数平移再设 `scrollToIndex`，保持阅读位置；`hasMoreAfter(offset, loaded,
  total)` 重新推导更后状态。命中为 `reasoning` 时自动加入 `openThink`；单条 2000 字截断
  可 `read` 展开全文，展开后按 `paginateText` 每 120 段渲染（超长行每 2000 字分块），
  「继续显示」递增 `fullLimit`；初始加载失败与分页失败分开，分页失败在面板内显式报错，
  重试只重放失败方向，不整段重载。
- **响应式**：`renderDetail` / 回放顶栏使用 `PanelProps.width`/`placement`；窄宽或移动端
  抽屉隐藏次要提示与计数、项目与时间纵向排列、按钮栏/顶栏允许换行。
- **高亮 / 方向**：`ui.rich`（命中段 `color:"accent", bold:true`），不复用 CSS / DOM；
  垂直 `ui.col`、水平 `ui.row`，`ui.box` 只用于分层/绝对定位。
- **不迁移**：`plugin/palette-search.ts`（旧原生 `session.list` 补丁默认关闭，仅保留测试）。

## 4. 验收门禁（本轮真实输出）

```text
pnpm typecheck       → 通过（tsc --noEmit，exit 0）
pnpm typecheck:gui   → 通过（tsc --noEmit -p plugin/gui/tsconfig.json，exit 0）
pnpm lint            → 通过（oxlint plugin lib tests bin，0 告警）
pnpm test            → tests 135 / pass 135 / fail 0
```

## 5. 问题定位与修复对应（P1–P4）

| 缺陷 | 修复 |
| --- | --- |
| 新词加载期旧结果仍可 Enter/悬停 | 发起搜索即清空结果与预览，`searchState !== ready` 时拒绝打开；序号丢弃过期响应 |
| 延迟选中回调捕获旧 query/hits | `selectSeq + query + filter + hostId + segmentId` 全量校验，定时器清理即失效 |
| 单槽摘要残留/重复请求 | 会话级 Map 缓存 + 每会话 token；换会话显示自身 loading，不显示旧会话内容 |
| 换会话残留旧原文 | 记录 `readSessionId`，仅同会话切换命中展示淡化旧原文 |
| RPC 无超时、关闭不取消 | `ServerRequestOptions.timeout`；关闭浮层清防抖、递增序号、loading→idle 可重开 |
| 面板/回放打开会话浮层不关 | `openSession` 统一关浮层并清选中 |
| 浮层 `top:64`/chrome 132/单次 360ms | `overlayLayout` 计算 `cardTop`/`chromeHeight`/`listMaxHeight`；150ms 轻量轮询面板签名 |
| 焦点靠 30/360ms 拼接 | 有界重试聚焦 + `focusSeq` + 面板/筛选/关闭路径统一处理；卡片与详情根补 `Enter` |
| 悬停抖动/预览触发整列表重建 | `scrollToIndex` 仅键盘/搜索/筛选更新；浮层 Memo 版本剥离预览加载；`version + rowVersions` |
| 命中 `reasoning` 初始折叠不可见 | 初始加载检测锚点为思考片段时自动展开 |
| 加载更早后位置跳/分页失败整段重载 | `onVisibleRows` 记录首可见行，prepend 按新增块数平移 `scrollToIndex`；独立 `pageError` + 只重试失败页 |
| 窄面板/移动端溢出 | 使用 `props.width`/`placement` 切换紧凑布局与换行 |
| 展开全文单行生成海量节点 | `paginateText` 分段/分块，默认 120 段 +「继续显示」 |
| 单文件 2022 行 | 拆分 `init.ts` 控制器 / `types.ts` / `view-shared/overlay/stream/detail.ts` |
| 冷盘摘要/原文超时（2.6.6 真机复验暴露） | 摘要 `segmentText` 查询缺 `(session_id, kind, ts, id)` 索引，SQLite 按 `segment_kind` 全扫 + 临时排序，冷盘同步阻塞 worker，10s 超时同时打断摘要与原文；`lib/index-db.mjs` 增加 `segment_session_kind_ts`（旧索引写打开自动 `CREATE INDEX IF NOT EXISTS`，无需重建）；GUI RPC 超时从 10/20s 统一为 35s（sidecar 30s 先回真实原因） |

## 6. 桌面端人工验收清单（待用户复验）

1. 完全退出重启 Desktop，在 Settings > Extensions > Plugins 重新确认本地插件信任/授权
   （依赖与 `plugin/gui/*` 已变更）；确认无旧导出告警。
2. 会话顶部标题行动作区出现 `glasses` 眼镜图标 +「全文」按钮（沿用旧 GUI 样式，悬停提示 `全文检索全部会话（Ctrl/Cmd+Shift+G）`）；命令
   面板可搜「全文检索：搜索全部会话」；`Ctrl/Cmd+Shift+G` 打开浮层，主界面不变暗、输入框
   立即获得焦点；已有查询时自动全选。
3. 输入「连接池」出结果；改词瞬间旧结果消失并显示加载中，加载期间按 `Enter` 不会打开旧
   命中；`↑↓` 与鼠标悬停切换选中，右侧详情栏同步项目/摘要/原文/来源。
4. 悬停结果行时列表不被自动滚动；`↑↓` 键盘移动时列表才跟随滚动且不抢走焦点。
5. `Enter` / 点击结果：第一次在右侧展开「全文检索 · 回放」（命中消息有「命中」标记并
   滚到可见处），浮层保持打开；同一条再次 `Enter` / 点击才打开会话标签并关闭浮层。
6. 浮层打开时点击/滚动右侧面板可用（遮罩不挡面板）；拖宽/收起面板或改窗口大小时浮层
   卡片自动避让、不压住面板。
7. 详情栏预览：同会话切命中不重复拉摘要、切回已加载会话不重复拉摘要，换会话加载中不
   显示旧会话摘要/原文；「展开为只读回放 ›」/「返回预览」；20 行折叠/展开；上一条/下一条；
   复制原文；「打开会话」成功后浮层关闭且旧预览清空；X 关闭面板。
8. 回放：按消息分组显示用户/助手/思考/工具/系统；命中思考片段时自动展开；加载更早后
   阅读位置不跳、加载更后状态仍正确；展开全文/继续显示/收起；分页失败在面板内显示错误，
   点重试只重放该页；断开 sidecar 时初始加载失败可重新加载。
9. 输入「向量」或「检测」2 字查询应快速出结果（走短词索引）；首屏前 10 条有命中
   snippet，其余行显示「选中查看命中上下文」，悬停/选中由详情 `read` 补原文；筛选切到
   无命中的类型时显示空态并清空预览。
10. 断网/索引缺失/索引损坏时显示显式错误（`index_error` / `not_ready` / 超时），不显示
    伪空结果；窄面板/移动端抽屉按钮不溢出。
11. 重载插件后状态不残留；检查 `ps -eo args | grep 'worker.mjs --serve'` 仍只有 1 个共享 worker。

## 7. 已知风险 / 若真机实测不符

- 若桌面端实测提示 `entry = init.ts` / 相对 `import` 模块加载与该 contract 不符：记录
  原始宿主日志与现象后停下汇报，不修改 `~/.config/opencode/*`、不绕过信任弹窗。
- 若 `window.overlay` 不改传宽高、`view.Memo` 不以版本字符串缓存、或 `ui.virtualList`
  的 `scrollToIndex` 不随 prop 变化触发滚动：按实测结果调整 `overlayLayout` 回退与滚动
  策略（备选 `Layout.ScrollSet` / 两阶段索引）；当前实现按契约与宿主模拟测试验证。
- 面板宽度轮询为 150ms 轻量采样（仅浮层打开时）；若真机发现拖宽响应仍慢，再评估增加
  宿主信号或缩短间隔。
- 1–2 字查询已改为 `segment_short_fts`（隔字符 trigram，detail=none，contentless_delete）
  并带窄元数据缓存；首屏只读 10 条正文 snippet（其余选中预览时补）。首次冷盘查询/新进程
  预热仍有一次 FTS 索引与少量随机读成本；持续使用时命中缓存进入亚秒级。若后续仍觉冷首查
  偏慢，再评估常驻内存文本缓存/独立 SSD。
- 旧 `legacy/gui-solid/` 仅留档，默认在后续版本删除。
