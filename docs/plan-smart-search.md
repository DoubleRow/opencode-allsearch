# 大模型模糊搜索（智能模糊）方案与验收记录

## 目标与边界

- GUI 搜索浮层新增独立「精确 / 智能模糊」开关，默认关闭；关闭时精确 `search` 的 RPC、时效与结果完全不变，TUI/CLI 不受影响。
- 开启后用户用自然语言描述查询，本地先拆词，模型猜词并做索引校验/分组宽召回，再本地扩段、由宿主当前配置的模型精筛；结果复用现有预览/高亮/只读回放/打开会话。
- 不依赖 opencode-mem/向量插件，不做本地向量推理，不新增运行时依赖，不改索引 schema，不写 `opencode.db`。
- 仅当用户显式开启智能模糊时，才把**原始查询 + 猜词输出/有限候选片段**发给宿主模型；禁止全库上传。
- 单次查询硬上限：最多 2 次模型调用（猜词规划 + 精筛）、宽召回 ≤96 条候选（短片段 ≤200 字）、精读 ≤24 条 × ≤1200 字；猜词 prompt ≤2,000 字符、精筛 prompt ≤36,000 字符、单查询累计 ≤45,000 字符；最多 20 条结果。
- GUI 智能模式按 Enter 或点击「搜索」按钮手动提交，输入停顿不自动发模型请求。

## 模型选择

优先级（高 → 低）：

1. 插件设置固定覆盖：Settings › Plugins「大模型模糊搜索所用模型」，写入全局 Store `smart-model`（`plugin/gui/plugin.toml` 的 `[[stores]]` 声明），重启保留；
2. 当前会话模型：GUI 每次请求读取 `Composer.Model()`（`{providerId, modelId, name, variant?}`），只把 `{providerID, id}` 发给服务端，**不继承** reasoning variant；
3. 服务端兜底：`ctx.model.default()`（无当前模型且未固定时）。

浮层智能模式下提供紧凑模型下拉（与设置页共用同一 Store），切换后自动重跑当前查询；`Store.Changed` / `Models.Changed` 触发刷新。模型不可用或返回失败显式报错并保留重试，不静默换模型。

## 两段式流程

1. **本地确定性拆词**（无模型调用）
   - `plugin/smart.ts::extractLocalQueryTerms` / `buildLocalPlan`：英文/代码标识、数字与 `Intl.Segmenter` 中文分词，过滤虚词并去重，最多 16 个词；英文/命令整体收词后跳过其子词（如 `Ctrl+F` 不再拆成 `Ctrl`、`F`）。
   - 前 8 个词为主 lane（权重 1），其余最多 8 个词为补充 lane（权重 0.75）。
   - 不调用模型、不读源库；无词时退回按空白/标点拆片。
2. **模型猜词 + 本地索引校验**（模型调用 1，超时 20s）
   - 发送用户查询与当前日期，要求严格 JSON：`intent / must_guess / synonym_guess / alt_queries / hypothetical`（≤2,000 字符）。
   - sidecar 对扩展词做确定性过滤：去重、丢弃与原查询重复、丢弃 `df=0` 与命中片段数超过索引总量 2% 的泛词；`base` 锚点词不参与过滤。
   - 猜词失败/超时/非法 JSON → 回退本地拆词，`degraded=true` 明确标注原因，仍继续后续召回与精筛；降级结果不缓存。
3. **本地分组宽召回 + 加权 RRF**（sidecar 确定性 SQLite，无 LLM）
   - `lib/index-db.mjs::smartGroupedCandidates` + `plugin/worker.mjs` 的 `smartCandidates` 分组入口（纳入搜索串行队列，可取消排队请求）。
   - 组权重：`base` 2.0、`must_guess` 0.9、`synonym_guess` 0.8、`alt_queries` 0.65（按条数均摊）、`hypothetical` 0.45；每组最多取 24 条，按组权重 × RRF(k=60) 融合，最终每会话最多 4 条、总候选 ≤96 条（短片段 ≤200 字）。
   - 单组检索沿用 `smartCandidates` 多 lane/IDF/RRF：≥3 字词走 `segment_fts` trigram，1–2 字走 `segment_short_fts`；每会话默认 2 条、候选不足放宽到 4 条；0 命中检索词按空白/标点拆片与中文分词兜底（派生词参与 excerpt 定位、命中词输出与高亮）；可按 `includeReasoning/includeTools` 过滤；单组与分组路径的候选上限统一为 96。
   - 分组结果返回实际命中的 `hitTerms` 与 `hitGroups`（仅统计真正进入候选的分组与词），用于前端解释与高亮。
   - 扩展组全被过滤时自动退回普通 base 召回；精确 `searchSegments` 保持不变。
