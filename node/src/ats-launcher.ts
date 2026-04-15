// Bootstraps ats-core from the official Agilitest distribution and spawns
// AtsReplServer. Lifecycle: launched once per MCP server instance, killed on
// exit.
//
// On first run for a given version, the lib bundle is downloaded to
// `~/.actiontestscript/libs/`. On subsequent runs the existing libs are
// reused. Browser drivers are auto-managed by ats-core itself (it pulls
// from `actiontestscript.org/releases/ats-drivers/...` per browser/version
// at first channel-start).

import { spawn, ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { Readable } from "node:stream";

const LIBS_BASE = "https://actiontestscript.org/releases/ats-libs";
const DRIVERS_BASE = "https://actiontestscript.org/releases/ats-drivers";
const DEFAULT_VERSION = "3.6.6";

type DriverOs = { path: string; exe: string; ext: "zip" | "tgz" };

function detectDriverOs(): DriverOs {
  if (process.platform === "win32") return { path: "windows", exe: "windowsdriver.exe", ext: "zip" };
  if (process.platform === "darwin") return { path: "macos",   exe: "macosdriver",       ext: "tgz" };
  return { path: "linux", exe: "linuxdriver", ext: "tgz" };
}

function driversDir(): string {
  return path.join(atsHome(), "drivers");
}

async function runDriverVersion(exe: string): Promise<string | null> {
  return new Promise(resolve => {
    const child = spawn(exe, ["-version"], { windowsHide: true });
    let out = "";
    child.stdout?.on("data", d => out += d.toString());
    child.on("error", () => resolve(null));
    child.on("close", () => {
      // Expected: "WindowsDriver 2.0.1" — last whitespace-separated token.
      const parts = out.trim().split(/\s+/);
      resolve(parts.length > 0 ? parts[parts.length - 1] : null);
    });
  });
}

function cmpSemver(a: string, b: string): number {
  const pa = a.split(".").map(n => parseInt(n, 10));
  const pb = b.split(".").map(n => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

async function fetchLatestDriverVersion(os: DriverOs): Promise<string> {
  const resp = await fetch(`${DRIVERS_BASE}/${os.path}/system/`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} on listing`);
  const html = await resp.text();
  const pat = new RegExp(`href="(\\d+\\.\\d+\\.\\d+)\\.${os.ext}"`, "g");
  let best: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = pat.exec(html)) !== null) {
    if (!best || cmpSemver(m[1], best) > 0) best = m[1];
  }
  if (!best) throw new Error(`No driver versions found at ${DRIVERS_BASE}/${os.path}/system/`);
  return best;
}

async function extractTgz(archive: string, destDir: string): Promise<void> {
  // tar is ubiquitous on macOS/Linux; never called on Windows.
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archive, "-C", destDir], { windowsHide: true });
    let stderr = "";
    child.stderr?.on("data", d => stderr += d.toString());
    child.on("error", reject);
    child.on("close", code => code === 0
      ? resolve()
      : reject(new Error(`tar exit ${code}: ${stderr.trim()}`)));
  });
}

async function ensureSystemDriver(): Promise<void> {
  const os = detectDriverOs();
  const dir = driversDir();
  const exe = path.join(dir, os.exe);
  let local: string | null = null;
  try {
    if (fs.existsSync(exe)) local = await runDriverVersion(exe);
  } catch {}
  let remote: string;
  try {
    remote = await fetchLatestDriverVersion(os);
  } catch (e) {
    if (local) {
      process.stderr.write(`[ats-mcp] using cached system driver ${local} (offline: ${(e as Error).message})\n`);
      return;
    }
    throw new Error(`Cannot fetch driver list and no local cache: ${(e as Error).message}`);
  }
  if (local === remote) {
    process.stderr.write(`[ats-mcp] system driver up-to-date (${remote})\n`);
    return;
  }
  process.stderr.write(`[ats-mcp] installing system driver ${local ? local + " → " : ""}${remote}\n`);
  await fsp.mkdir(dir, { recursive: true });
  const archive = path.join(atsHome(), `system-driver-${remote}.${os.ext}`);
  const url = `${DRIVERS_BASE}/${os.path}/system/${remote}.${os.ext}`;
  const resp = await fetch(url);
  if (!resp.ok || !resp.body) throw new Error(`Failed to download ${url}: HTTP ${resp.status}`);
  const out = fs.createWriteStream(archive);
  await pipeline(Readable.fromWeb(resp.body as any), out);
  if (os.ext === "zip") {
    await unzipTo(archive, dir);
  } else {
    await extractTgz(archive, dir);
  }
  await fsp.unlink(archive);
  if (os.path !== "windows") {
    try { await fsp.chmod(exe, 0o755); } catch {}
  }
}

export interface AtsServer {
  port: number;
  process: ChildProcess;
  shutdown: () => Promise<void>;
}

function atsHome(): string {
  return process.env.ATS_HOME ?? path.join(os.homedir(), ".actiontestscript");
}

function libsDir(): string {
  return path.join(atsHome(), "libs");
}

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

async function libsLookComplete(libs: string): Promise<boolean> {
  try {
    const entries = await fsp.readdir(libs);
    return entries.some(n => n.startsWith("ats-automated-testing-") && n.endsWith(".jar"));
  } catch {
    return false;
  }
}

async function downloadLibs(version: string, libs: string): Promise<void> {
  const url = `${LIBS_BASE}/${version}.zip`;
  process.stderr.write(`[ats-mcp] downloading ${url}\n`);
  const resp = await fetch(url);
  if (!resp.ok || !resp.body) {
    throw new Error(`Failed to download ${url}: HTTP ${resp.status}`);
  }
  await fsp.mkdir(atsHome(), { recursive: true });
  const zipPath = path.join(atsHome(), `ats-libs-${version}.zip`);
  const out = fs.createWriteStream(zipPath);
  await pipeline(Readable.fromWeb(resp.body as any), out);

  process.stderr.write(`[ats-mcp] extracting to ${libs}\n`);
  await fsp.mkdir(libs, { recursive: true });
  await unzipTo(zipPath, libs);
  await fsp.unlink(zipPath);
}

/**
 * Tiny pure-Node zip extraction. Avoids an extra npm dep — the zip format
 * we get from ats-libs only uses STORED and DEFLATE, both handled inline.
 */
async function unzipTo(zipPath: string, destDir: string): Promise<void> {
  const buf = await fsp.readFile(zipPath);
  // Locate end-of-central-directory: scan from end, max 64 KB comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a zip file (no EOCD)");
  const cdEntries = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);

  for (let n = 0; n < cdEntries; n++) {
    if (buf.readUInt32LE(cdOff) !== 0x02014b50) {
      throw new Error("Bad central directory signature");
    }
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.slice(cdOff + 46, cdOff + 46 + nameLen).toString("utf8");

    // Local header has its own name+extra lengths — stick to those for the
    // data offset, central-directory values can disagree.
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + localNameLen + localExtraLen;
    const compData = buf.slice(dataOff, dataOff + compSize);

    const out = path.join(destDir, name);
    if (!path.resolve(out).startsWith(path.resolve(destDir))) {
      throw new Error(`Zip-slip: ${name}`);
    }
    if (name.endsWith("/")) {
      await fsp.mkdir(out, { recursive: true });
    } else {
      await fsp.mkdir(path.dirname(out), { recursive: true });
      let data: Buffer;
      if (method === 0) {
        data = compData;
      } else if (method === 8) {
        data = await new Promise<Buffer>((resolve, reject) => {
          zlib.inflateRaw(compData, (err, result) => {
            if (err) reject(err); else resolve(result);
          });
        });
      } else {
        throw new Error(`Unsupported compression method ${method} for ${name}`);
      }
      await fsp.writeFile(out, data);
    }
    cdOff += 46 + nameLen + extraLen + commentLen;
  }
}

async function ensureLibs(version: string): Promise<void> {
  const libs = libsDir();
  if (await libsLookComplete(libs)) {
    process.stderr.write(`[ats-mcp] using existing libs at ${libs}\n`);
    return;
  }
  await downloadLibs(version, libs);
}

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

export async function launchAts(opts: {
  atsVersion?: string;
  javaBin?: string;
  readyTimeoutMs?: number;
} = {}): Promise<AtsServer> {
  const version = opts.atsVersion ?? process.env.ATS_VERSION ?? DEFAULT_VERSION;
  await ensureLibs(version);
  await ensureSystemDriver();

  const javaBin = opts.javaBin ?? process.env.JAVA_BIN ?? "java";
  const port = await findFreePort();
  // Wildcard classpath — Java handles the glob itself, no shell expansion.
  const classpath = path.join(libsDir(), "*");

  const child = spawn(
    javaBin,
    ["-cp", classpath, "com.ats.tools.AtsReplServer", "--port", String(port)],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  child.stderr?.on("data", chunk => {
    process.stderr.write(`[ats-core] ${chunk}`);
  });
  child.on("exit", (code, signal) => {
    process.stderr.write(`[ats-core] exited code=${code} signal=${signal}\n`);
  });

  try {
    await waitForReady(port, opts.readyTimeoutMs ?? 60_000);
  } catch (e) {
    try { child.kill(); } catch {}
    throw e;
  }

  return {
    port,
    process: child,
    async shutdown() {
      // Best-effort graceful: tell AtsReplServer to drop its latch.
      try {
        await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "GET" });
      } catch {}
      // Kill the entire process tree (java + chromedriver + browser + ATS
      // desktop driver). AtsReplServer's /shutdown alone leaves drivers
      // orphaned. On Windows we use taskkill /T; elsewhere SIGKILL on PGID.
      if (child.pid !== undefined) {
        try {
          if (process.platform === "win32") {
            const { spawnSync } = await import("node:child_process");
            spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true });
          } else {
            try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
          }
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
    },
  };
}
