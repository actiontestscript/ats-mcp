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

export const listElementsSchema = {
  parent: z.string().optional().describe(
    "Optional parent selector to scope the listing. Omit for the whole screen.",
  ),
};
export async function listElements(
  ats: AtsClient,
  args: { parent?: string },
): Promise<McpToolResult> {
  const cmd = args.parent ? `elements -> ${args.parent}` : "elements";
  const res = await ats.exec(cmd, 30);
  return formatResult(res);
}
