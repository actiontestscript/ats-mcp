// Resolves the ats-core classpath via Maven and spawns AtsReplServer.
// Lifecycle: launched once per MCP server instance, killed on exit.

import { spawn, ChildProcess, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The pom.xml lives at the package root (one level above dist/).
const POM_PATH = path.resolve(__dirname, "..", "pom.xml");

export interface AtsServer {
  port: number;
  process: ChildProcess;
  shutdown: () => Promise<void>;
}

/**
 * Pick a free TCP port by letting the OS assign one.
 */
async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        reject(new Error("Failed to bind ephemeral port"));
      }
    });
  });
}

/**
 * Ask Maven to resolve ats-core + transitive deps and emit the classpath.
 * Maven caches in ~/.m2 on first run; subsequent runs are instant.
 */
async function resolveClasspath(atsVersion: string | undefined): Promise<string> {
  const mvn = process.env.MVN_BIN ?? "mvn";
  const args = [
    "-f", POM_PATH,
    "-q",
    "dependency:build-classpath",
    "-Dmdep.outputFilterFile=true",
    "-Dmdep.includeScope=runtime",
  ];
  if (atsVersion) args.push(`-Dats.version=${atsVersion}`);

  try {
    const { stdout } = await execFileAsync(mvn, args, {
      maxBuffer: 64 * 1024 * 1024,
    });
    // Maven emits lines like `classpath=/path/a.jar:/path/b.jar` — grab the first.
    const match = stdout.split(/\r?\n/).find(l => l.startsWith("classpath="));
    if (!match) throw new Error("Could not find classpath in mvn output");
    return match.substring("classpath=".length);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to resolve ats-core via Maven. Is 'mvn' on your PATH? ` +
      `Set MVN_BIN to override.\nUnderlying error: ${msg}`
    );
  }
}

/**
 * Probe the REPL server's /status endpoint until it responds (or we give up).
 */
async function waitForReady(port: number, timeoutMs: number): Promise<void> {
  const url = `http://127.0.0.1:${port}/status`;
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url, { method: "GET" });
      if (resp.ok) return;
    } catch (e) {
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`AtsReplServer did not become ready within ${timeoutMs}ms: ${msg}`);
}

/**
 * Spin up a fresh AtsReplServer and return a handle to it.
 */
export async function launchAts(opts: {
  atsVersion?: string;
  javaBin?: string;
  readyTimeoutMs?: number;
} = {}): Promise<AtsServer> {
  const classpath = await resolveClasspath(opts.atsVersion);
  const javaBin = opts.javaBin ?? process.env.JAVA_BIN ?? "java";
  const port = await findFreePort();

  const child = spawn(
    javaBin,
    ["-cp", classpath, "com.ats.tools.AtsReplServer", "--port", String(port)],
    {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }
  );

  // Surface fatal java errors. AtsReplServer writes its normal I/O over HTTP,
  // so anything on stderr is worth logging.
  child.stderr?.on("data", chunk => {
    process.stderr.write(`[ats-core] ${chunk}`);
  });
  child.on("exit", (code, signal) => {
    console.error(`[ats-core] exited code=${code} signal=${signal}`);
  });

  try {
    await waitForReady(port, opts.readyTimeoutMs ?? 30_000);
  } catch (e) {
    try { child.kill(); } catch {}
    throw e;
  }

  return {
    port,
    process: child,
    async shutdown() {
      try {
        await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST" });
      } catch {
        // If /shutdown fails, fall through to SIGTERM.
      }
      child.kill();
    },
  };
}
