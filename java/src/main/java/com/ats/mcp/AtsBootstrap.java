package com.ats.mcp;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Discovers (or downloads + extracts) the canonical ATS libs and drivers under
 * {@code ~/.actiontestscript/}. Same convention as the agilitest-editor uses,
 * so the MCP server piggybacks on a setup the user may already have.
 *
 * <p>Resolved URLs:
 * <ul>
 *   <li>libs:    {@code https://actiontestscript.org/releases/ats-libs/<version>.zip}</li>
 *   <li>drivers: handled by ats-core itself once the libs are present —
 *       it queries {@code https://actiontestscript.org/releases/ats-drivers/...}
 *       per browser/platform on first channel-start.</li>
 * </ul>
 */
final class AtsBootstrap {

    private static final String LIBS_BASE = "https://actiontestscript.org/releases/ats-libs/";
    private static final String DRIVERS_BASE = "https://actiontestscript.org/releases/ats-drivers/";

    private enum DriverOs {
        WINDOWS("windows", "windowsdriver.exe", "zip"),
        MACOS  ("macos",   "macosdriver",       "tgz"),
        LINUX  ("linux",   "linuxdriver",       "tgz");
        final String path, exe, ext;
        DriverOs(String p, String e, String x) { path = p; exe = e; ext = x; }
    }

    private final String atsVersion;
    private final Path atsHome;

    AtsBootstrap(String atsVersion) {
        this.atsVersion = atsVersion;
        String env = System.getenv("ATS_HOME");
        Path base = (env != null && !env.isBlank())
            ? Paths.get(env)
            : Paths.get(System.getProperty("user.home"), ".actiontestscript");
        this.atsHome = base;
    }

    Path libsDir() {
        return atsHome.resolve("libs");
    }

    Path driversDir() {
        return atsHome.resolve("drivers");
    }

    /**
     * Ensure ~/.actiontestscript/drivers/ has the latest system driver (the
     * one that drives desktop apps — browser drivers are fetched on-demand
     * by ats-core itself). Compares local {@code <driver> -version} output
     * against the Apache-index listing of available versions and upgrades
     * if newer. On network failure: falls back to whatever is cached, or
     * fails if nothing is cached.
     */
    void ensureSystemDriver() throws IOException, InterruptedException {
        DriverOs os = detectOs();
        Path dir = driversDir();
        Path exe = dir.resolve(os.exe);
        String local = null;
        if (Files.exists(exe)) {
            try { local = runDriverVersion(exe); } catch (Exception ignored) {}
        }
        String remote;
        try {
            remote = fetchLatestDriverVersion(os);
        } catch (Exception e) {
            if (local != null) {
                System.err.println("[ats-mcp] using cached system driver " + local
                    + " (offline: " + e.getMessage() + ")");
                return;
            }
            throw new IOException("Cannot fetch driver list and no local cache: " + e.getMessage(), e);
        }
        if (remote.equals(local)) {
            System.err.println("[ats-mcp] system driver up-to-date (" + remote + ")");
            return;
        }
        System.err.println("[ats-mcp] installing system driver "
            + (local == null ? "" : local + " → ") + remote);
        Files.createDirectories(dir);
        Path archive = atsHome.resolve("system-driver-" + remote + "." + os.ext);
        download(DRIVERS_BASE + os.path + "/system/" + remote + "." + os.ext, archive);
        if ("zip".equals(os.ext)) {
            unzip(archive, dir);
        } else {
            extractTgz(archive, dir);
        }
        Files.deleteIfExists(archive);
        if (os != DriverOs.WINDOWS && Files.exists(exe)) {
            try { exe.toFile().setExecutable(true); } catch (Exception ignored) {}
        }
    }

    private static DriverOs detectOs() {
        String name = System.getProperty("os.name", "").toLowerCase();
        if (name.contains("win")) return DriverOs.WINDOWS;
        if (name.contains("mac") || name.contains("darwin")) return DriverOs.MACOS;
        return DriverOs.LINUX;
    }

    private static String runDriverVersion(Path exe) throws IOException, InterruptedException {
        Process p = new ProcessBuilder(exe.toString(), "-version")
            .redirectErrorStream(true).start();
        String out = new String(p.getInputStream().readAllBytes());
        p.waitFor();
        // Expected format: "WindowsDriver 2.0.1" — take the last whitespace-separated token.
        String[] parts = out.trim().split("\\s+");
        return parts.length > 0 ? parts[parts.length - 1] : null;
    }

    private static String fetchLatestDriverVersion(DriverOs os) throws IOException, InterruptedException {
        HttpClient client = HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NORMAL)
            .connectTimeout(Duration.ofSeconds(10)).build();
        HttpResponse<String> resp = client.send(
            HttpRequest.newBuilder(URI.create(DRIVERS_BASE + os.path + "/system/"))
                .timeout(Duration.ofSeconds(15)).build(),
            HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() / 100 != 2) throw new IOException("HTTP " + resp.statusCode());
        java.util.regex.Pattern pat = java.util.regex.Pattern.compile(
            "href=\"(\\d+\\.\\d+\\.\\d+)\\." + os.ext + "\"");
        java.util.regex.Matcher m = pat.matcher(resp.body());
        String best = null;
        while (m.find()) {
            String v = m.group(1);
            if (best == null || compareSemver(v, best) > 0) best = v;
        }
        if (best == null) throw new IOException("No driver versions found at " + DRIVERS_BASE + os.path + "/system/");
        return best;
    }

    private static int compareSemver(String a, String b) {
        String[] pa = a.split("\\.");
        String[] pb = b.split("\\.");
        for (int i = 0; i < 3; i++) {
            int diff = Integer.parseInt(pa[i]) - Integer.parseInt(pb[i]);
            if (diff != 0) return diff;
        }
        return 0;
    }

    private static void extractTgz(Path archive, Path destDir) throws IOException, InterruptedException {
        // tar is ubiquitous on macOS/Linux; we never hit this branch on Windows.
        ProcessBuilder pb = new ProcessBuilder(
            "tar", "-xzf", archive.toString(), "-C", destDir.toString());
        pb.redirectErrorStream(true);
        Process p = pb.start();
        String out = new String(p.getInputStream().readAllBytes());
        int code = p.waitFor();
        if (code != 0) throw new IOException("tar failed (" + code + "): " + out);
    }

    /**
     * Make sure {@link #libsDir()} contains the ats-core jar of the requested
     * version (heuristic: any jar named {@code ats-automated-testing-*.jar}
     * is good enough). Downloads + unzips the official bundle if not.
     */
    void ensureLibs() throws IOException, InterruptedException {
        Path libs = libsDir();
        if (libsLookComplete(libs)) {
            System.err.println("[ats-mcp] using existing libs at " + libs);
            return;
        }
        Files.createDirectories(libs);
        String url = LIBS_BASE + atsVersion + ".zip";
        Path zip = atsHome.resolve("ats-libs-" + atsVersion + ".zip");
        System.err.println("[ats-mcp] downloading " + url);
        download(url, zip);
        System.err.println("[ats-mcp] extracting to " + libs);
        unzip(zip, libs);
        Files.deleteIfExists(zip);
    }

    /**
     * The libs bundle ships ~160 jars; we only check that ats-core is present
     * to avoid a full directory scan. Good enough — if libs are partially
     * present from a previous failed install, the user can wipe the directory.
     */
    private static boolean libsLookComplete(Path libs) {
        if (!Files.isDirectory(libs)) return false;
        try (var s = Files.list(libs)) {
            return s.anyMatch(p -> {
                String name = p.getFileName().toString();
                return name.startsWith("ats-automated-testing-") && name.endsWith(".jar");
            });
        } catch (IOException e) {
            return false;
        }
    }

    private static void download(String url, Path target) throws IOException, InterruptedException {
        HttpClient client = HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NORMAL)
            .connectTimeout(Duration.ofSeconds(10))
            .build();
        HttpResponse<InputStream> resp = client.send(
            HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofMinutes(10))
                .build(),
            HttpResponse.BodyHandlers.ofInputStream());
        if (resp.statusCode() / 100 != 2) {
            throw new IOException("HTTP " + resp.statusCode() + " for " + url);
        }
        try (InputStream in = resp.body();
             OutputStream out = Files.newOutputStream(target)) {
            in.transferTo(out);
        }
    }

    private static void unzip(Path zip, Path destDir) throws IOException {
        try (ZipInputStream zis = new ZipInputStream(Files.newInputStream(zip))) {
            ZipEntry e;
            while ((e = zis.getNextEntry()) != null) {
                Path out = destDir.resolve(e.getName()).normalize();
                // Safety: prevent zip-slip outside destDir.
                if (!out.startsWith(destDir)) {
                    throw new IOException("Zip-slip attempt: " + e.getName());
                }
                if (e.isDirectory()) {
                    Files.createDirectories(out);
                } else {
                    Files.createDirectories(out.getParent());
                    Files.copy(zis, out, StandardCopyOption.REPLACE_EXISTING);
                }
            }
        }
    }

    /** All `*.jar` files under {@link #libsDir()} as classloader URLs. */
    URL[] libsClasspath() throws IOException {
        List<URL> urls = new ArrayList<>();
        try (var s = Files.list(libsDir())) {
            s.filter(p -> p.toString().endsWith(".jar")).forEach(p -> {
                try { urls.add(p.toUri().toURL()); }
                catch (Exception ignored) {}
            });
        }
        if (urls.isEmpty()) {
            throw new IOException("No jars found in " + libsDir());
        }
        return urls.toArray(URL[]::new);
    }
}
