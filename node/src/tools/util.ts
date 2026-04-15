import type { AtsResult } from "../ats-client.js";

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/**
 * Convert an AtsResult into the shape the MCP SDK expects. Errors are
 * surfaced as text content + `isError: true` so the caller sees them
 * without the call itself failing.
 */
export function formatResult(res: AtsResult): McpToolResult {
  if (!res.ok && res.error) {
    return {
      content: [{ type: "text", text: `ATS error: ${res.error}\n\n--- full output ---\n${res.raw}` }],
      isError: true,
    };
  }
  return { content: [{ type: "text", text: res.raw }] };
}
