package com.ats.mcp;

import java.io.File;
import java.io.PrintStream;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;

import io.modelcontextprotocol.json.McpJsonDefaults;
import io.modelcontextprotocol.json.McpJsonMapper;
import io.modelcontextprotocol.server.McpServer;
import io.modelcontextprotocol.server.McpServerFeatures;
import io.modelcontextprotocol.server.McpSyncServer;
import io.modelcontextprotocol.server.transport.StdioServerTransportProvider;
import io.modelcontextprotocol.spec.McpSchema.CallToolResult;
import io.modelcontextprotocol.spec.McpSchema.ServerCapabilities;
import io.modelcontextprotocol.spec.McpSchema.TextContent;
import io.modelcontextprotocol.spec.McpSchema.Tool;

/**
 * Entry point. Lifecycle:
 * <ol>
 *   <li>Snapshot stdout for the MCP transport, redirect System.out → System.err
 *       so nothing pollutes the JSON-RPC stream.</li>
 *   <li>{@link AtsBootstrap#ensureLibs()} — download/unzip ats-libs if missing.</li>
 *   <li>Spawn {@code java -cp ats-libs/* com.ats.tools.AtsReplServer --port N}
 *       as a child process — NOT in-JVM via URLClassLoader. The classloader
 *       approach trips Selenium's BiDi {@code Augmenter} (its ServiceLoader
 *       walks {@code Thread.currentThread().getContextClassLoader()}, and the
 *       HttpServer worker threads inherit the system CL, not ours), which
 *       silently disables BiDi recording. A fresh JVM with a system-class-
 *       loader classpath behaves identically to the official AtsRepl.</li>
 *   <li>Wait for /status, stand up the {@link McpSyncServer} with our 9 tools,
 *       connect to stdio, and pump stdin until EOF.</li>
 * </ol>
 *
 * Tool calls become tab-separated commands posted to {@code /cmd} on the
 * loopback ATS REPL — same wire format ats-core's own REPL uses.
 */
public final class AtsMcpLauncher {

