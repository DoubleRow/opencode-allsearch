import type {
  OverlayFilter,
  SearchItem,
  SearchMode,
  Selection,
  SmartModelInfo,
  StreamItem,
  SummaryResult,
} from "./model";

export type LoadState = "idle" | "loading" | "ready" | "error";

export interface SummaryEntry {
  state: LoadState;
  data: SummaryResult | null;
  error: string;
  token: number;
}

export interface StreamState {
  sessionId: string;
  anchorSegmentId: number;
  /** 每次新建回放自增，供虚拟列表区分不同回放实例。 */
  gen: number;
  status: LoadState;
  error: string;
  title: string;
  directory: string;
  total: number;
  offset: number;
  hasMore: boolean;
  items: StreamItem[];
  loadingMore: "" | "before" | "after";
  /** 分页失败与初始加载失败分开，重试只重放失败的那一页。 */
  pageError: string;
  pageErrorDirection: "" | "before" | "after";
  openThink: Set<number>;
  fullText: Map<number, string>;
  /** 展开全文后当前允许渲染的段数上限（按 STREAM_LINE_PAGE 递增）。 */
  fullLimit: Map<number, number>;
  loadingText: Set<number>;
  /** 虚拟列表下一次要滚到的行；仅在键盘/初始定位/前置分页锚定时更新。 */
  scrollTarget: number | null;
  /** 最近一次可见的首行（来自 onVisibleRows），前置分页时用来恢复阅读位置。 */
  visibleFirst: number | null;
}

export interface GuiState {
  open: boolean;
  query: string;
  filter: OverlayFilter;
  /** 精确搜索（默认）/ 大模型模糊搜索；关闭时完全走原精确流程。 */
  searchMode: SearchMode;
  searchState: LoadState;
  searchError: string;
  items: SearchItem[];
  /** 最近一次智能模糊结果的本地检索词、改写与降级信息。 */
  smartTerms: string[];
  smartRewritten: string[];
  smartHitTerms: string[];
  smartHitGroups: { name: string; terms: string[] }[];
  smartModelUsed: SmartModelInfo | null;
  smartModelLabel: string;
  smartDegraded: boolean;
  smartReason: string;
  /** 结果内容版本，仅在结果替换时递增；用于列表重建判断。 */
  itemsRev: number;
  active: number;
  /** 仅键盘导航/新搜索/筛选触发滚动；悬停只改 active，不动该值。 */
  scrollTarget: number | null;

  selection: Selection | null;
  selectionHostId: string | null;

  readText: string;
  readSessionId: string;
  readSegmentId: number;
  readTargetId: number;
  readState: LoadState;
  readError: string;
  expanded: boolean;

  detailMode: "preview" | "stream";
  streamKey: string | null;
  stream: StreamState | null;

  /** 摘要按会话缓存；换会话不会把上一会话内容挂到新标题下。 */
  summaryCache: Map<string, SummaryEntry>;
}
