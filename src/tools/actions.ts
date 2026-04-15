import { z } from "zod";
import type { AtsClient } from "../ats-client.js";
import { formatResult, type McpToolResult } from "./util.js";

const elementSelector = z.string().describe(
  "ATS element selector. Example: 'BUTTON [@id='submit']' or 'INPUT [@name='login']'. " +
  "See ATS documentation for full syntax.",
);

export const clickSchema = { element: elementSelector };
export async function click(ats: AtsClient, args: { element: string }) {
  const res = await ats.exec(`mouse-key -> click -> ${args.element}`, 30);
  return formatResult(res);
}

export const sendKeysSchema = {
  element: elementSelector,
  text: z.string().describe("Text to type into the element."),
};
export async function sendKeys(ats: AtsClient, args: { element: string; text: string }) {
  const res = await ats.exec(`text -> ${args.text} -> ${args.element}`, 30);
  return formatResult(res);
}

export const gotoSchema = {
  url: z.string().url().describe("URL to navigate to (web channel only)."),
};
export async function gotoUrl(ats: AtsClient, args: { url: string }) {
  const res = await ats.exec(`goto-url -> ${args.url}`, 60);
  return formatResult(res);
}

export const scrollSchema = {
  element: elementSelector.optional(),
  direction: z.enum(["up", "down", "left", "right"]).describe("Scroll direction."),
  amount: z.number().int().positive().default(300).describe("Scroll amount in pixels."),
};
export async function scroll(
  ats: AtsClient,
  args: { element?: string; direction: string; amount: number },
): Promise<McpToolResult> {
  const target = args.element ?? "";
  const res = await ats.exec(
    `mouse-scroll -> ${args.direction} -> ${args.amount}${target ? " -> " + target : ""}`,
    30,
  );
  return formatResult(res);
}

export const runBlockSchema = {
  actions: z.array(z.string()).describe(
    "Raw ATS action lines to execute in order. Each is a single line, e.g. 'click -> #submit'. " +
    "Use this when you need a multi-step sequence in one tool call.",
  ),
  stop_on_error: z.boolean().default(true)
    .describe("If true, stop at the first action that errors; if false, run all."),
};
export async function runBlock(
  ats: AtsClient,
  args: { actions: string[]; stop_on_error: boolean },
): Promise<McpToolResult> {
  const results: string[] = [];
  for (let i = 0; i < args.actions.length; i++) {
    const res = await ats.exec(args.actions[i], 60);
    results.push(`[${i + 1}] ${args.actions[i]}\n${res.raw}`);
    if (args.stop_on_error && !res.ok) break;
  }
  return {
    content: [{ type: "text", text: results.join("\n---\n") }],
  };
}
