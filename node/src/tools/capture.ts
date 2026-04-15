import { z } from "zod";
import type { AtsClient } from "../ats-client.js";
import { formatResult, type McpToolResult } from "./util.js";

export const screenshotSchema = {};
export async function screenshot(ats: AtsClient, _args: {}): Promise<McpToolResult> {
  // AtsRepl emits `IMG\t<path>` for screenshots. The MCP client returns the
  // path as text — the caller can then read the file if needed.
  const res = await ats.exec("screenshot", 30);
  const imgLine = res.lines.find(l => l.kind === "image");
  const text = imgLine?.kind === "image"
    ? `Screenshot saved to ${imgLine.path}`
    : res.raw;
  return { content: [{ type: "text", text }] };
}

export const captureTreeSchema = {};
export async function captureTree(ats: AtsClient, _args: {}): Promise<McpToolResult> {
  // Source dump of the current channel — DOM for web, view hierarchy for mobile.
  const res = await ats.exec("source", 30);
  return formatResult(res);
}

export const findElementsSchema = {
  selector: z.string().describe(
    "CSS selector (web) e.g. 'a.btn', or SAP tag (SAP channel). Use capture_tree first to discover the structure.",
  ),
};
export async function findElements(
  ats: AtsClient,
  args: { selector: string },
): Promise<McpToolResult> {
  const res = await ats.exec(`find -> ${args.selector}`, 30);
  return formatResult(res);
}

// ── Browser introspection (web-only — no-op on other channel types) ──

export const consoleLogsSchema = {};
export async function consoleLogs(ats: AtsClient, _args: {}): Promise<McpToolResult> {
  const res = await ats.exec("console-logs", 10);
  return formatResult(res);
}

export const networkListSchema = {};
export async function networkList(ats: AtsClient, _args: {}): Promise<McpToolResult> {
  const res = await ats.exec("network-list", 10);
  return formatResult(res);
}

export const networkDetailSchema = {
  index: z.number().int().positive().describe("1-based index from network_list."),
};
export async function networkDetail(
  ats: AtsClient,
  args: { index: number },
): Promise<McpToolResult> {
  const res = await ats.exec(`network-detail -> ${args.index}`, 10);
  return formatResult(res);
}

export const networkCookiesSchema = {};
export async function networkCookies(ats: AtsClient, _args: {}): Promise<McpToolResult> {
  const res = await ats.exec("network-cookies", 10);
  return formatResult(res);
}
