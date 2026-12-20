import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// ----- 最小化的 Psychoscript 宿主模拟：拦截 @opencode/plugin 与 @opencode/ui -----

const uiSource = `
function kids(value) { return Array.isArray(value) ? value : []; }
function layout(type) {
  return (props, children) => ({ type, props: props || {}, children: kids(children) });
}
const ui = {
  box: layout("box"),
  row: layout("row"),
  col: layout("col"),
  frame: layout("frame"),
  spacer: (props) => ({ type: "spacer", props: props || {}, children: [] }),
  divider: (props) => ({ type: "divider", props: props || {}, children: [] }),
  text: (content, props) => ({ type: "text", content: String(content ?? ""), props: props || {}, children: [] }),
  rich: (items, props) => ({ type: "rich", items: items || [], props: props || {}, children: [] }),
  icon: (name, props) => ({ type: "icon", props: { ...(props || {}), name }, children: [] }),
  button: (props) => ({ type: "button", props: props || {}, children: [] }),
  badge: (props) => ({ type: "badge", props: props || {}, children: [] }),
  segmented: (props) => ({ type: "segmented", props: props || {}, children: [] }),
  field: (props) => ({ type: "field", props: props || {}, children: [] }),
  loader: (props) => ({ type: "loader", props: props || {}, children: [] }),
  virtualList: (props) => ({ type: "virtualList", props: props || {}, children: [] }),
  keybind: (props) => ({ type: "keybind", props: props || {}, children: [] }),
  hex: (value) => value,
};
export default ui;
`;

const pluginSource = `
export default {
  defineWindow(setup) {
    globalThis.__ocPsychoSetup = setup;
    return { setup };
  },
};
`;

