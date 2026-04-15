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
