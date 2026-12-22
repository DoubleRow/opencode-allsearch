# 大模型模糊搜索（智能模糊）方案与验收记录

## 目标与边界

- GUI 搜索浮层新增独立「精确 / 智能模糊」开关，默认关闭；关闭时精确 `search` 的 RPC、时效与结果完全不变，TUI/CLI 不受影响。
- 开启后用户用自然语言描述查询，由宿主当前配置的模型理解意图并在本地索引检索历史会话片段；结果复用现有预览/高亮/只读回放/打开会话。
- 不依赖 opencode-mem/向量插件，不做本地向量推理，不新增运行时依赖，不改索引 schema，不写 `opencode.db`。
- 仅当用户显式开启智能模糊时，才把**原始查询 + 有限候选片段**发给宿主模型；禁止全库上传。
- 单次查询硬上限：最多 2 次模型调用、24 条候选、默认每会话最多 2 条（候选不足时同会话最多补齐到 4 条）、每段 ≤280 字、精筛 prompt ≤8000 字符、最多 20 条结果。

## 模型选择

优先级（高 → 低）：

1. 插件设置固定覆盖：Settings › Plugins「大模型模糊搜索所用模型」，写入全局 Store `smart-model`（`plugin/gui/plugin.toml` 的 `[[stores]]` 声明），重启保留；
2. 当前会话模型：GUI 每次请求读取 `Composer.Model()`（`{providerId, modelId, name, variant?}`），只把 `{providerID, id}` 发给服务端，**不继承** reasoning variant；
3. 服务端兜底：`ctx.model.default()`（无当前模型且未固定时）。

浮层智能模式下提供紧凑模型下拉（与设置页共用同一 Store），切换后自动重跑当前查询；`Store.Changed` / `Models.Changed` 触发刷新。模型不可用或返回失败显式报错并保留重试，不静默换模型。

## 两段式流程

1. **查询理解**（模型调用 1，超时 15s）
   - 只发送用户查询 + 当前日期，要求严格 JSON：
     `{"terms":[…≤8],"rewritten":[…≤3],"since":"YYYY-MM-DD|null","until":"YYYY-MM-DD|null"}`
   - `terms` 要求原文可能连续出现的短关键词（1–8 字或专名/数字/英文缩写），保留数字与英文原写法，不用空格拼接多概念、不改写数字为中文数字；`rewritten` 只作界面同义问法展示。
   - 解析容错：允许代码块/前后说明文字/关键词数组；校验关键词非空、≤8、去重；可选时间范围解析并修正倒置；非法 JSON 或空关键词 → `llm_failed`。
   - 查询理解结果按 `模型+查询` 进入 10 分钟 TTL / 64 条 LRU 缓存。
2. **本地粗召回**（sidecar 确定性 SQLite，无 LLM）
   - `lib/index-db.mjs::smartCandidates` + `plugin/worker.mjs` 的 `smartCandidates` 方法（纳入搜索串行队列，可取消排队请求）。
   - 多词 OR：≥3 字词走 `segment_fts` trigram，1–2 字走 `segment_short_fts`，混合词分别查询后合并；按命中词数 + 词内 RRF(sum 1/(60+rank)) 排序，不使用 AND；可按 `since/until` 与 `includeReasoning/includeTools` 过滤。
   - 默认每会话最多 2 条；首轮未凑满候选时放宽到每会话最多 4 条补位；仍不足 24 条时，对 0 命中检索词按空白/标点拆片并用本地中文分词（`Intl.Segmenter`，零新依赖）拆子词补召回，预留最多 4 个候选位且不改变已入选主候选；总候选上限 24 条，只为选中候选读正文并围绕最早命中截断为 ≤280 字（含省略号）。
   - 精确 `searchSegments` 保持不变。
3. **模型精筛**（模型调用 2，超时 25s）
   - 发送原始查询 + 编号候选片段；`buildRerankPrompt` 按 8000 字符总预算自适应截断每条片段。
   - 模型返回 `{"results":[{"id":1,"reason":"短理由"}]}`；校验 id 在 `1..N`、去重、按模型顺序截取 ≤20 条；空数组视为合法「均不相关」并给出明确原因。
   - 精筛失败/超时/非法 JSON → `degraded=true`，返回本地粗召回前若干条，原因写为「AI 精筛失败，以下为本地候选：…」，不缓存降级结果。