const uiUrl = `data:text/javascript;base64,${Buffer.from(uiSource).toString("base64")}`;
const pluginUrl = `data:text/javascript;base64,${Buffer.from(pluginSource).toString("base64")}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/plugin") return { url: pluginUrl, shortCircuit: true };
    if (specifier === "@opencode/ui") return { url: uiUrl, shortCircuit: true };
    if (
      specifier.startsWith("./") &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL &&
      context.parentURL.includes("/plugin/gui/")
    ) {
      return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

globalThis.task = {
  defer(callback) {
    callback();
    return { cancel() {} };
  },
  spawn(callback) {
    callback();
    return { cancel() {} };
  },
  delay(seconds, callback) {
    const timer = setTimeout(callback, seconds * 1000);
    return { cancel: () => clearTimeout(timer) };
  },
  async wait() {
    return 0;
  },
  cancel() {},
};

await import("../plugin/gui/init.ts");
const setupWindow = globalThis.__ocPsychoSetup;
assert.equal(typeof setupWindow, "function");

const view = {
  dark: true,
  reducedMotion: false,
  Memo(key, version, build) {
    void key;
    void version;
    return build();
  },
  Handler(callback) {
    return callback;
  },
};

function createSignal() {
  let version = 0;
  const listeners = new Set();
  return {
    Fire(...args) {
      version += 1;
      for (const listener of listeners) listener(...args);
    },
    Version() {
      return version;
    },
    Connect(callback) {
      listeners.add(callback);
      return {
        Connected: true,
        Disconnect() {
          listeners.delete(callback);
        },
      };
    },
    Once(callback) {
      const connection = this.Connect((...args) => {
        connection.Disconnect();
        callback(...args);
      });
      return connection;
    },
    Wait() {
      return new Promise((resolve) => {
        const connection = this.Once((...args) => resolve(args[0]));
        void connection;
      });
    },
  };
}

function createEditor(initial = "") {
  let text = initial;
  let focused = false;
  let selected = false;
  const changed = createSignal();
  const submitted = createSignal();
  const focusChanged = createSignal();
  const keyPressed = createSignal();
  return {
    __setText(value) {
      text = String(value);
      changed.Fire(text);
    },
    __pressKey(key) {
      keyPressed.Fire(key);
    },
    Text() {
      return text;
    },
    SetText(value) {
      text = String(value);
    },
    Version() {
      return 0;
    },
    Focus() {
      focused = true;
      focusChanged.Fire(true);
    },
    Blur() {
      focused = false;
      focusChanged.Fire(false);
    },
    SelectAll() {
      selected = true;
    },
    Focused() {
      return focused;
    },
    Selection() {
      return { start: 0, stop: 0 };
    },
    SetSelection() {},
    SelectionUtf16() {
      return { start: 0, stop: 0 };
    },
    SetSelectionUtf16() {
      return true;
    },
    Insert(value) {
      text += String(value);
      changed.Fire(text);
    },
    Undo() {},
    Redo() {},
    Changed: changed,
    Submitted: submitted,
    FocusChanged: focusChanged,
    KeyPressed: keyPressed,
    __isSelected() {
      return selected;
    },
    __isFocused() {
      return focused;
    },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createEnv(rpcHandler) {
  const rpcCalls = [];
  const openPanels = [];
  const tabOpens = [];
  const copied = [];
  const toasts = { success: [], error: [] };
  const panelStates = new Map();
  const slots = [];
  const panels = [];
  const titlebars = [];
  const commands = [];
  const disposing = createSignal();

  const sessions = new Map([
    [
      "ses_a",
      {
        id: "ses_a",
        serverId: "local",
        directory: "/work/alpha",
        title: "会话甲",
        busy: false,
        version: 1,
        messagesVersion: 1,
        cost: 0,
      },
    ],
    [
      "ses_b",
      {
        id: "ses_b",
        serverId: "remote",
        directory: "/work/beta",
        title: "会话乙",
        busy: false,
        version: 1,
        messagesVersion: 1,
        cost: 0,
      },
    ],
  ]);
  let routedId = "ses_a";

  const Server = {
    async RpcAsync(rpcId, method, input, options) {
      rpcCalls.push({ rpcId, method, input, options });
      try {
        const output = await rpcHandler(method, input);
        return { ok: true, status: 200, json: { output }, error: "" };
      } catch (error) {
        return {
          ok: false,
          status: 400,
          json: { _tag: "RpcError", type: "rpc.error", message: error.message },
          error: error.message,
        };
      }
    },
  };
  const Sessions = {
    Routed() {
      return sessions.get(routedId) ?? null;
    },
    Get(id, server) {
      const session = sessions.get(id) ?? null;
      if (!session) return null;
      if (server && session.serverId !== server) return null;
      return session;
    },
    List() {
      return [...sessions.values()];
    },
    Open() {
      return [];
    },
    SetOwner() {},
  };
  const Servers = {
    List() {
      return [
        { key: "local", name: "Local", state: "ready", isLocal: true, current: true },
        { key: "remote", name: "Remote", state: "ready", isLocal: false, current: false },
      ];
    },
    Current() {
      return "local";
    },
  };
  const Layout = {
    PanelState(panelId, sessionId) {
      return panelStates.get(`${panelId}:${sessionId ?? routedId}`) ?? "closed";
    },
    OpenPanel(panelId, options) {
      const sessionId = options?.sessionId ?? routedId;
      panelStates.set(`${panelId}:${sessionId}`, "visible");
      openPanels.push({ panelId, ...options });
    },
    ClosePanel(panelId, options) {
      const sessionId = options?.sessionId ?? routedId;
      panelStates.set(`${panelId}:${sessionId}`, "closed");
    },
    SideWidth() {
      return 480;
    },
    Focus() {},
    RegionOpen() {
      return false;
    },
    RegionFocused() {
      return false;
    },
    Narrow() {
      return false;
    },
  };
  const Tabs = {
    List() {
      return [];
    },
    Open(spec) {
      tabOpens.push(spec);
      return `tab-${tabOpens.length}`;
    },
    Focus() {},
    Close() {},
    Move() {},
    Changed: createSignal(),
  };
  const System = {
    CopyText(text) {
      copied.push(text);
    },
  };
  const Toast = {
    Success(title, description) {
      toasts.success.push({ title, description });
    },
    Error(title, description) {
      toasts.error.push({ title, description });
    },
    Info(title, description) {
      toasts.success.push({ title, description });
    },
    Show() {
      return { dismiss() {} };
    },
  };
  const Editor = createEditor("");
  const services = { Server, Sessions, Servers, Layout, Tabs, System, Toast };

  const ctx = {
    id: "opencode-fine-search",
    half: "window",
    contract: "1.22",
    options: {},
    services,
    GetService(name) {
      if (!(name in services)) throw new Error(`unknown service ${name}`);
      return services[name];
    },
    CreateSignal() {
      return createSignal();
    },
    CreateEditor(initial) {
      return initial === undefined || initial === "" ? Editor : createEditor(initial);
    },
    BindHotState() {},
    AddSlot(spec) {
      slots.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddPanel(spec) {
      panels.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddTitlebarItem(spec) {
      titlebars.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddCommand(spec) {
      commands.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddMenuItem() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddSetting() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddSettingsPage() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddComposerPill() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddTheme() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddFileViewer() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddLinkHandler() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddCodeBlock() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddCodeBlockAction() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddMentionProvider() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddDialog() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddPopover() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddMcpTool() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddWindow() {
      return { Withdraw() {}, Refresh() {} };
    },
    AddServerSource() {
      return { Withdraw() {}, Refresh() {} };
    },
    Disposing: disposing,
    FocusChanged: createSignal(),
  };

  setupWindow(ctx);

  const overlaySlot = slots.find((slot) => slot.at === "window.overlay");
  const detailPanel = panels.find((panel) => panel.id === "detail");
  const titlebar = titlebars.find((item) => item.id === "search");
  const searchCommand = commands.find((command) => command.id === "search");
  const statusCommand = commands.find((command) => command.id === "status");
  assert.ok(overlaySlot && detailPanel && titlebar && searchCommand && statusCommand);

  return {
    ctx,
    editor: Editor,
    rpcCalls,
    openPanels,
    tabOpens,
    copied,
    toasts,
    disposing,
    setRouted(id) {
      routedId = id;
    },
    panelState(panelId, sessionId = routedId) {
      return Layout.PanelState(panelId, sessionId);
    },
    renderOverlay(props = { width: 1200, height: 800 }) {
      return overlaySlot.render(view, props);
    },
    renderDetail(sessionId = "ses_a", props = {}) {
      return detailPanel.render(view, {
        sessionId,
        directory: "/work/alpha",
        active: true,
        placement: "side",
        width: 480,
        height: 800,
        ...props,
      });
    },
    openOverlay() {
      titlebar.run();
    },
    closeOverlay() {
      if (titlebar.run) titlebar.run();
    },
  };
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

function findAll(node, predicate) {
  const found = [];
  walk(node, (entry) => {
    if (predicate(entry)) found.push(entry);
  });
  return found;
}

function findOne(node, predicate) {
  return findAll(node, predicate)[0];
}

function collectText(node) {
  const parts = [];
  walk(node, (entry) => {
    if (entry.type === "text") parts.push(entry.content);
    if (entry.type === "rich") {
      for (const item of entry.items ?? []) {
        if (typeof item === "string" || typeof item === "number") parts.push(String(item));
        else if (item && typeof item.text === "string") parts.push(item.text);
      }
    }
    if (entry.props && typeof entry.props.text === "string") parts.push(entry.props.text);
    if (entry.type === "field" && entry.props?.placeholder) parts.push(entry.props.placeholder);
  });
  return parts.join("\n");
}

const baseSearchItems = [
  {
    segmentId: 101,
    sessionId: "ses_a",
    messageId: "msg_a1",
    kind: "assistant",
    ts: 1_700_000_000_000,
    title: "会话甲",
    directory: "/work/alpha",
    snippet: "连接池的实现",
    matchStart: 0,
    matchEnd: 3,
    score: 1.2,
  },
  {
    segmentId: 102,
    sessionId: "ses_b",
    messageId: "msg_b1",
    kind: "tool",
    ts: 1_700_000_100_000,
    title: "会话乙",
    directory: "/work/beta",
    snippet: "连接池工具输出",
    matchStart: 0,
    matchEnd: 3,
    score: 1.1,
  },
];

test("GUI：搜索防抖、悬停预览、两段式 Enter 与避让详情栏", async () => {
  let streamCalls = 0;
  const rpc = async (method, input) => {
    if (method === "search") {
      return {
        mode: "fts",
        query: input.query,
        terms: [input.query],
        candidates: baseSearchItems.length,
        items: baseSearchItems,
      };
    }
    if (method === "summary") {
      const suffix = input.sessionId === "ses_a" ? "alpha" : "beta";
      return {
        source: input.sessionId === "ses_a" ? "llm" : "memory",
        project: suffix,
        doing: `doing-${input.sessionId}`,
        solved: `solved-${input.sessionId}`,
        sessionCount: 2,
        lastActive: 1,
      };
    }
    if (method === "read") {
      return {
        segmentId: input.segmentId,
        messageId: `msg-${input.segmentId}`,
        sessionId: "ses_a",
        kind: "assistant",
        ts: 1,
        messageType: "assistant",
        title: "t",
        directory: "/work/alpha",
        text: `原文-${input.segmentId}\n第二行`,
      };
    }
    if (method === "stream") {
      streamCalls += 1;
      return {
        sessionId: input.sessionId,
        title: "会话乙回放",
        directory: "/work/beta",
        total: 2,
        anchorIndex: 0,
        offset: 0,
        hasMore: false,
        items: [
          {
            segmentId: 102,
            messageId: "msg_b1",
            kind: "reasoning",
            ts: 100,
            text: "思考一",
            truncated: false,
            length: 3,
          },
          {
            segmentId: 103,
            messageId: "msg_b1",
            kind: "assistant",
            ts: 101,
            text: "回答一",
            truncated: false,
            length: 3,
          },
        ],
      };
    }
    throw new Error(`unexpected method ${method}`);
  };

  const env = createEnv(rpc);
  env.openOverlay();
  await wait(45);
  assert.equal(env.editor.__isFocused(), true);
  assert.ok(env.renderOverlay());

  env.editor.__setText("连接池");
  await wait(160);
  const searchCall = env.rpcCalls.find((call) => call.method === "search");
  assert.equal(searchCall.input.query, "连接池");
  assert.equal(searchCall.input.includeReasoning, true);
  assert.equal(searchCall.input.includeTools, true);
  assert.equal(searchCall.options?.timeout, 20);

  // 选中 120ms 防抖后才打开详情并拉取摘要/原文。
  await wait(150);
  assert.equal(env.panelState("detail", "ses_a"), "visible");
  const detail = env.renderDetail("ses_a");
  const detailText = collectText(detail);
  assert.match(detailText, /alpha/);
  assert.match(detailText, /doing-ses_a/);
  assert.match(detailText, /solved-ses_a/);
  assert.match(detailText, /原文-101/);
  assert.match(detailText, /连接池/);
  assert.equal(env.rpcCalls.filter((call) => call.method === "summary").length, 1);
  assert.equal(env.rpcCalls.filter((call) => call.method === "read").length, 1);
  assert.equal(
    env.rpcCalls.find((call) => call.method === "summary").options?.timeout,
    10,
  );
  assert.equal(env.rpcCalls.find((call) => call.method === "read").options?.timeout, 10);

  // 浮层卡片避让右侧详情栏，遮罩只覆盖左侧区域。
  const overlay = env.renderOverlay();
  const card = findOne(overlay, (node) => node.type === "frame" && node.props?.key === "card");
  const scrim = findOne(overlay, (node) => node.type === "box" && node.props?.key === "scrim");
  assert.ok(card && scrim);
  assert.equal(scrim.props.pin.right, 480);
  assert.equal(card.props.pin.left, 16);
  assert.equal(card.props.w, 688);

  // 悬停第二行 → 预览切到 ses_b。
  const results = findOne(overlay, (node) => node.type === "virtualList");
  assert.ok(results);
  assert.equal(results.props.count, 2);
  const row1 = results.props.renderRow(1);
  const hover = row1.props.onHover;
  assert.equal(typeof hover, "function");
  hover({ kind: "hover", entered: true });
  await wait(150);
  const detailB = env.renderDetail("ses_a");
  const detailBText = collectText(detailB);
  assert.match(detailBText, /beta/);
  assert.match(detailBText, /doing-ses_b/);
  assert.match(detailBText, /原文-102/);
  assert.equal(env.panelState("detail", "ses_a"), "visible");

  // 第一次 Enter：不打开标签页，进入只读回放并保持浮层打开。
  const overlayAfterHover = env.renderOverlay();
  const field = findOne(overlayAfterHover, (node) => node.type === "field");
  assert.ok(field);
  field.props.onSubmit({ kind: "submit" });
  await wait(10);
  assert.equal(env.tabOpens.length, 0);
  assert.ok(env.renderOverlay());
  assert.equal(
    env.rpcCalls.filter((call) => call.method === "stream").length,
    1,
  );
  const streamCall = env.rpcCalls.find((call) => call.method === "stream");
  assert.equal(streamCall.input.sessionId, "ses_b");
  assert.equal(streamCall.input.anchorSegmentId, 102);
  assert.equal(streamCall.options?.timeout, 20);
  assert.equal(env.rpcCalls.filter((call) => call.method === "summary").length, 2);

  const streamDetail = env.renderDetail("ses_a");
  const streamText = collectText(streamDetail);
  assert.match(streamText, /全文检索 · 回放/);
  assert.match(streamText, /只读回放/);
  assert.match(streamText, /会话乙回放/);
  assert.doesNotMatch(streamText, /片段 102/);
  const streamList = findOne(streamDetail, (node) => node.type === "virtualList");
  assert.ok(streamList);
  assert.equal(streamList.props.scrollToIndex, 1);
  assert.equal(streamList.props.count, 3);
  const streamBlockText = collectText(streamList.props.renderRow(1));
  assert.match(streamBlockText, /思考过程/);
  assert.match(streamBlockText, /回答一/);

  // 第二次 Enter（同一条命中）：打开真实会话并关闭浮层。
  const overlayStreaming = env.renderOverlay();
  const fieldAgain = findOne(overlayStreaming, (node) => node.type === "field");
  fieldAgain.props.onSubmit({ kind: "submit" });
  await wait(10);
  assert.equal(env.tabOpens.length, 1);
  assert.deepEqual(env.tabOpens[0], {
    sessionId: "ses_b",
    focus: true,
    server: "remote",
  });
  assert.equal(env.renderOverlay(), null);
  assert.equal(streamCalls, 1);

  // 打开会话成功后清掉旧选中：详情栏不再残留上一会话的预览/回放。
  const clearedDetail = collectText(env.renderDetail("ses_a"));
  assert.match(clearedDetail, /在搜索浮层里选中一条结果/);
  assert.doesNotMatch(clearedDetail, /会话乙回放|原文-102/);

  env.disposing.Fire("reload");
});

test("GUI：详情上一条不重复拉摘要，回放分页保留更后状态且思考可展开", async () => {
  const items = [
    {
      segmentId: 201,
      sessionId: "ses_a",
      messageId: "msg_1",
      kind: "assistant",
      ts: 1000,
      title: "会话甲",
      directory: "/work/alpha",
      snippet: "向量检索",
      matchStart: 0,
      matchEnd: 2,
      score: 1,
    },
    {
      segmentId: 202,
      sessionId: "ses_a",
      messageId: "msg_2",
      kind: "user",
      ts: 2000,
      title: "会话甲",
      directory: "/work/alpha",
      snippet: "向量检索二",
      matchStart: 0,
      matchEnd: 2,
      score: 0.9,
    },
  ];
  let streamRequests = 0;
  const rpc = async (method, input) => {
    if (method === "search") {
      return { mode: "fts", query: input.query, terms: [input.query], candidates: 2, items };
    }
    if (method === "summary") {
      return {
        source: "llm",
        project: "alpha",
        doing: "做向量",
        solved: "已解决",
        sessionCount: 1,
        lastActive: 1,
      };
    }
    if (method === "read") {
      if (input.segmentId === 1007) return { text: "展开后的完整原文" };
      return {
        segmentId: input.segmentId,
        messageId: `msg-${input.segmentId}`,
        sessionId: "ses_a",
        kind: "assistant",
        ts: 1,
        messageType: "assistant",
        title: "会话甲",
        directory: "/work/alpha",
        text: `原文-${input.segmentId}`,
      };
    }
    if (method === "stream") {
      streamRequests += 1;
      if (input.offset === 0) {
        const beforeItems = Array.from({ length: 40 }, (_, index) => ({
          segmentId: 900 + index,
          messageId: `before-${index}`,
          kind: "assistant",
          ts: index,
          text: `更早-${index}`,
          truncated: false,
          length: 4,
        }));
        // 故意让这一页回报 hasMore=false；GUI 应按已合并范围重新推导仍有更后页。
        return {
          sessionId: input.sessionId,
          title: "会话甲",
          directory: "/work/alpha",
          total: 100,
          anchorIndex: 45,
          offset: 0,
          hasMore: false,
          items: beforeItems,
        };
      }
      if (input.anchorSegmentId === 202) {
        const pageItems = Array.from({ length: 40 }, (_, index) => {
          const segmentId = index === 5 ? 202 : index === 6 ? 203 : 1000 + index;
          const kind = index === 5 ? "reasoning" : index === 6 ? "assistant" : "assistant";
          return {
            segmentId,
            messageId: `m-${index}`,
            kind,
            ts: index,
            text: index === 5 ? "第一段思考" : index === 6 ? "第一段回答" : `正文-${index}`,
            truncated: index === 7,
            length: index === 7 ? 5000 : 8,
          };
        });
        return {
          sessionId: input.sessionId,
          title: "会话甲",
          directory: "/work/alpha",
          total: 100,
          anchorIndex: 45,
          offset: 40,
          hasMore: true,
          items: pageItems,
        };
      }
      return {
        sessionId: input.sessionId,
        title: "会话甲",
        directory: "/work/alpha",
        total: 100,
        offset: input.offset ?? 80,
        hasMore: false,
        items: [],
      };
    }
    throw new Error(`unexpected method ${method}`);
  };

  const env = createEnv(rpc);
  env.openOverlay();
  await wait(45);
  env.editor.__setText("向量");
  await wait(160);
  await wait(150);

  // 上一条/下一条：同会话不重复 summary，只换 read。
  const firstDetail = env.renderDetail("ses_a");
  const nextButton = findOne(
    firstDetail,
    (node) => node.type === "button" && node.props?.key === "hit-next",
  );
  assert.ok(nextButton);
  assert.equal(nextButton.props.disabled, false);
  nextButton.props.onPress({ kind: "press" });
  await wait(20);
  assert.equal(env.rpcCalls.filter((call) => call.method === "summary").length, 1);
  assert.equal(env.rpcCalls.filter((call) => call.method === "read").length, 2);
  const secondDetail = env.renderDetail("ses_a");
  assert.match(collectText(secondDetail), /原文-202/);

  // 从预览展开回放。
  const openStreamButton = findOne(
    secondDetail,
    (node) => node.type === "button" && node.props?.key === "open-stream",
  );
  assert.ok(openStreamButton);
  openStreamButton.props.onPress({ kind: "press" });
  await wait(20);
  const streamDetail = env.renderDetail("ses_a");
  const streamList = findOne(streamDetail, (node) => node.type === "virtualList");
  assert.ok(streamList);
  // 命中在第 6 个消息块（index 5），第一行是「加载更早」→ 行下标 6。
  assert.equal(streamList.props.scrollToIndex, 6);
  assert.equal(streamList.props.count, 42);

  // 命中在思考片段时自动展开，避免命中内容被默认收起隐藏。
  const blockRow = streamList.props.renderRow(6);
  assert.match(collectText(blockRow), /第一段思考/);
  const thinkButton = findOne(
    blockRow,
    (node) => node.type === "button" && node.props?.key === "think-202",
  );
  assert.ok(thinkButton);
  assert.match(thinkButton.props.text, /^▾ 思考过程/);

  // 手动收起后可再展开。
  thinkButton.props.onPress({ kind: "press" });
  const collapsedDetail = env.renderDetail("ses_a");
  const collapsedList = findOne(collapsedDetail, (node) => node.type === "virtualList");
  const collapsedBlock = collapsedList.props.renderRow(6);
  assert.doesNotMatch(collectText(collapsedBlock), /第一段思考/);
  const collapsedThink = findOne(
    collapsedBlock,
    (node) => node.type === "button" && node.props?.key === "think-202",
  );
  assert.match(collapsedThink.props.text, /^▸ 思考过程/);
  collapsedThink.props.onPress({ kind: "press" });
  const expandedDetail = env.renderDetail("ses_a");
  const expandedList = findOne(expandedDetail, (node) => node.type === "virtualList");
  const expandedBlock = expandedList.props.renderRow(6);
  assert.match(collectText(expandedBlock), /▾ 思考过程/);
  assert.match(collectText(expandedBlock), /第一段思考/);

  // 截断项可展开为全文。
  const truncatedBlock = expandedList.props.renderRow(8);
  const expandItemButton = findOne(
    truncatedBlock,
    (node) => node.type === "button" && node.props?.key === "expand-1007",
  );
  assert.ok(expandItemButton);
  assert.match(expandItemButton.props.text, /展开本条（共 5000 字）/);
  expandItemButton.props.onPress({ kind: "press" });
  await wait(20);
  const afterExpand = env.renderDetail("ses_a");
  const afterExpandList = findOne(afterExpand, (node) => node.type === "virtualList");
  const afterExpandBlock = afterExpandList.props.renderRow(8);
  assert.match(collectText(afterExpandBlock), /展开后的完整原文/);
  const collapseButton = findOne(
    afterExpandBlock,
    (node) => node.type === "button" && node.props?.key === "collapse-1007",
  );
  assert.ok(collapseButton);
  assert.equal(collapseButton.props.text, "收起");

  // 加载更早：合并 40+40=80 项，offset=0，仍应有更后页（100 总量）。
  const beforeDetail = env.renderDetail("ses_a");
  const beforeList = findOne(beforeDetail, (node) => node.type === "virtualList");
  const beforeBar = beforeList.props.renderRow(0);
  const loadBefore = findOne(
    beforeBar,
    (node) => node.type === "button" && node.props?.key === "load-before",
  );
  assert.equal(loadBefore.props.disabled, false);
  loadBefore.props.onPress({ kind: "press" });
  await wait(20);
  const mergedDetail = env.renderDetail("ses_a");
  const mergedList = findOne(mergedDetail, (node) => node.type === "virtualList");
  assert.equal(mergedList.props.count, 82);
  // prepend 40 块后，原首可见行（命中块下标 6）平移到下标 46。
  assert.equal(mergedList.props.scrollToIndex, 46);
  const afterBar = mergedList.props.renderRow(mergedList.props.count - 1);
  const loadAfter = findOne(
    afterBar,
    (node) => node.type === "button" && node.props?.key === "load-after",
  );
  assert.equal(loadAfter.props.disabled, false);
  assert.equal(streamRequests, 2);

  env.disposing.Fire("reload");
});

test("GUI：新搜索清空旧结果，旧选中回调与关闭后的在途响应失效", async () => {
  const itemA = {
    segmentId: 301,
    sessionId: "ses_a",
    messageId: "ma",
    kind: "assistant",
    ts: 10,
    title: "会话甲",
    directory: "/work/alpha",
    snippet: "甲命中",
    matchStart: 0,
    matchEnd: 1,
    score: 1,
  };
  const itemB = {
    segmentId: 302,
    sessionId: "ses_b",
    messageId: "mb",
    kind: "assistant",
    ts: 20,
    title: "会话乙",
    directory: "/work/beta",
    snippet: "乙命中",
    matchStart: 0,
    matchEnd: 1,
    score: 1,
  };
  const slowPending = [];
  let slowCalls = 0;
  const rpc = async (method, input) => {
    if (method === "search") {
      if (input.query === "甲") {
        return { mode: "fts", query: input.query, terms: [input.query], candidates: 1, items: [itemA] };
      }
      if (input.query === "乙") {
        return { mode: "fts", query: input.query, terms: [input.query], candidates: 1, items: [itemB] };
      }
      if (input.query === "慢查询") {
        slowCalls += 1;
        return await new Promise((resolve) => {
          slowPending.push(resolve);
        });
      }
    }
    if (method === "summary") {
      return {
        source: "llm",
        project: input.sessionId === "ses_a" ? "alpha" : "beta",
        doing: `doing-${input.sessionId}`,
        solved: `solved-${input.sessionId}`,
        sessionCount: 1,
        lastActive: 1,
      };
    }
    if (method === "read") {
      return {
        segmentId: input.segmentId,
        messageId: "m",
        sessionId: "ses_a",
        kind: "assistant",
        ts: 1,
        messageType: "assistant",
        title: "t",
        directory: "/work/alpha",
        text: `原文-${input.segmentId}`,
      };
    }
    throw new Error(`unexpected method ${method}`);
  };

  const env = createEnv(rpc);
  env.openOverlay();
  await wait(45);
  assert.equal(env.editor.__isFocused(), true);

  // 甲 结果到达后选中预览还在 120ms 防抖窗口内，立刻改词为 乙：旧回调必须作废。
  env.editor.__setText("甲");
  await wait(135);
  assert.equal(env.rpcCalls.filter((call) => call.method === "search" && call.input.query === "甲").length, 1);
  env.editor.__setText("乙");
  await wait(10);

  // 加载期旧结果已清空：列表不存在，Enter 不能打开会话/回放。
  const loadingOverlay = env.renderOverlay();
  assert.ok(loadingOverlay);
  assert.equal(findOne(loadingOverlay, (node) => node.type === "virtualList"), undefined);
  assert.match(collectText(loadingOverlay), /正在搜索…/);
  const loadingField = findOne(loadingOverlay, (node) => node.type === "field");
  loadingField.props.onSubmit({ kind: "submit" });
  await wait(10);
  assert.equal(env.tabOpens.length, 0);
  assert.equal(env.rpcCalls.filter((call) => call.method === "stream").length, 0);

  // 乙 搜索并选中后，详情只可能是 ses_b；甲 的旧回调没有写回 selection/summary。
  await wait(270);
  const detailB = collectText(env.renderDetail("ses_a"));
  assert.match(detailB, /beta/);
  assert.match(detailB, /doing-ses_b/);
  assert.match(detailB, /原文-302/);
  assert.doesNotMatch(detailB, /doing-ses_a|原文-301/);
  assert.equal(
    env.rpcCalls.filter((call) => call.method === "summary" && call.input.sessionId === "ses_a").length,
    0,
  );
  assert.equal(
    env.rpcCalls.filter((call) => call.method === "summary" && call.input.sessionId === "ses_b").length,
    1,
  );

  // 在途搜索时关闭浮层：响应被丢弃；重开时从 idle 重新发起搜索，不会卡在 loading。
  env.editor.__setText("慢查询");
  await wait(140);
  assert.equal(slowCalls, 1);
  env.closeOverlay();
  await wait(10);
  slowPending[0]({ mode: "fts", query: "慢查询", terms: ["慢"], candidates: 0, items: [] });
  await wait(30);
  assert.equal(env.renderOverlay(), null);

  env.openOverlay();
  await wait(45);
  assert.equal(env.editor.__isFocused(), true);
  const reopenedOverlay = env.renderOverlay();
  assert.ok(reopenedOverlay);
  assert.match(collectText(reopenedOverlay), /正在搜索…/);
  await wait(100);
  assert.equal(slowCalls, 2);

  env.disposing.Fire("reload");
});

test("GUI：摘要按会话缓存、换会话不显示旧摘要/原文，窄详情栏响应式", async () => {
  const items = [
    {
      segmentId: 401,
      sessionId: "ses_a",
      messageId: "m1",
      kind: "assistant",
      ts: 10,
      title: "会话甲",
      directory: "/work/alpha",
      snippet: "连接池甲",
      matchStart: 0,
      matchEnd: 3,
      score: 1,
    },
    {
      segmentId: 402,
      sessionId: "ses_b",
      messageId: "m2",
      kind: "tool",
      ts: 20,
      title: "会话乙",
      directory: "/work/beta",
      snippet: "连接池乙",
      matchStart: 0,
      matchEnd: 3,
      score: 1,
    },
  ];
  const pendingB = { summary: null, read: null };
  const summaryCalls = [];
  const readCalls = [];
  const rpc = async (method, input) => {
    if (method === "search") {
      return { mode: "fts", query: input.query, terms: [input.query], candidates: 2, items };
    }
    if (method === "summary") {
      summaryCalls.push(input.sessionId);
      if (input.sessionId === "ses_b") {
        return await new Promise((resolve) => {
          pendingB.summary = resolve;
        });
      }
      return {
        source: "llm",
        project: "alpha",
        doing: "doing-ses_a",
        solved: "solved-ses_a",
        sessionCount: 1,
        lastActive: 1,
      };
    }
    if (method === "read") {
      readCalls.push(input.segmentId);
      if (input.segmentId === 402) {
        return await new Promise((resolve) => {
          pendingB.read = resolve;
        });
      }
      return {
        segmentId: input.segmentId,
        messageId: "m1",
        sessionId: "ses_a",
        kind: "assistant",
        ts: 1,
        messageType: "assistant",
        title: "会话甲",
        directory: "/work/alpha",
        text: "原文-401",
      };
    }
    throw new Error(`unexpected method ${method}`);
  };

  const env = createEnv(rpc);
  env.openOverlay();
  await wait(45);
  env.editor.__setText("连接池");
  await wait(160);
  await wait(150);
  let detail = collectText(env.renderDetail("ses_a"));
  assert.match(detail, /doing-ses_a/);
  assert.match(detail, /原文-401/);
  assert.deepEqual(summaryCalls, ["ses_a"]);

  // 悬停切到 ses_b：摘要/原文都还在加载，不应显示 ses_a 的旧内容。
  let overlay = env.renderOverlay();
  let results = findOne(overlay, (node) => node.type === "virtualList");
  results.props.renderRow(1).props.onHover({ kind: "hover", entered: true });
  await wait(150);
  detail = collectText(env.renderDetail("ses_a"));
  assert.match(detail, /正在加载摘要…/);
  assert.match(detail, /正在加载原文…/);
  assert.doesNotMatch(detail, /doing-ses_a|原文-401/);

  pendingB.summary({
    source: "memory",
    project: "beta",
    doing: "doing-ses_b",
    solved: "solved-ses_b",
    sessionCount: 1,
    lastActive: 1,
  });
  pendingB.read({
    segmentId: 402,
    messageId: "m2",
    sessionId: "ses_b",
    kind: "tool",
    ts: 1,
    messageType: "tool",
    title: "会话乙",
    directory: "/work/beta",
    text: "原文-402",
  });
  await wait(30);
  detail = collectText(env.renderDetail("ses_a"));
  assert.match(detail, /doing-ses_b/);
  assert.match(detail, /原文-402/);
  assert.match(detail, /记忆/);

  // 切回 ses_a：摘要命中缓存不再请求。
  overlay = env.renderOverlay();
  results = findOne(overlay, (node) => node.type === "virtualList");
  results.props.renderRow(0).props.onHover({ kind: "hover", entered: true });
  await wait(150);
  await wait(20);
  assert.equal(summaryCalls.filter((sid) => sid === "ses_a").length, 1);
  assert.equal(summaryCalls.filter((sid) => sid === "ses_b").length, 1);
  detail = collectText(env.renderDetail("ses_a"));
  assert.match(detail, /doing-ses_a/);
  assert.match(detail, /原文-401/);

  // 窄详情栏/移动端抽屉：隐藏底部提示，主要按钮仍可用。
  const narrowDetail = collectText(
    env.renderDetail("ses_a", { width: 320, placement: "mobile" }),
  );
  assert.match(narrowDetail, /打开会话/);
  assert.match(narrowDetail, /复制原文/);
  assert.doesNotMatch(narrowDetail, /Esc 关闭/);
  const wideDetail = collectText(env.renderDetail("ses_a", { width: 480, placement: "side" }));
  assert.match(wideDetail, /Esc 关闭/);

  env.disposing.Fire("reload");
});

test("GUI：回放分页失败内联报错可重试，加载更早保留阅读锚点", async () => {
  const item = {
    segmentId: 501,
    sessionId: "ses_a",
    messageId: "m1",
    kind: "assistant",
    ts: 10,
    title: "会话甲",
    directory: "/work/alpha",
    snippet: "首块命中",
    matchStart: 0,
    matchEnd: 2,
    score: 1,
  };
  let beforeAttempts = 0;
  const rpc = async (method, input) => {
    if (method === "search") {
      return { mode: "fts", query: input.query, terms: [input.query], candidates: 1, items: [item] };
    }
    if (method === "summary") {
      return {
        source: "auto",
        project: "alpha",
        doing: "doing",
        solved: "solved",
        sessionCount: 1,
        lastActive: 1,
      };
    }
    if (method === "read") {
      return { segmentId: input.segmentId, text: "原文-501" };
    }
    if (method === "stream") {
      if (input.offset === undefined) {
        return {
          sessionId: "ses_a",
          title: "会话甲",
          directory: "/work/alpha",
          total: 10,
          anchorIndex: 0,
          offset: 5,
          hasMore: true,
          items: [
            { segmentId: 501, messageId: "m1", kind: "assistant", ts: 5, text: "首块", truncated: false, length: 2 },
            { segmentId: 502, messageId: "m2", kind: "assistant", ts: 6, text: "命中块", truncated: false, length: 3 },
            { segmentId: 503, messageId: "m3", kind: "assistant", ts: 7, text: "末块", truncated: false, length: 2 },
          ],
        };
      }
      if (input.offset === 0) {
        beforeAttempts += 1;
        if (beforeAttempts === 1) throw new Error("网络中断");
        return {
          sessionId: "ses_a",
          title: "会话甲",
          directory: "/work/alpha",
          total: 10,
          anchorIndex: 0,
          offset: 0,
          hasMore: true,
          items: [
            { segmentId: 490, messageId: "m0a", kind: "assistant", ts: 1, text: "更早A", truncated: false, length: 3 },
            { segmentId: 491, messageId: "m0b", kind: "assistant", ts: 2, text: "更早B", truncated: false, length: 3 },
          ],
        };
      }
    }
    throw new Error(`unexpected method ${method}`);
  };

  const env = createEnv(rpc);
  env.openOverlay();
  await wait(45);
  env.editor.__setText("首块");
  await wait(160);
  await wait(150);

  const openStream = findOne(
    env.renderDetail("ses_a"),
    (node) => node.type === "button" && node.props?.key === "open-stream",
  );
  openStream.props.onPress({ kind: "press" });
  await wait(20);
  let detail = env.renderDetail("ses_a");
  let list = findOne(detail, (node) => node.type === "virtualList");
  assert.equal(list.props.count, 5);
  assert.equal(list.props.scrollToIndex, 1);

  // 模拟用户实际滚动：首可见行变为下标 2。
  list.props.onVisibleRows({ kind: "visible-rows", first: 2, last: 4 });

  // 第一次加载更早失败：保留已加载内容并在面板内显示错误，不整段重载。
  const beforeButton = findOne(
    list.props.renderRow(0),
    (node) => node.type === "button" && node.props?.key === "load-before",
  );
  assert.equal(beforeButton.props.disabled, false);
  beforeButton.props.onPress({ kind: "press" });
  await wait(20);
  detail = env.renderDetail("ses_a");
  assert.match(collectText(detail), /分页加载失败：网络中断/);
  list = findOne(detail, (node) => node.type === "virtualList");
  assert.ok(list);
  assert.equal(list.props.count, 5);
  assert.equal(
    env.rpcCalls.filter((call) => call.method === "stream" && call.input.offset === undefined).length,
    1,
  );

  // 重试只重放失败的这一页；成功后 prepend 两块，原首可见行 2 平移为 4。
  const retry = findOne(
    detail,
    (node) => node.type === "button" && node.props?.text === "重试",
  );
  assert.ok(retry);
  retry.props.onPress({ kind: "press" });
  await wait(20);
  detail = env.renderDetail("ses_a");
  const text = collectText(detail);
  assert.doesNotMatch(text, /分页加载失败/);
  list = findOne(detail, (node) => node.type === "virtualList");
  assert.equal(list.props.count, 7);
  assert.equal(list.props.scrollToIndex, 4);
  assert.equal(beforeAttempts, 2);
  assert.equal(
    env.rpcCalls.filter((call) => call.method === "stream" && call.input.offset === undefined).length,
    1,
  );
  const afterRow = list.props.renderRow(list.props.count - 1);
  const afterButton = findOne(
    afterRow,
    (node) => node.type === "button" && node.props?.key === "load-after",
  );
  assert.equal(afterButton.props.disabled, false);
  const beforeRow = list.props.renderRow(0);
  const beforeAgain = findOne(
    beforeRow,
    (node) => node.type === "button" && node.props?.key === "load-before",
  );
  assert.equal(beforeAgain.props.disabled, true);

  env.disposing.Fire("reload");
});

test("GUI：悬停不驱动结果列表滚动，键盘导航才更新 scrollToIndex；搜索失败可重试", async () => {
  const items = [
    {
      segmentId: 601,
      sessionId: "ses_a",
      messageId: "m1",
      kind: "assistant",
      ts: 10,
      title: "会话甲",
      directory: "/work/alpha",
      snippet: "连接池一",
      matchStart: 0,
      matchEnd: 3,
      score: 1,
    },
    {
      segmentId: 602,
      sessionId: "ses_b",
      messageId: "m2",
      kind: "tool",
      ts: 20,
      title: "会话乙",
      directory: "/work/beta",
      snippet: "连接池二",
      matchStart: 0,
      matchEnd: 3,
      score: 1,
    },
    {
      segmentId: 603,
      sessionId: "ses_a",
      messageId: "m3",
      kind: "reasoning",
      ts: 30,
      title: "会话甲",
      directory: "/work/alpha",
      snippet: "连接池三",
      matchStart: 0,
      matchEnd: 3,
      score: 1,
    },
  ];
  let fail = true;
  const rpc = async (method, input) => {
    if (method === "search") {
      if (input.query === "坏词" && fail) throw new Error("索引超时");
      return { mode: "fts", query: input.query, terms: [input.query], candidates: 3, items };
    }
    if (method === "summary") {
      return {
        source: "llm",
        project: "alpha",
        doing: "doing",
        solved: "solved",
        sessionCount: 1,
        lastActive: 1,
      };
    }
    if (method === "read") {
      return { segmentId: input.segmentId, text: `原文-${input.segmentId}` };
    }
    throw new Error(`unexpected method ${method}`);
  };

  const env = createEnv(rpc);
  env.openOverlay();
  await wait(45);
  env.editor.__setText("坏词");
  await wait(160);
  let overlay = env.renderOverlay();
  assert.match(collectText(overlay), /搜索失败：索引超时/);
  assert.equal(findOne(overlay, (node) => node.type === "virtualList"), undefined);
  const retry = findOne(
    overlay,
    (node) => node.type === "button" && node.props?.text === "重试",
  );
  assert.ok(retry);
  fail = false;
  retry.props.onPress({ kind: "press" });
  await wait(140);
  await wait(140);

  overlay = env.renderOverlay();
  let results = findOne(overlay, (node) => node.type === "virtualList");
  assert.ok(results);
  assert.equal(results.props.scrollToIndex, 0);
  assert.equal(results.props.rowVersions[0], "active");

  // 悬停：active 变到行 1，但 scrollToIndex 清空（不拉着列表滚），只重建受影响行。
  results.props.renderRow(1).props.onHover({ kind: "hover", entered: true });
  await wait(10);
  overlay = env.renderOverlay();
  results = findOne(overlay, (node) => node.type === "virtualList");
  assert.equal(results.props.scrollToIndex, undefined);
  assert.equal(results.props.rowVersions[1], "active");
  assert.equal(results.props.rowVersions[0], "plain");

  // 键盘导航才写 scrollToIndex：Active 1 上移回 0，再下移到 1。
  env.editor.__pressKey("ArrowUp");
  await wait(10);
  results = findOne(env.renderOverlay(), (node) => node.type === "virtualList");
  assert.equal(results.props.scrollToIndex, 0);
  env.editor.__pressKey("ArrowDown");
  await wait(10);
  results = findOne(env.renderOverlay(), (node) => node.type === "virtualList");
  assert.equal(results.props.scrollToIndex, 1);

  // 再悬停到行 2：scrollToIndex 再次清空。
  results.props.renderRow(2).props.onHover({ kind: "hover", entered: true });
  await wait(10);
  results = findOne(env.renderOverlay(), (node) => node.type === "virtualList");
  assert.equal(results.props.scrollToIndex, undefined);
  assert.equal(results.props.rowVersions[2], "active");

  env.disposing.Fire("reload");
});