4. **会话配额 + 本地有界邻域扩段 + 模型精筛**（模型调用 2，超时 45s）
   - 精读名额按会话置信度分配：前 2 个会话各最多 4 条、随后 4 个会话各 2 条、其余会话 1 条（会话少时再按每会话 ≤4 补满），按会话置信顺序、会话内按时间/角色排列。
   - `plugin/worker.mjs` 的 `smartExpand` 只读入选前 24 个片段，用 `expandSmartCandidates` 保留锚点，并附带同消息其他片段、前一条用户提问与后一条助手结论（带角色/时间），每条 ≤1200 字；只查相邻消息，不读整段会话。
   - 精筛 prompt 发送原始查询 + 猜词意图/高置信词/同义词/改写 + 按会话编号组织的扩展片段，要求返回 1-based 候选序号（不接受 `segmentId` 别名）与 ≤24 字短理由，最多 20 条；prompt ≤36,000 字符；校验序号、去重、空数组合法。
   - 请求开始时计算一次本地日期（YYYY-MM-DD）供猜词与精筛共用，避免 UTC 日界线漂移。
   - 猜词失败回退本地拆词；扩段失败/超时保留降级原因，但仍用短候选继续精筛；精筛失败或超时 → `degraded=true` 返回本地候选并说明原因；降级结果不缓存。
   - 不设总硬截止：两次模型调用各自超时/取消；关闭浮层即取消在途请求。
5. **结果映射**
   - 复用现有 `SearchItem`（新增可选 `reason`）；`terms`（本地检索词）与 `hitTerms`（实际命中词，含派生词）共同用于列表/详情高亮；`rewritten` 展示模型关键词改写；输出包含 `terms / rewritten / hitTerms / hitGroups / candidates / modelUsed / degraded / reason / items`。
   - 完整成功且未降级结果按 `模型+查询+limit+offset+过滤` 进入 5 分钟 TTL / 32 条 LRU 缓存；不单独缓存拆词/猜词结果。
   - `OC_ALLSEARCH_VERBOSE=1` 输出可复跑分阶段指标：`broad / finalists / expanded / included / picks / plannerPromptChars / finePromptChars / degraded`。
6. **sidecar 超时隔离与召回效率**
   - `smartCandidates/smartExpand` 单请求超时 30 秒：超时只取消当前调用并通知 worker 跳过未开始任务，不再立即杀死整个共享 worker；仅当超时后宽限期仍无任何 stdout 输出时才由看门狗重启进程。
   - 分组召回的 df 校验只无序取 `maxCommon + 1` 计数；同一次分组调用共享词项缓存；各组融合并选出最终候选后才统一读取正文。
   - `worker --serve` 对智能方法附带 `stats.queueWaitMs/execMs`，`OC_ALLSEARCH_VERBOSE=1` 输出完整诊断；公共 `smartSearch` 输出保持不变。

## 错误与状态

| 情况 | 返回 | 界面 |
| --- | --- | --- |
| 查询为空 | `mode:none`、`reason:"查询为空"` | GUI 不会发送空查询 |
| 无可用模型/读取默认模型失败 | `model_unavailable` | 「智能搜索失败：…」+ 重试 |
| 索引未就绪/损坏 | `not_ready` / `index_error` | 显式错误 + 重试 |
| 猜词/扩段/精筛失败或超时/非法 JSON | 成功但 `degraded:true`（扩段失败仍继续精筛短候选） | 元信息行标注降级原因 + 候选/本地结果 |
| 本地无候选/模型合法空结果 | 成功、`items:[]` + `reason` | 空状态显示原因，不伪装普通成功 |

## 涉及文件

