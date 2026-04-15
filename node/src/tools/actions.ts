import { z } from "zod";
import type { AtsClient } from "../ats-client.js";
import { formatResult, type McpToolResult } from "./util.js";

const elementSelector = z.string().describe(
  "ATS element selector. Example: 'BUTTON [@id='submit']' or 'INPUT [@name='login']'. " +
  "See ATS documentation for full syntax.",
);

export const clickSchema = { element: elementSelector };
export async function click(ats: AtsClient, args: { element: string }) {
  const res = await ats.exec(`click -> ${args.element}`, 30);
  return formatResult(res);
}

export const hoverSchema = { element: elementSelector };
export async function hover(ats: AtsClient, args: { element: string }) {
  const res = await ats.exec(`over -> ${args.element}`, 30);
  return formatResult(res);
}

export const dragSchema = { element: elementSelector };
export async function drag(ats: AtsClient, args: { element: string }) {
  // Press-and-hold on the source element. Pair with `drop` on the target.
  const res = await ats.exec(`drag -> ${args.element}`, 30);
  return formatResult(res);
}

export const dropSchema = { element: elementSelector };
export async function drop(ats: AtsClient, args: { element: string }) {
  // Release on the target element. Must follow a `drag`.
  const res = await ats.exec(`drop -> ${args.element}`, 30);
  return formatResult(res);
}

export const selectOptionSchema = {
  element: elementSelector,
  by: z.enum(["text", "value", "index"]).describe(
    "How to match the option: by visible text, by value attribute, or by 0-based index.",
  ),
  value: z.string().describe("Text/value/index to select."),
};
export async function selectOption(
  ats: AtsClient,
  args: { element: string; by: "text" | "value" | "index"; value: string },
) {
  // ATS REPL syntax: `select -> by=value -> ELEM`
  const res = await ats.exec(`select -> ${args.by}=${args.value} -> ${args.element}`, 30);
  return formatResult(res);
}

export const pressKeySchema = {
  key: z.string().describe(
    "Special key name: ENTER, TAB, ESC, DELETE, BACK, UP, DOWN, LEFT, RIGHT, HOME, END, PAGE_UP, PAGE_DOWN, F1..F12.",
  ),
  element: elementSelector.optional().describe("Optional target element; if omitted, sends to the focused element."),
};
export async function pressKey(
  ats: AtsClient,
  args: { key: string; element?: string },
) {
  // ATS special-key syntax inside keyboard text: $KEY-NAME$
  const keyToken = `$KEY-${args.key.toUpperCase()}$`;
  const line = args.element
    ? `keyboard -> ${keyToken} -> ${args.element}`
    : `keyboard -> ${keyToken}`;
  const res = await ats.exec(line, 30);
  return formatResult(res);
}

export const fileUploadSchema = {
  element: elementSelector.describe(
    "Target file input element (INPUT[@type='file'] or trigger button).",
  ),
  path: z.string().describe("Absolute path to the file to upload."),
};
export async function fileUpload(
  ats: AtsClient,
  args: { element: string; path: string },
) {
  const res = await ats.exec(`upload -> ${args.path} -> ${args.element}`, 60);
  return formatResult(res);
}

export const sendKeysSchema = {
  element: elementSelector,
  text: z.string().describe("Text to type into the element."),
};
export async function sendKeys(ats: AtsClient, args: { element: string; text: string }) {
  // ATS REPL syntax: `keyboard -> text [-> ELEM]`
  const res = await ats.exec(`keyboard -> ${args.text} -> ${args.element}`, 30);
  return formatResult(res);
}

export const gotoSchema = {
  url: z.string().url().describe("URL to navigate to (web channel only)."),
};
export async function gotoUrl(ats: AtsClient, args: { url: string }) {
  const res = await ats.exec(`goto-url -> ${args.url}`, 60);
  return formatResult(res);
}

export const navigateBackSchema = {};
export async function navigateBack(ats: AtsClient, _args: {}) {
  const res = await ats.exec(`goto-url -> back`, 60);
  return formatResult(res);
}

export const navigateForwardSchema = {};
export async function navigateForward(ats: AtsClient, _args: {}) {
  const res = await ats.exec(`goto-url -> next`, 60);
  return formatResult(res);
}

export const refreshSchema = {};
export async function refresh(ats: AtsClient, _args: {}) {
  const res = await ats.exec(`goto-url -> refresh`, 60);
  return formatResult(res);
}

export const scrollSchema = {
  element: elementSelector,
  amount: z.number().int().default(300).describe("Signed pixel offset: positive scrolls down, negative up."),
};
export async function scroll(
  ats: AtsClient,
  args: { element: string; amount: number },
): Promise<McpToolResult> {
  // ATS REPL syntax: `scroll -> value -> ELEM`
  const res = await ats.exec(`scroll -> ${args.amount} -> ${args.element}`, 30);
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