4. **结果映射**
   - 复用现有 `SearchItem`（新增可选 `reason`）；`terms` 用于列表/详情高亮；输出包含 `terms / rewritten / candidates / modelUsed / degraded / reason / items`。
   - 完整成功结果按 `模型+查询+limit+offset+过滤` 进入 5 分钟 TTL / 32 条 LRU 缓存。

## 错误与状态

| 情况 | 返回 | 界面 |
| --- | --- | --- |
| 查询为空 | `mode:none`、`reason:"查询为空"` | GUI 不会发送空查询 |
| 无可用模型/读取默认模型失败 | `model_unavailable` | 「智能搜索失败：…」+ 重试 |
| 查询理解超时/非法 JSON/模型报错 | `llm_failed` | 「智能搜索失败：查询理解失败：…」+ 重试 |
| 索引未就绪/损坏 | `not_ready` / `index_error` | 显式错误 + 重试 |
| 精筛失败/超时/非法 JSON | 成功但 `degraded:true` | 元信息行标注降级原因 + 本地候选 |
| 本地无候选/模型合法空结果 | 成功、`items:[]` + `reason` | 空状态显示原因，不伪装普通成功 |

## 涉及文件

- `plugin/rpc.ts`：新增 `smartSearch` 契约与 TS 类型；原 `search` 契约未动。
- `plugin/smart.ts`：纯逻辑（输入归一化、提示词与预算、JSON 解析、两段式编排、候选归一化）。
- `plugin/index.ts`：注册 `smartSearch`，模型解析、`ctx.experimental.generate.text` 调用（超时/取消）、sidecar 转发与错误映射、TTL LRU 缓存。
- `plugin/worker.mjs` + `lib/index-db.mjs`：确定性粗召回 `smartCandidates`。
- `plugin/gui/plugin.toml`：新增 `[[stores]] name="smart-model" scope="global"`。
- `plugin/gui/{types,model,init,view-overlay,view-detail}.ts`：搜索模式、模型 Store/设置项/浮层模型栏、防抖/序号/取消、AI 元信息与降级/错误/空状态、AI 关键词高亮与理由显示。
- `tests/smart-search.test.mjs`、`tests/smart-candidates.test.mjs`、`tests/smart-gui-model.test.mjs`、`tests/smart-server-plugin.test.mjs`、`tests/gui-runtime.test.mjs`。

## 自动化验收

```bash
pnpm typecheck
pnpm typecheck:gui
pnpm lint
pnpm test
```

已覆盖：模型优先级与持久化、查询理解/精筛 JSON 容错、prompt 预算、最多 2 次模型调用、缓存、降级/空/错误/取消、多词 OR/短词/时间过滤/每会话上限与候选不足放宽/零命中词拆分兜底/片段截断、worker `--serve` 分发、GUI 模式切换/防抖/模型跟随与固定/设置同步/过期响应丢弃/高亮。

## 真机探针（【未验】，Desktop 修改后必做）

1. 确认 `node_modules` 版本与 lock 一致（本机公开镜像最新 2.6.6；宿主 v2.6.7 所用 API 已在 2.6.7 本地类型核实）。修改 `plugin/gui/*`/`plugin.toml` 后，在 Settings › Extensions › Plugins 重新确认信任并**完全退出重启** OpenCode Desktop。
2. 打开浮层，确认默认「精确」：输入关键词只出现 `search` 请求，速度/结果与改动前一致；占位与类型筛选不变。
3. 切到「智能模糊」：确认占位改为自然语言描述、出现模型下拉与「生效：…」；输入一句自然语言问题后等待约 350ms + 模型时间，确认结果展示「AI 理解：关键词」「模型：…」，点击结果能预览/回放/打开会话，详情高亮 AI 关键词并显示「AI 理由」。
4. 在浮层下拉与 Settings › Plugins 间切换固定模型：确认浮层立即重跑当前查询、设置页选中同步；重启 Desktop 后固定选择保留。切回「跟随当前会话模型（自动）」，在会话里切换模型后重新查询，确认下一次请求使用新模型且不继承 reasoning 档位。
5. 断开/切到不可用模型或模型报错：确认显示「智能搜索失败」并可重试，不静默换模型；精筛失败场景确认显示「AI 精筛失败，以下为本地候选」与本地结果。
6. 用自然语言查询含相对时间（如「上周」「12 月」），确认查询理解返回合理 `terms/since/until`；检查日志/界面无 token/密钥，确认模型请求仅包含查询与有限候选片段（可在宿主模型调用日志核对 prompt ≤8000 字符）。
