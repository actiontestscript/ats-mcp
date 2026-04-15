#!/usr/bin/env node
// ats-mcp — exposes ActionTestScript's REPL as MCP tools so LLMs can drive
// web/mobile/desktop/api test sessions. Transport is stdio, meant to be
// launched by an MCP-aware client (Claude Code, Claude Desktop, Cursor, …).

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { launchAts, type AtsServer } from "./ats-launcher.js";
import { AtsClient } from "./ats-client.js";

import { startChannel, startChannelSchema, stopChannel, stopChannelSchema, switchChannel, switchChannelSchema } from "./tools/channels.js";
import {
  click, clickSchema,
  sendKeys, sendKeysSchema,
  gotoUrl, gotoSchema,
  navigateBack, navigateBackSchema,
  navigateForward, navigateForwardSchema,
  refresh, refreshSchema,
  scroll, scrollSchema,
  runBlock, runBlockSchema,
  hover, hoverSchema,
  drag, dragSchema,
  drop, dropSchema,
  selectOption, selectOptionSchema,
  pressKey, pressKeySchema,
  fileUpload, fileUploadSchema,
} from "./tools/actions.js";
import {
  evaluateJs, evaluateJsSchema,
  windowResize, windowResizeSchema,
  windowSwitch, windowSwitchSchema,
  windowNewTab, windowNewTabSchema,
  windowClose, windowCloseSchema,
  handleDialog, handleDialogSchema,
} from "./tools/window.js";
import {
  screenshot, screenshotSchema,
  captureTree, captureTreeSchema,
  findElements, findElementsSchema,
  consoleLogs, consoleLogsSchema,
  networkList, networkListSchema,
  networkDetail, networkDetailSchema,
  networkCookies, networkCookiesSchema,
} from "./tools/capture.js";

type ToolDef = {
  name: string;
  description: string;
  schema: Record<string, z.ZodTypeAny>;
  handler: (ats: AtsClient, args: any) => Promise<{ content: any[]; isError?: boolean }>;
};

const tools: ToolDef[] = [
  { name: "start_channel", description: "Open a new ATS channel (web / mobile / desktop / api). Must be called before any action on that target.", schema: startChannelSchema, handler: startChannel },
  { name: "stop_channel",  description: "Close an ATS channel and release its resources.", schema: stopChannelSchema, handler: stopChannel },
  { name: "switch_channel", description: "Make a previously-started channel the active one for subsequent actions.", schema: switchChannelSchema, handler: switchChannel },
  { name: "click",         description: "Mouse-click on an element on the active channel.", schema: clickSchema, handler: click },
  { name: "send_keys",     description: "Type text into an element on the active channel.", schema: sendKeysSchema, handler: sendKeys },
  { name: "goto_url",      description: "Navigate the active web channel to a URL.", schema: gotoSchema, handler: gotoUrl },
  { name: "navigate_back",    description: "Navigate back in the browser history on the active web channel.", schema: navigateBackSchema, handler: navigateBack },
  { name: "navigate_forward", description: "Navigate forward in the browser history on the active web channel.", schema: navigateForwardSchema, handler: navigateForward },
  { name: "refresh",          description: "Reload the current page on the active web channel.", schema: refreshSchema, handler: refresh },
  { name: "scroll",        description: "Scroll the active channel by a pixel amount in a given direction.", schema: scrollSchema, handler: scroll },
  { name: "screenshot",    description: "Capture a screenshot of the active channel. Returns the file path of the PNG.", schema: screenshotSchema, handler: screenshot },
  { name: "capture_tree",  description: "Dump the DOM (web) or view hierarchy (mobile/desktop) of the active channel.", schema: captureTreeSchema, handler: captureTree },
  { name: "find_elements", description: "Find elements matching a CSS selector (web) or a SAP tag (SAP channel). Returns indexed enumeration. Use capture_tree first to discover the structure.", schema: findElementsSchema, handler: findElements },
  { name: "console_logs",   description: "Get JS console logs (log/warn/error) captured on the active web channel since it was opened.", schema: consoleLogsSchema, handler: consoleLogs },
  { name: "network_list",   description: "List HTTP requests captured on the active web channel (URL, status, timing). Each request gets an index usable in network_detail.", schema: networkListSchema, handler: networkList },
  { name: "network_detail", description: "Full request/response detail (headers, body) for one HTTP exchange — pass the index returned by network_list.", schema: networkDetailSchema, handler: networkDetail },
  { name: "network_cookies",description: "List cookies set on the active web channel.", schema: networkCookiesSchema, handler: networkCookies },
  { name: "hover",         description: "Move the mouse over an element on the active channel.", schema: hoverSchema, handler: hover },
  { name: "drag",          description: "Press and hold on an element (start of a drag — pair with drop).", schema: dragSchema, handler: drag },
  { name: "drop",          description: "Release on an element (end of a drag — must follow drag).", schema: dropSchema, handler: drop },
  { name: "select_option", description: "Select a <select> option by visible text, by value, or by 0-based index.", schema: selectOptionSchema, handler: selectOption },
  { name: "press_key",     description: "Press a special key (ENTER, TAB, ESC, arrows, F-keys…) — optionally on a target element.", schema: pressKeySchema, handler: pressKey },
  { name: "file_upload",   description: "Upload a local file to a file-input element.", schema: fileUploadSchema, handler: fileUpload },
  { name: "evaluate_js",   description: "Run JavaScript in the active web channel and return its value. ATS implicit waits do not apply — script runs once.", schema: evaluateJsSchema, handler: evaluateJs },
  { name: "window_resize", description: "Resize (and optionally move) the active channel's window.", schema: windowResizeSchema, handler: windowResize },
  { name: "window_switch", description: "Switch to another window/tab by index, name, or URL substring.", schema: windowSwitchSchema, handler: windowSwitch },
  { name: "window_new_tab",description: "Open a new browser tab, optionally navigating to a URL.", schema: windowNewTabSchema, handler: windowNewTab },
  { name: "window_close",  description: "Close the current window/tab on the active channel.", schema: windowCloseSchema, handler: windowClose },
  { name: "handle_dialog", description: "Handle a JS alert/confirm/prompt dialog: accept, dismiss, or click the default button. Pass 'text' to fill a prompt before accepting.", schema: handleDialogSchema, handler: handleDialog },
  { name: "run_ats_block", description: "Run a sequence of raw ATS action lines (advanced: when a purpose-built tool above doesn't fit).", schema: runBlockSchema, handler: runBlock },
];

