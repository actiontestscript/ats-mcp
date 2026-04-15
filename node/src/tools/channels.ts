import { z } from "zod";
import type { AtsClient } from "../ats-client.js";
import { formatResult, type McpToolResult } from "./util.js";

export const startChannelSchema = {
  name: z.string().describe("Logical channel name (e.g. 'myApp', 'site1')."),
  target: z.string()
    .describe("Browser name (web: chrome/firefox/msedge/brave/opera), executable path (desktop), mobile-station endpoint (mobile), or base URL (api)."),
};

export async function startChannel(
  ats: AtsClient,
  args: { name: string; target: string },
): Promise<McpToolResult> {
  // BiDi console + network recording is auto-enabled by ats-core in REPL/MCP mode.
  const res = await ats.exec(`channel-start -> ${args.name} -> ${args.target}`, 120);
  return formatResult(res);
}

export const stopChannelSchema = {
  name: z.string().describe("Logical channel name to close."),
};

export async function stopChannel(
  ats: AtsClient,
  args: { name: string },
): Promise<McpToolResult> {
  const res = await ats.exec(`channel-close -> ${args.name}`, 30);
  return formatResult(res);
}

export const switchChannelSchema = {
  name: z.string().describe("Logical channel name to make active."),
};

export async function switchChannel(
  ats: AtsClient,
  args: { name: string },
): Promise<McpToolResult> {
  const res = await ats.exec(`channel-switch -> ${args.name}`, 10);
  return formatResult(res);
}