- `plugin/rpc.ts`：新增 `smartSearch` 契约与 TS 类型；原 `search` 契约未动。
- `plugin/smart.ts`：纯逻辑（输入归一化、本地拆词计划、猜词/精筛提示词与分阶段预算、猜词/精筛 JSON 解析、两次调用编排、候选归一化）。
- `plugin/index.ts`：注册 `smartSearch`，模型解析、`ctx.experimental.generate.text` 调用（超时/取消）、sidecar 分组召回/扩段转发与错误映射、TTL LRU 缓存。
- `plugin/worker.mjs` + `lib/index-db.mjs`：索引校验/分组加权 RRF 宽召回 `smartGroupedCandidates`、兼容单组 `smartCandidates`、扩段 `expandSmartCandidates` / worker `smartExpand`。
- `plugin/gui/plugin.toml`：新增 `[[stores]] name="smart-model" scope="global"`。
- `plugin/gui/{types,model,init,view-overlay,view-detail}.ts`：搜索模式、智能模式手动提交（Enter/搜索按钮，无输入防抖）、模型 Store/设置项/浮层模型栏、检索词元信息与降级/错误/空状态、检索词高亮与理由显示。
- `tests/smart-search.test.mjs`、`tests/smart-candidates.test.mjs`、`tests/smart-gui-model.test.mjs`、`tests/smart-server-plugin.test.mjs`、`tests/gui-runtime.test.mjs`。

## 自动化验收

```bash
pnpm typecheck
pnpm typecheck:gui
pnpm lint
pnpm test
```

已覆盖：模型优先级与持久化、本地拆词/停用词/lane 权重、猜词/精筛 JSON 容错（`segmentId` 不作序号别名）、分阶段 prompt 预算、最多 2 次模型调用、猜词回退降级、缓存、降级/空/错误/取消、索引过滤 df=0/泛词、分组 RRF/IDF/短词/类型过滤/每会话上限与候选不足放宽/单组与分组 96 上限、零命中词拆分兜底（派生词 excerpt/高亮/命中词）、有界消息邻域扩段（同消息片段/前用户提问/后助手结论/角色时间/长度约束）、会话置信度精读配额与会话内时间/角色排序、扩段失败继续精筛、请求级本地日期共用（含时区跨日验证）、实际命中组/词输出与归一化、分阶段指标回调、worker `--serve` 分发（`smartCandidates` 单组与分组/`smartExpand`）、GUI 手动 Enter/搜索按钮提交/模型跟随与固定/设置同步/过期响应丢弃/实际命中展示与高亮。

## 真机探针（【未验】，Desktop 修改后必做）

1. 确认 `node_modules` 版本与 lock 一致（本机公开镜像最新 2.6.6；宿主 v2.6.7 所用 API 已在 2.6.7 本地类型核实）。修改 `plugin/gui/*`/`plugin.toml` 后，在 Settings › Extensions › Plugins 重新确认信任并**完全退出重启** OpenCode Desktop。
2. 打开浮层，确认默认「精确」：输入关键词只出现 `search` 请求，速度/结果与改动前一致；占位与类型筛选不变。
3. 切到「智能模糊」：确认不会自动请求；占位改为自然语言描述并出现模型下拉与「搜索」按钮；输入一句自然语言问题后**停顿不会触发**，按 Enter 或点击「搜索」后才提交；确认结果展示「检索词：…」「实际命中：分组… 词…」「模型：…」，点击结果能预览/回放/打开会话，详情高亮检索词与实际命中词并显示「AI 理由」；请求/降级/空结果均给明确状态。
4. 在浮层下拉与 Settings › Plugins 间切换固定模型：确认浮层立即重跑当前查询、设置页选中同步；重启 Desktop 后固定选择保留。切回「跟随当前会话模型（自动）」，在会话里切换模型后重新查询，确认下一次请求使用新模型且不继承 reasoning 档位。
5. 断开/切到不可用模型或模型报错：确认显示「智能搜索失败」并可重试，不静默换模型；精筛失败场景确认显示「AI 精筛失败，以下为本地候选」与本地结果。
6. 用含数字/英文/命令的自然语言查询确认浮层「检索词」含对应词；检查日志/界面无 token/密钥，确认模型请求仅包含查询、猜词输出与有限候选片段（可在宿主模型调用日志核对猜词 prompt ≤2,000 字符、精筛 ≤36,000 字符、单次查询累计 ≤45,000 字符、最多 2 次调用）。
