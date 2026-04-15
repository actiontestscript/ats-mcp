// Thin client for AtsReplServer. Posts one ATS command at a time, parses the
// tab-separated response into a structured result.

export type AtsLine =
  | { kind: "info"; timestamp: number; action: string; details: string }
  | { kind: "error"; timestamp: number; context: string; message: string }
  | { kind: "element"; index: number; attrs: Record<string, string> }
  | { kind: "image"; path: string }
  | { kind: "source"; html: string }
  | { kind: "ready" }
  | { kind: "ok"; message: string }
  | { kind: "raw"; text: string };

export interface AtsResult {
  raw: string;
  lines: AtsLine[];
  /** True if the response contained no `E\t…` lines. */
  ok: boolean;
  /** First error message if any. */
  error?: string;
}

export class AtsClient {
  constructor(private readonly baseUrl: string) {}

  async exec(command: string, timeoutSeconds = 30): Promise<AtsResult> {
    const resp = await fetch(`${this.baseUrl}/cmd`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Ats-Timeout": String(timeoutSeconds),
      },
      body: command,
    });
    const raw = await resp.text();
    return parseReplResponse(raw);
  }

  async cancel(): Promise<void> {
    await fetch(`${this.baseUrl}/cancel`, { method: "POST" });
  }
}

/**
 * Parse the tab-separated output produced by AtsReplServer.
 * Format (from ats-core's AtsRepl):
 *   E\t<ts>\t<context>\t<message>
 *   I\t<ts>\t<action>\t<details>
 *   ELM\t<idx>\tkey=value\tkey=value...
 *   IMG\t<path>
 *   SRC\t<html>
 *   OK\t<message>
 *   READY
 */
export function parseReplResponse(raw: string): AtsResult {
  const lines: AtsLine[] = [];
  let error: string | undefined;

  for (const rawLine of raw.split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split("\t");
    const tag = parts[0];
    switch (tag) {
      case "READY":
        lines.push({ kind: "ready" });
        break;
      case "OK":
        lines.push({ kind: "ok", message: parts.slice(1).join("\t") });
        break;
      case "E": {
        const ts = Number(parts[1]) || 0;
        const context = parts[2] ?? "";
        const message = parts.slice(3).join("\t");
        lines.push({ kind: "error", timestamp: ts, context, message });
        if (!error) error = `[${context}] ${message}`;
        break;
      }
      case "I": {
        const ts = Number(parts[1]) || 0;
        const action = parts[2] ?? "";
        const details = parts.slice(3).join("\t");
        lines.push({ kind: "info", timestamp: ts, action, details });
        break;
      }
      case "ELM": {
        const index = Number(parts[1]) || 0;
        const attrs: Record<string, string> = {};
        for (const kv of parts.slice(2)) {
          const eq = kv.indexOf("=");
          if (eq > 0) attrs[kv.substring(0, eq)] = kv.substring(eq + 1);
        }
        lines.push({ kind: "element", index, attrs });
        break;
      }
      case "IMG":
        lines.push({ kind: "image", path: parts.slice(1).join("\t") });
        break;
      case "SRC":
        lines.push({ kind: "source", html: parts.slice(1).join("\t") });
        break;
      default:
        lines.push({ kind: "raw", text: rawLine });
    }
  }

  return { raw, lines, ok: !error, error };
}
