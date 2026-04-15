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
import { click, clickSchema, sendKeys, sendKeysSchema, gotoUrl, gotoSchema, scroll, scrollSchema, runBlock, runBlockSchema } from "./tools/actions.js";
import { screenshot, screenshotSchema, captureTree, captureTreeSchema, listElements, listElementsSchema } from "./tools/capture.js";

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
  { name: "scroll",        description: "Scroll the active channel by a pixel amount in a given direction.", schema: scrollSchema, handler: scroll },
  { name: "screenshot",    description: "Capture a screenshot of the active channel. Returns the file path of the PNG.", schema: screenshotSchema, handler: screenshot },
  { name: "capture_tree",  description: "Dump the DOM (web) or view hierarchy (mobile/desktop) of the active channel.", schema: captureTreeSchema, handler: captureTree },
  { name: "list_elements", description: "List interactable elements on the active channel, optionally scoped to a parent.", schema: listElementsSchema, handler: listElements },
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
    { name: "ats-mcp", version: "0.1.0" },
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

  const cleanup = async () => {
    try { await ats.shutdown(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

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
