import { z } from "zod";
import type { AtsClient } from "../ats-client.js";
import { formatResult, type McpToolResult } from "./util.js";

export const startChannelSchema = {
  name: z.string().describe("Logical channel name (e.g. 'myApp', 'site1')."),
  type: z.enum(["web", "mobile", "desktop", "api"])
    .describe("Channel type: web (browser via WebDriver), mobile (Android/iOS via mobile-station), desktop, or api."),
  target: z.string()
    .describe("Target for the channel: URL for web, 'mobile://ip:port/package' for mobile, executable path for desktop, base URL for api."),
};

export async function startChannel(
  ats: AtsClient,
  args: { name: string; type: string; target: string },
): Promise<McpToolResult> {
  const cmd = `channel-start -> ${args.name} -> ${args.target}`;
  const res = await ats.exec(cmd, 120);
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