    private static final HttpClient HTTP = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(2))
        .build();

    public static void main(String[] args) throws Exception {
        // Stdout hygiene — see class javadoc.
        final PrintStream realStdout = System.out;
        System.setOut(System.err);

        String atsVersion = System.getenv().getOrDefault("ATS_VERSION", "3.6.6");
        AtsBootstrap boot = new AtsBootstrap(atsVersion);
        boot.ensureLibs();
        boot.ensureSystemDriver();

        // Spawn AtsReplServer as a fresh JVM child process so its classpath is
        // the system CL (BiDi Augmenter requires this) and its lifecycle is
        // tied to ours via the OS process tree.
        int atsPort = findFreePort();
        Path libsDir = boot.libsDir();
        String javaBin = System.getenv().getOrDefault("JAVA_BIN",
            new File(System.getProperty("java.home"), "bin/java").getPath());
        String classpath = libsDir.toAbsolutePath() + File.separator + "*";

        ProcessBuilder pb = new ProcessBuilder(
            javaBin, "-cp", classpath,
            "com.ats.tools.AtsReplServer", "--port", String.valueOf(atsPort));
        pb.redirectErrorStream(true);
        pb.redirectOutput(ProcessBuilder.Redirect.DISCARD);
        Process atsProc = pb.start();

        waitReady(atsPort, 90_000);
        System.err.println("[ats-mcp] AtsReplServer ready on port " + atsPort
            + " (pid=" + atsProc.pid() + ")");

        // When Claude Code closes stdin, our stdin pump (set up below) calls
        // System.exit, this hook runs, and we kill the AtsReplServer subprocess
        // tree. taskkill /T walks the kernel-side tree so chromedriver, the
        // ATS desktop driver, and the browser all go down with it.
        final int finalPort = atsPort;
        final long replPid = atsProc.pid();
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            System.err.println("[ats-mcp] shutting down");
            try {
                HTTP.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + finalPort + "/shutdown"))
                        .GET().timeout(Duration.ofSeconds(2)).build(),
                    HttpResponse.BodyHandlers.discarding());
            } catch (Exception ignored) {}
            killProcessTree(replPid);
        }, "ats-mcp-shutdown"));

        AtsClient ats = new AtsClient("http://127.0.0.1:" + atsPort);

        // Wire MCP.
        McpJsonMapper json = McpJsonDefaults.getMapper();

        // Forward System.in through a pipe so we can detect EOF — Claude Code
        // shuts an MCP server down by closing stdin, but it doesn't always
        // send SIGTERM. Without this, our main thread would stay parked on
        // join() forever and the shutdown hook would never run.
        java.io.PipedInputStream forwardedIn = new java.io.PipedInputStream(64 * 1024);
        final java.io.PipedOutputStream forwardOut = new java.io.PipedOutputStream(forwardedIn);
        Thread stdinPump = new Thread(() -> {
            byte[] buf = new byte[8192];
            try {
                int n;
                while ((n = System.in.read(buf)) > 0) {
                    forwardOut.write(buf, 0, n);
                    forwardOut.flush();
                }
            } catch (java.io.IOException ignored) {}
            System.err.println("[ats-mcp] stdin closed, exiting");
            try { forwardOut.close(); } catch (java.io.IOException ignored) {}
            System.exit(0);
        }, "ats-mcp-stdin-pump");
        stdinPump.setDaemon(false); // keep JVM alive while stdin is open
        stdinPump.start();

        StdioServerTransportProvider transport =
            new StdioServerTransportProvider(json, forwardedIn, realStdout);

        McpSyncServer server = McpServer.sync(transport)
            .serverInfo("ats-mcp", "0.4.0")
            .capabilities(ServerCapabilities.builder().tools(true).build())
            .tools(
                toolStartChannel(json, ats),
                toolStopChannel(json, ats),
                toolSwitchChannel(json, ats),
                toolGotoUrl(json, ats),
                toolNavigateBack(json, ats),
                toolNavigateForward(json, ats),
                toolRefresh(json, ats),
                toolClick(json, ats),
                toolSendKeys(json, ats),
                toolScroll(json, ats),
                toolScreenshot(json, ats),
                toolCaptureTree(json, ats),
                toolFindElements(json, ats),
                toolConsoleLogs(json, ats),
                toolNetworkList(json, ats),
                toolNetworkDetail(json, ats),
                toolNetworkCookies(json, ats),
                toolHover(json, ats),
                toolDrag(json, ats),
                toolDrop(json, ats),
                toolSelectOption(json, ats),
                toolPressKey(json, ats),
                toolFileUpload(json, ats),
                toolEvaluateJs(json, ats),
                toolWindowResize(json, ats),
                toolWindowSwitch(json, ats),
                toolWindowNewTab(json, ats),
                toolWindowClose(json, ats),
                toolHandleDialog(json, ats),
                toolRunBlock(json, ats)
            )
            .build();

        System.err.println("[ats-mcp] ready");
        Thread.currentThread().join();
    }

    // ── Tool factories ─────────────────────────────────────────────────────

    private static McpServerFeatures.SyncToolSpecification toolStartChannel(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("start_channel")
                .description("Open a new ATS channel. 'target' is the browser name for web (chrome/firefox/msedge/brave/opera), executable path for desktop, mobile-station endpoint for mobile, or base URL for api. BiDi console + network recording is enabled automatically by ats-core REPL/MCP — console_logs / network_list / network_cookies will have data without any extra flag.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "name":   { "type": "string", "description": "Logical channel name." },
                        "target": { "type": "string", "description": "Browser name (web), executable path (desktop), mobile-station endpoint, or api base URL." }
                      },
                      "required": ["name", "target"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("channel-start -> "
                + req.arguments().get("name") + " -> " + req.arguments().get("target"), 120)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolStopChannel(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("stop_channel")
                .description("Close an ATS channel and release its resources.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "name": { "type": "string" } },
                      "required": ["name"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("channel-close -> " + req.arguments().get("name"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolSwitchChannel(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("switch_channel")
                .description("Make a previously-started channel the active one.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "name": { "type": "string" } },
                      "required": ["name"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("channel-switch -> " + req.arguments().get("name"), 10)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolGotoUrl(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("goto_url")
                .description("Navigate the active web channel to a URL.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "url": { "type": "string" } },
                      "required": ["url"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("goto-url -> " + req.arguments().get("url"), 60)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolNavigateBack(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("navigate_back")
                .description("Navigate back in the browser history on the active web channel.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("goto-url -> back", 60)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolNavigateForward(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("navigate_forward")
                .description("Navigate forward in the browser history on the active web channel.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("goto-url -> next", 60)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolRefresh(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("refresh")
                .description("Reload the current page on the active web channel.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("goto-url -> refresh", 60)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolClick(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("click")
                .description("Mouse-click on an element.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "element": { "type": "string", "description": "ATS element selector." } },
                      "required": ["element"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("click -> " + req.arguments().get("element"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolSendKeys(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("send_keys")
                .description("Type text into an element. Maps to ATS 'keyboard' action.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "element": { "type": "string" },
                        "text":    { "type": "string" }
                      },
                      "required": ["element", "text"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec(
                "keyboard -> " + req.arguments().get("text") + " -> " + req.arguments().get("element"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolScroll(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("scroll")
                .description("Scroll a target element vertically. 'amount' is a signed pixel value: positive scrolls down, negative scrolls up. ATS REPL syntax: `scroll -> value -> ELEM`.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "element": { "type": "string", "description": "Element selector to scroll." },
                        "amount":  { "type": "integer", "description": "Signed pixel offset. Defaults to 300 (down)." }
                      },
                      "required": ["element"] }""")
                .build())
            .callHandler((exchange, req) -> {
                Object amt = req.arguments().get("amount");
                int amount = (amt instanceof Number) ? ((Number) amt).intValue() : 300;
                String el = String.valueOf(req.arguments().get("element"));
                return ok(ats.exec("scroll -> " + amount + " -> " + el, 30));
            })
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolFindElements(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("find_elements")
                .description("Find elements matching a CSS selector (web) or a SAP tag (SAP channel). Returns an enumeration with index, tag, id, name, value, class, text. Use capture_tree first to discover the structure.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "selector": { "type": "string", "description": "CSS selector (web) e.g. 'a.btn', or SAP tag (SAP channel)." }
                      },
                      "required": ["selector"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("find -> " + req.arguments().get("selector"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolScreenshot(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("screenshot")
                .description("Capture a screenshot of the active channel. Returns the file path of the PNG.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("screenshot", 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolCaptureTree(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("capture_tree")
                .description("Dump the DOM (web) or view hierarchy (mobile/desktop) of the active channel.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("source", 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolConsoleLogs(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("console_logs")
                .description("Get JS console logs (log/warn/error) captured on the active web channel since it was opened.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("console-logs", 10)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolNetworkList(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("network_list")
                .description("List HTTP requests captured on the active web channel (URL, status, timing). Each request gets an index usable in network_detail.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("network-list", 10)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolNetworkDetail(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("network_detail")
                .description("Full request/response detail (headers, body) for one HTTP exchange — pass the index returned by network_list.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "index": { "type": "integer", "description": "1-based index from network_list." } },
                      "required": ["index"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("network-detail -> " + req.arguments().get("index"), 10)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolNetworkCookies(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("network_cookies")
                .description("List cookies set on the active web channel.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("network-cookies", 10)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolHover(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("hover")
                .description("Move the mouse over an element on the active channel.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "element": { "type": "string", "description": "ATS element selector." } },
                      "required": ["element"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("over -> " + req.arguments().get("element"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolDrag(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("drag")
                .description("Press and hold on an element (start of a drag — pair with drop).")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "element": { "type": "string" } },
                      "required": ["element"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("drag -> " + req.arguments().get("element"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolDrop(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("drop")
                .description("Release on an element (end of a drag — must follow drag).")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": { "element": { "type": "string" } },
                      "required": ["element"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("drop -> " + req.arguments().get("element"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolSelectOption(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("select_option")
                .description("Select a <select> option by visible text, by value, or by 0-based index.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "element": { "type": "string" },
                        "by":      { "type": "string", "enum": ["text", "value", "index"] },
                        "value":   { "type": "string" }
                      },
                      "required": ["element", "by", "value"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec(
                "select -> " + req.arguments().get("by") + "=" + req.arguments().get("value")
                    + " -> " + req.arguments().get("element"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolPressKey(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("press_key")
                .description("Press a special key (ENTER, TAB, ESC, DELETE, BACK, arrows, HOME, END, PAGE_UP, PAGE_DOWN, F1-F12). Optional target element.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "key":     { "type": "string", "description": "Key name without the $KEY- prefix, e.g. ENTER, TAB." },
                        "element": { "type": "string", "description": "Optional target element; omit to send to focused element." }
                      },
                      "required": ["key"] }""")
                .build())
            .callHandler((exchange, req) -> {
                String key = String.valueOf(req.arguments().get("key")).toUpperCase();
                Object el = req.arguments().get("element");
                String token = "$KEY-" + key + "$";
                String line = (el == null || String.valueOf(el).isEmpty())
                    ? "keyboard -> " + token
                    : "keyboard -> " + token + " -> " + el;
                return ok(ats.exec(line, 30));
            })
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolFileUpload(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("file_upload")
                .description("Upload a local file to a file-input element.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "element": { "type": "string", "description": "Target file input." },
                        "path":    { "type": "string", "description": "Absolute path to the file." }
                      },
                      "required": ["element", "path"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec(
                "upload -> " + req.arguments().get("path") + " -> " + req.arguments().get("element"), 60)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolEvaluateJs(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("evaluate_js")
                .description("Run JavaScript in the active web channel and return its value. Script runs once (no implicit waits).")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "code": { "type": "string", "description": "JavaScript expression or function body. Return a value to retrieve it." }
                      },
                      "required": ["code"] }""")
                .build())
            .callHandler((exchange, req) -> {
                String code = String.valueOf(req.arguments().get("code")).replace("\r\n", " ").replace("\n", " ");
                return ok(ats.exec("scripting -> " + code, 30));
            })
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolWindowResize(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("window_resize")
                .description("Resize (and optionally move) the active channel's window.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "width":  { "type": "integer" },
                        "height": { "type": "integer" },
                        "x":      { "type": "integer" },
                        "y":      { "type": "integer" }
                      },
                      "required": ["width", "height"] }""")
                .build())
            .callHandler((exchange, req) -> {
                StringBuilder spec = new StringBuilder();
                Object x = req.arguments().get("x");
                Object y = req.arguments().get("y");
                if (x instanceof Number) spec.append("x=").append(((Number) x).intValue()).append(",");
                if (y instanceof Number) spec.append("y=").append(((Number) y).intValue()).append(",");
                spec.append("width=").append(((Number) req.arguments().get("width")).intValue());
                spec.append(",height=").append(((Number) req.arguments().get("height")).intValue());
                return ok(ats.exec("window-resize -> " + spec, 30));
            })
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolWindowSwitch(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("window_switch")
                .description("Switch to another window/tab by 0-based index, by window name/title, or by URL substring.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "by":    { "type": "string", "enum": ["index", "name", "url"] },
                        "value": { "type": "string", "description": "Index (e.g. '1'), name, or URL substring." }
                      },
                      "required": ["by", "value"] }""")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec(
                "window-switch -> " + req.arguments().get("by") + " -> " + req.arguments().get("value"), 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolWindowNewTab(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("window_new_tab")
                .description("Open a new browser tab, optionally navigating to a URL.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "url": { "type": "string", "description": "Optional URL to open." }
                      } }""")
                .build())
            .callHandler((exchange, req) -> {
                Object url = req.arguments().get("url");
                String line = (url == null || String.valueOf(url).isEmpty())
                    ? "window-new -> tab"
                    : "window-new -> tab -> " + url;
                return ok(ats.exec(line, 60));
            })
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolWindowClose(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("window_close")
                .description("Close the current window/tab on the active channel.")
                .inputSchema(json, "{ \"type\": \"object\", \"properties\": {} }")
                .build())
            .callHandler((exchange, req) -> ok(ats.exec("window-close", 30)))
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolHandleDialog(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("handle_dialog")
                .description("Handle a JS alert/confirm/prompt dialog: accept, dismiss, or click the default button. Pass 'text' to fill a prompt before accepting.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "action": { "type": "string", "enum": ["accept", "dismiss", "default"] },
                        "text":   { "type": "string", "description": "Optional text for prompt dialogs." }
                      },
                      "required": ["action"] }""")
                .build())
            .callHandler((exchange, req) -> {
                String action = String.valueOf(req.arguments().get("action"));
                Object text = req.arguments().get("text");
                String elem = "default".equals(action) ? "dialog" : "dialog [type = " + action + "]";
                String line = (text != null && !String.valueOf(text).isEmpty())
                    ? "keyboard -> " + text + " -> " + elem
                    : "click -> " + elem;
                return ok(ats.exec(line, 30));
            })
            .build();
    }

    private static McpServerFeatures.SyncToolSpecification toolRunBlock(McpJsonMapper json, AtsClient ats) {
        return McpServerFeatures.SyncToolSpecification.builder()
            .tool(Tool.builder()
                .name("run_ats_block")
                .description("Run a sequence of raw ATS action lines. Use when no purpose-built tool fits.")
                .inputSchema(json, """
                    { "type": "object",
                      "properties": {
                        "actions": { "type": "array", "items": { "type": "string" } }
                      },
                      "required": ["actions"] }""")
                .build())
            .callHandler((exchange, req) -> {
                @SuppressWarnings("unchecked")
                List<String> actions = (List<String>) req.arguments().getOrDefault("actions", List.of());
                StringBuilder out = new StringBuilder();
                boolean error = false;
                for (String a : actions) {
                    out.append("> ").append(a).append('\n');
                    String resp = ats.exec(a, 60);
                    out.append(resp).append('\n');
                    if (looksLikeError(resp)) { error = true; break; }
                }
                return CallToolResult.builder()
                    .content(List.of(new TextContent(out.toString())))
                    .isError(error)
                    .build();
            })
            .build();
    }

    // ── Helpers ────────────────────────────────────────────────────────────

    private static int findFreePort() throws Exception {
        try (ServerSocket s = new ServerSocket(0)) { return s.getLocalPort(); }
    }

    /**
     * Kills the AtsReplServer subprocess tree (java + chromedriver + browser
     * + ATS desktop driver). On Windows, {@code taskkill /F /T /PID} is the
     * only reliable way — ProcessHandle.descendants() misses processes that
     * have detached (e.g. windowsdriver.exe). Other OSes use SIGKILL on the
     * descendants depth-first.
     */
    private static void killProcessTree(long pid) {
        if (System.getProperty("os.name", "").toLowerCase().contains("win")) {
            try {
                new ProcessBuilder("taskkill", "/F", "/T", "/PID", String.valueOf(pid))
                    .redirectOutput(ProcessBuilder.Redirect.DISCARD)
                    .redirectError(ProcessBuilder.Redirect.DISCARD)
                    .start()
                    .waitFor(5, java.util.concurrent.TimeUnit.SECONDS);
            } catch (Exception ignored) {}
        } else {
            ProcessHandle.of(pid).ifPresent(AtsMcpLauncher::killTreeRecursive);
        }
    }

    private static void killTreeRecursive(ProcessHandle ph) {
        ph.descendants().toList().forEach(child -> {
            killTreeRecursive(child);
            try { child.destroyForcibly(); } catch (Exception ignored) {}
        });
        try { ph.destroyForcibly(); } catch (Exception ignored) {}
    }

    private static void waitReady(int port, int timeoutMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        HttpRequest req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/status"))
            .GET().timeout(Duration.ofSeconds(2)).build();
        while (System.currentTimeMillis() < deadline) {
            try {
                HttpResponse<Void> resp = HTTP.send(req, HttpResponse.BodyHandlers.discarding());
                if (resp.statusCode() == 200) return;
            } catch (Exception ignored) {}
            Thread.sleep(250);
        }
        throw new RuntimeException("AtsReplServer did not become ready within " + timeoutMs + "ms");
    }

    private static CallToolResult ok(String text) {
        return CallToolResult.builder()
            .content(List.of(new TextContent(text)))
            .isError(looksLikeError(text))
            .build();
    }

    private static boolean looksLikeError(String text) {
        return text != null && (text.startsWith("E\t") || text.contains("\nE\t"));
    }

    /** Minimal POST-text wrapper around AtsReplServer's /cmd endpoint. */
    private static final class AtsClient {
        private final String base;
        AtsClient(String base) { this.base = base; }
        String exec(String command, int timeoutSeconds) {
            try {
                HttpResponse<String> resp = HTTP.send(
                    HttpRequest.newBuilder(URI.create(base + "/cmd"))
                        .POST(HttpRequest.BodyPublishers.ofString(command, StandardCharsets.UTF_8))
                        .header("Content-Type", "text/plain; charset=utf-8")
                        .header("X-Ats-Timeout", String.valueOf(timeoutSeconds))
                        .timeout(Duration.ofSeconds(timeoutSeconds + 30L))
                        .build(),
                    HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                return resp.body();
            } catch (Exception e) {
                return "E\t" + System.currentTimeMillis() + "\tats-mcp\t" + e.getMessage();
            }
        }
    }
}
