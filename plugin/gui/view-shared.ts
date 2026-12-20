import ui from "@opencode/ui";

import { highlightParts } from "./model";

export function compactNodes(
  items: Array<UiNode | null | undefined | false>,
): UiNode[] {
  return items.filter((node): node is UiNode => Boolean(node));
}

export function richNodes(text: string, terms: readonly string[]): UiRichItem[] {
  return highlightParts(text, terms).map((part) =>
    part.hit ? { text: part.text, color: "accent", bold: true } : part.text,
  );
}

export function lineNode(
  text: string,
  terms: readonly string[],
  key: string,
  props: UiTextProps,
): UiNode {
  if (!text) return ui.text(" ", { key, ...props });
  return ui.rich(richNodes(text, terms), { key, ...props });
}

export function codeTextLines(
  lines: readonly string[],
  terms: readonly string[],
  keyPrefix: string,
): UiNode[] {
  return lines.map((line, index) =>
    ui.row({ key: `${keyPrefix}-${index}`, gap: 8, align: "start", w: "full" }, [
      ui.text(String(index + 1).padStart(2, "0"), {
        key: `${keyPrefix}-ln-${index}`,
        size: 11,
        color: "text-faint",
        mono: true,
        w: 28,
        noWrap: true,
      }),
      lineNode(line, terms, `${keyPrefix}-code-${index}`, {
        size: 12,
        color: "text-base",
        mono: true,
        wrap: true,
        grow: 1,
        shrink: true,
        selectable: true,
        lineHeight: 19,
      }),
    ]),
  );
}

export function infoRow(label: string, value: string, labelWidth = 56): UiNode {
  return ui.row({ key: `info-${label}`, gap: 8, align: "start", w: "full" }, [
    ui.text(label, {
      size: 11,
      color: "text-faint",
      w: labelWidth,
      noWrap: true,
    }),
    ui.text(value, {
      size: 12,
      color: "text-base",
      wrap: true,
      grow: 1,
      shrink: true,
      selectable: true,
    }),
  ]);
}

export function loadingNode(text: string): UiNode {
  return ui.row({ gap: 8, align: "center", pad: 12, w: "full" }, [
    ui.loader({ size: 14 }),
    ui.text(text, { size: 12, color: "text-weak", wrap: true, shrink: true }),
  ]);
}

export function errorNode(text: string, retry?: () => void): UiNode {
  return ui.row({ gap: 8, align: "center", wrap: true, pad: 8, w: "full" }, [
    ui.text(text, {
      size: 12,
      color: "status-danger",
      wrap: true,
      grow: 1,
      shrink: true,
      selectable: true,
    }),
    retry
      ? ui.button({ text: "重试", variant: "ghost", size: "small", onPress: retry })
      : null,
  ]);
}

export function emptyNode(text: string): UiNode {
  return ui.col({ w: "full", pad: 18, align: "center", gap: 4 }, [
    ui.text(text, { size: 12, color: "text-weak", wrap: true, textAlign: "center" }),
  ]);
}
