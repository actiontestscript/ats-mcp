import { z } from "zod";
import type { AtsClient } from "../ats-client.js";
import { formatResult, type McpToolResult } from "./util.js";

export const evaluateJsSchema = {
  code: z.string().describe(
    "JavaScript to execute in the active web channel. The script runs in the page context; " +
    "return a value to retrieve it.",
  ),
};
export async function evaluateJs(
  ats: AtsClient,
  args: { code: string },
): Promise<McpToolResult> {
  // ATS REPL syntax: `scripting -> jsCode`
  // One-line safety: collapse newlines so the parser treats it as a single line.
  const code = args.code.replace(/\r?\n/g, " ");
  const res = await ats.exec(`scripting -> ${code}`, 30);
  return formatResult(res);
}

export const windowResizeSchema = {
  width: z.number().int().positive().describe("Target width in pixels."),
  height: z.number().int().positive().describe("Target height in pixels."),
  x: z.number().int().optional().describe("Optional X position."),
  y: z.number().int().optional().describe("Optional Y position."),
};
export async function windowResize(
  ats: AtsClient,
  args: { width: number; height: number; x?: number; y?: number },
): Promise<McpToolResult> {
  // ATS REPL syntax: `window-resize -> x=N,y=N,width=N,height=N`
  const parts: string[] = [];
  if (args.x !== undefined) parts.push(`x=${args.x}`);
  if (args.y !== undefined) parts.push(`y=${args.y}`);
  parts.push(`width=${args.width}`);
  parts.push(`height=${args.height}`);
  const res = await ats.exec(`window-resize -> ${parts.join(",")}`, 30);
  return formatResult(res);
}

export const windowSwitchSchema = {
  by: z.enum(["index", "name", "url"]).describe(
    "How to identify the target window/tab.",
  ),
  value: z.string().describe(
    "For by=index: 0-based tab index. For by=name: window name/title. For by=url: URL substring.",
  ),
};
export async function windowSwitch(
  ats: AtsClient,
  args: { by: "index" | "name" | "url"; value: string },
): Promise<McpToolResult> {
  // ATS REPL syntax: `window-switch -> index|name|url -> value`
  const res = await ats.exec(`window-switch -> ${args.by} -> ${args.value}`, 30);
  return formatResult(res);
}

export const windowNewTabSchema = {
  url: z.string().url().optional().describe("Optional URL to open in the new tab."),
};
export async function windowNewTab(
  ats: AtsClient,
  args: { url?: string },
): Promise<McpToolResult> {
  // ATS REPL syntax: `window-new -> tab [-> url]`
  const line = args.url ? `window-new -> tab -> ${args.url}` : `window-new -> tab`;
  const res = await ats.exec(line, 60);
  return formatResult(res);
}

export const handleDialogSchema = {
  action: z.enum(["accept", "dismiss", "default"]).describe(
    "accept (OK), dismiss (Cancel), or default (default button).",
  ),
  text: z.string().optional().describe(
    "Optional prompt text. If provided, typed into a prompt dialog before the action — ignored for alert/confirm.",
  ),
};
export async function handleDialog(
  ats: AtsClient,
  args: { action: "accept" | "dismiss" | "default"; text?: string },
): Promise<McpToolResult> {
  // ATS dialog element syntax: `dialog [type = accept]` etc.
  // - accept/dismiss: click with that type
  // - default: click with no criteria
  // - with text: keyboard -> text -> dialog [type = accept]  (prompts)
  const elem = args.action === "default" ? `dialog` : `dialog [type = ${args.action}]`;
  const line = args.text
    ? `keyboard -> ${args.text} -> ${elem}`
    : `click -> ${elem}`;
  const res = await ats.exec(line, 30);
  return formatResult(res);
}

export const windowCloseSchema = {};
export async function windowClose(
  ats: AtsClient,
  _args: {},
): Promise<McpToolResult> {
  // Closes the current window/tab on the active channel.
  const res = await ats.exec(`window-close`, 30);
  return formatResult(res);
}