async function main() {
  const atsVersion = process.env.ATS_VERSION;
  const javaBin = process.env.JAVA_BIN;
  const readyTimeout = Number(process.env.ATS_READY_TIMEOUT_MS) || 30_000;

  process.stderr.write("[ats-mcp] starting AtsReplServer via Maven-resolved classpath…\n");
  const ats: AtsServer = await launchAts({ atsVersion, javaBin, readyTimeoutMs: readyTimeout });
  process.stderr.write(`[ats-mcp] AtsReplServer ready on port ${ats.port}\n`);
  const client = new AtsClient(`http://127.0.0.1:${ats.port}`);

  const server = new Server(
    { name: "ats-mcp", version: "0.3.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(t.schema).map(([k, v]) => [k, zodToJsonSchema(v)]),
        ),
        required: Object.entries(t.schema)
          .filter(([, v]) => !v.isOptional())
          .map(([k]) => k),
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async req => {
    const tool = tools.find(t => t.name === req.params.name);
    if (!tool) {
      return { content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }], isError: true };
    }
    const schema = z.object(tool.schema);
    const parsed = schema.safeParse(req.params.arguments ?? {});
    if (!parsed.success) {
      return {
        content: [{ type: "text", text: `Invalid arguments for ${req.params.name}: ${parsed.error.message}` }],
        isError: true,
      };
    }
    try {
      return await tool.handler(client, parsed.data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Tool threw: ${msg}` }], isError: true };
    }
  });

  const transport = new StdioServerTransport();

  // When Claude Code exits, stdin closes — that's our cue to stop AtsReplServer
  // (which in turn kills its driver/browser subprocesses, otherwise they
  // linger as orphans). SIGINT/SIGTERM cover the explicit-kill case.
  let cleanedUp = false;
  const cleanup = async (reason: string) => {
    if (cleanedUp) return;
    cleanedUp = true;
    process.stderr.write(`[ats-mcp] cleanup (${reason})\n`);
    try { await ats.shutdown(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", () => cleanup("SIGINT"));
  process.on("SIGTERM", () => cleanup("SIGTERM"));
  process.stdin.on("end", () => cleanup("stdin EOF"));
  process.stdin.on("close", () => cleanup("stdin closed"));

  await server.connect(transport);
  process.stderr.write("[ats-mcp] ready\n");
}

/**
 * Minimal zod → JSON Schema conversion covering the primitives we use in
 * tool schemas. Keeps us from pulling in a heavier dependency like
 * zod-to-json-schema for a handful of types.
 */
function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  // Unwrap Optional/Default/Nullable to get the real type.
  let current: z.ZodTypeAny = schema;
  while (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodNullable) {
    current = current instanceof z.ZodDefault
      ? current._def.innerType
      : current._def.innerType;
  }
  const description = (schema as any).description;
  const base: Record<string, unknown> = {};
  if (description) base.description = description;

  if (current instanceof z.ZodString)  return { type: "string",  ...base };
  if (current instanceof z.ZodNumber)  return { type: "number",  ...base };
  if (current instanceof z.ZodBoolean) return { type: "boolean", ...base };
  if (current instanceof z.ZodEnum)    return { type: "string", enum: current.options, ...base };
  if (current instanceof z.ZodArray)   return { type: "array", items: zodToJsonSchema(current.element), ...base };
  return { type: "string", ...base };
}

main().catch(err => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[ats-mcp] fatal: ${msg}\n`);
  process.exit(1);
});
