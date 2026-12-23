/** @jsxImportSource @opentui/solid */
/**
 * oc-allsearch TUI 插件（P2）。
 *
 * 入口：`<leader>f` / 命令面板「全文检索」 / 斜杠 `/allsearch`（别名 `/as`）。
 * 打开的是独立路由页（见 ./tui-page），不再是 112 列的 xlarge 对话框：
 * 页面占满主内容区，左栏结果、右栏详情，随终端宽高实时重排。
 *
 * 复用 server 插件已注册的 SearchRpc，不重写检索核心。
 */

import { Plugin } from "@opencode/plugin/tui";
import type { Context, Route } from "@opencode/plugin/tui/context";

import { FineSearchPage } from "./tui-page.js";

const PAGE_NAME = "allsearch.page";

export default Plugin.define({
  id: "opencode-allsearch.tui",
  setup(context) {
    const unregister = context.ui.router.register({
      name: PAGE_NAME,
      render: ({ data }) => (
        <FineSearchPage
          context={context}
          initialQuery={typeof data?.query === "string" ? data.query : ""}
          returnTo={asRoute(data?.back) ?? { type: "home" }}
        />
      ),
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "allsearch.open",
          title: "全文检索（历史会话）",
          group: "全文检索",
          bind: "<leader>f",
          palette: true,
          slash: { name: "allsearch", aliases: ["as"], arguments: true },
          run: (input?: string) => openPage(context, input),
        },
      ],
      bindings: ["allsearch.open"],
    }));

    return unregister;
  },
});

function openPage(context: Context, input?: string): void {
  const current = context.ui.router.current();
  const query = typeof input === "string" ? input.trim() : "";
  if (current.type === "plugin" && current.name === PAGE_NAME) {
    // 已在本页：不再 push（避免把「返回目标」覆盖成自己），但仍要执行新查询词。
    if (!query) return;
    context.ui.router.navigate({
      type: "plugin",
      name: PAGE_NAME,
      data: { ...current.data, query },
    });
    return;
  }
  context.ui.router.navigate({
    type: "plugin",
    name: PAGE_NAME,
    data: { back: backTarget(context, current), ...(query ? { query } : {}) },
  });
}

/**
 * 记录「从哪来」。开标签页时宿主把会话放在标签里，`router.current()` 仍报 home，
 * 因此优先取当前激活标签的会话 id。
 */
function backTarget(context: Context, current: Route): Route {
  if (context.ui.tabs.enabled()) {
    const active = context.ui.tabs.list().find((tab) => tab.active);
    if (active) return { type: "session", sessionID: active.sessionID };
  }
  return current;
}

/** 路由数据来自持久化/宿主，回读时做一次形状校验。 */
function asRoute(value: unknown): Route | null {
  if (!value || typeof value !== "object") return null;
  const route = value as Record<string, unknown>;
  if (route.type === "home") return { type: "home" };
  if (route.type === "session" && typeof route.sessionID === "string") {
    return { type: "session", sessionID: route.sessionID };
  }
  return null;
}