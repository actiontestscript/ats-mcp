# ats-mcp

An [MCP](https://modelcontextprotocol.io) server that lets an LLM drive
[ActionTestScript](https://actiontestscript.org) test sessions — web,
mobile, desktop, and API — through ats-core's REPL.

Use it with Claude Code, Claude Desktop, Cursor, or any MCP-capable client
to have the assistant **actually interact** with a system under test:
launch channels, click elements, capture screenshots, inspect the DOM or
the mobile view hierarchy, run ATS scripts — all as tool calls.

Two distributions are available, both wired to the **same set of tools**:

| | Install | Best for |
|---|---|---|
| **npm** | `npx -y ats-mcp` | Node-friendly devs, the broader MCP community |
| **JAR** | Download `ats-mcp-X.Y.Z.jar` from [Releases](https://gitlab.com/actiontestscript/ats-mcp/-/releases) | Users who already have Java but no Node |

## How it works

```
MCP client (Claude Code / Desktop / …)
         │
         ▼
   ats-mcp launcher  (Node OR Java — see /node and /java in this repo)
         │
   spawns / loads
         │
         ▼
  AtsReplServer (ats-core)
         │
  ┌──────┼──────┬───────┐
  ▼      ▼      ▼       ▼
 web   mobile  desktop api
```

On first use, the launcher checks `~/.actiontestscript/libs/` for ats-core
and downloads the official bundle from
`https://actiontestscript.org/releases/ats-libs/<version>.zip` if missing.
Browser drivers are auto-managed by ats-core itself (it pulls from
`actiontestscript.org/releases/ats-drivers/...` per browser/version on
first `start_channel`).

## Prerequisites

- **Java 17+** (always required — ats-core is JVM)
- Node 18+ (only if you use the npm distribution)

## Configure your MCP client

### Claude Code

Add a `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "ats": {
      "command": "npx",
      "args": ["-y", "ats-mcp@latest"]
    }
  }
}
```

Or, with the JAR:

```json
{
  "mcpServers": {
    "ats": {
      "command": "java",
      "args": ["-jar", "/path/to/ats-mcp-0.2.0.jar"]
    }
  }
}
```

### Claude Desktop

Same shape, in `claude_desktop_config.json`.

## Environment variables

| Name                    | Purpose                                                          | Default                                |
|-------------------------|------------------------------------------------------------------|----------------------------------------|
| `ATS_VERSION`           | Version of `ats-automated-testing` to bootstrap.                 | `3.6.6`                                |
| `ATS_HOME`              | Where ATS libs and drivers live.                                  | `~/.actiontestscript`                  |
| `JAVA_BIN`              | Path to the `java` executable.                                    | `java` on PATH                         |

## Tools exposed

| Tool              | What it does                                              |
|-------------------|-----------------------------------------------------------|
| `start_channel`   | Open a web / mobile / desktop / api channel              |
| `stop_channel`    | Close a channel                                           |
| `switch_channel`  | Make a channel active                                     |
| `goto_url`        | Navigate to a URL (web)                                   |
| `click`           | Mouse-click on an element                                 |
| `send_keys`       | Type text into an element                                 |
| `scroll`          | Scroll the active channel                                 |
| `screenshot`      | Capture a PNG of the current state                        |
| `capture_tree`    | Dump the DOM / view hierarchy                             |
| `list_elements`   | Enumerate interactable elements                           |
| `run_ats_block`   | Execute a sequence of raw ATS action lines                |

`run_ats_block` accepts arbitrary ATS action lines for anything not yet
covered by a purpose-built tool.

## Repo layout

```
ats-mcp/
├── node/      — TypeScript implementation (published to npm)
├── java/      — Maven implementation (released as a fat JAR)
├── README.md
└── .gitlab-ci.yml
```

Both implementations target the same protocol surface and share the same
tool definitions.

## License

Apache-2.0 — same as ats-core.
