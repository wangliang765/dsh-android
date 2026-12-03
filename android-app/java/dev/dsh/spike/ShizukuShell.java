package dev.dsh.spike;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.json.JSONObject;

/**
 * M5 Shizuku shell: the {@code /shell/run} endpoint of {@link BridgeServer}.
 *
 * Runs one command line as the adb shell user (uid 2000) the way Shizuku's own
 * {@code rish} script does: {@code app_process} loads Shizuku's loader dex,
 * which connects to the Shizuku server on behalf of this app's uid. The dex is
 * read from the installed Shizuku APK at runtime (and again after a Shizuku
 * update), so nothing of Shizuku ships inside DSH.
 *
 * Android 14+ refuses a writable dex on that class path, hence the read-only
 * dance in {@link #ensureDex}. The command itself always passes the operation
 * gate first; a short safety list keeps the catastrophic ones out regardless.
 *
 * rish is built for interactive terminals and its loader does not fit one-shot
 * capture (verified on API 36): the remote stderr is never forwarded, the
 * remote exit status is lost — the loader exits 0 no matter what — and the
 * remote stdout lands on the loader's stdout OR stderr, which one is a startup
 * race. {@link #wrapper} recovers all three: the command travels as a heredoc
 * to a remote subshell that writes its stderr to a temp file and echoes the
 * status behind a per-call marker line, while the local side merges both
 * streams and splits them back apart on that marker.
 */
final class ShizukuShell {
    private static final String TAG = "dsh-shell";
    static final String SHIZUKU_PACKAGE = "moe.shizuku.privileged.api";
    /** Loader dex Shizuku ships as an asset of its own APK. */
    private static final String DEX_ENTRY = "assets/rish_shizuku.dex";
    private static final String DEX_NAME = "rish_shizuku.dex";
    /** Kept inline per stream; anything longer is spilled whole into the workspace. */
    private static final int INLINE_CAP = 256 * 1024;
    /** Hard ceiling on what is buffered; output past it is discarded. */
    private static final int HARD_CAP = 16 * 1024 * 1024;
    private static final int DEFAULT_TIMEOUT_MS = 30_000;
    private static final int MAX_TIMEOUT_MS = 120_000;
    /**
     * Catastrophic-only: the confirmation prompt is the real gate, a pattern
     * cannot stop a determined command. These are the ones one miss should
     * never reach: power cycling, factory reset, wiping or removing DSH itself,
     * and device-owner changes.
     */
    private static final Pattern BLOCKED = Pattern.compile(
        "\\b(reboot|shutdown|poweroff)\\b|factory[ _-]?reset|\\bsvc\\s+power\\b"
        + "|\\bpm\\s+(uninstall|clear)\\s+(--user\\s+\\d+\\s+)?dev\\.dsh\\.spike\\b"
        + "|\\bdpm\\s+(set-device-owner|clear-device-owner|remove-active-admin)\\b",
        Pattern.CASE_INSENSITIVE);
    /** The wrapper echoes the remote status behind this line; the token is per call. */
    private static final Pattern RESULT_MARKER = Pattern.compile("__DSH_RC__(\\d+)__([0-9a-f]{8})__END__");

    private ShizukuShell() {}

    static boolean installed(Context context) {
        try {
            context.getPackageManager().getApplicationInfo(SHIZUKU_PACKAGE, 0);
            return true;
        } catch (PackageManager.NameNotFoundException absent) {
            return false;
        }
    }

    static void run(DshService owner, Socket socket, JSONObject req) {
        try {
            String command = req.optString("command", "").trim();
            if (command.isEmpty()) throw refusal("command is required", "BAD_ARGS");
            if (command.length() > 20_000) throw refusal("command is too long (max 20000 chars)", "BAD_ARGS");
            Matcher blocked = BLOCKED.matcher(command);
            if (blocked.find()) {
                throw refusal("命令被设备操控安全清单拒绝（" + blocked.group() + "）：重启、恢复出厂、清除或卸载 DSH 自身、变更设备所有者不能经由此工具执行。",
                    "SHELL_COMMAND_BLOCKED");
            }
            int timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, req.optInt("timeoutMs", DEFAULT_TIMEOUT_MS)));
            DeviceGate.Verdict verdict = DeviceGate.confirm(owner, "shell", "DSH 请求执行命令", "$ " + firstLine(command));
            if (!DeviceGate.passes(verdict)) throw BridgeServer.gateRefusal(verdict);

            Result result = execute(owner, command, timeoutMs);
            record("ok", firstLine(result.parsed.stdout));
            boolean truncated = result.merged.size() > INLINE_CAP;
            String spillPath = truncated ? spill(owner, result.merged) : null;
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("stdout", stream(result.parsed.stdout, truncated, spillPath))
                .put("stderr", stream(result.parsed.stderr, truncated, spillPath))
                .put("exitCode", result.parsed.rc == null ? result.loaderExit : result.parsed.rc)
                .put("timedOut", result.timedOut)
                .put("durationMs", result.durationMs));
        } catch (BridgeServer.Refusal refusal) {
            record(refusal.code, refusal.getMessage());
            BridgeServer.safeRespond(socket, 200, BridgeServer.errStatic(refusal.getMessage(), refusal.code));
        } catch (Exception failure) {
            record("BRIDGE_INTERNAL", String.valueOf(failure.getMessage()));
            Log.e(TAG, "shell run failed", failure);
            BridgeServer.safeRespond(socket, 500,
                BridgeServer.errStatic(String.valueOf(failure.getMessage()), "BRIDGE_INTERNAL"));
        }
    }

    // ── layered status ───────────────────────────────────────────────────

    /**
     * Last loader outcome for the status surface: installation is a separate
     * fact ({@link #installed}), and "does it actually work" is only ever known
     * after a real attempt — so it stays "never" until then instead of guessing.
     */
    private static volatile String lastProbe = "never";
    private static volatile String lastProbeDetail = "";
    private static volatile long lastProbeAt;

    static String lastProbe() { return lastProbe; }
    static String lastProbeDetail() { return lastProbeDetail; }
    static long lastProbeAt() { return lastProbeAt; }

    private static void record(String state, String detail) {
        lastProbe = state;
        lastProbeDetail = detail == null ? "" : (detail.length() > 300 ? detail.substring(0, 300) : detail);
        lastProbeAt = System.currentTimeMillis();
    }

    /** One loader invocation: provisioning, app_process, capture, parse, launch-failure mapping. */
    private static final class Result {
        Parsed parsed;
        Capture merged;
        boolean timedOut;
        int loaderExit;
        long durationMs;
    }

    private static Result execute(Context owner, String command, int timeoutMs) throws Exception {
        File dex = ensureDex(owner);
        long started = System.currentTimeMillis();
        String token = String.format("%08x", new java.security.SecureRandom().nextInt());
        List<String> argv = new ArrayList<>();
        Collections.addAll(argv, "/system/bin/app_process",
            "-Djava.class.path=" + dex.getAbsolutePath(),
            "/system/bin", "--nice-name=rish", "rikka.shizuku.shell.ShizukuShellLoader",
            "-c", wrapper(command, token));
        ProcessBuilder builder = new ProcessBuilder(argv);
        // Shizuku checks that this package belongs to the calling uid; the
        // node runtime and this process share it.
        builder.environment().put("RISH_APPLICATION_ID", owner.getPackageName());
        // The remote stdout comes back on either loader stream: read merged,
        // split apart on the marker.
        builder.redirectErrorStream(true);
        Process process;
        try {
            process = builder.start();
        } catch (IOException launchFailed) {
            throw refusal("系统不允许 DSH 的进程启动 app_process（" + launchFailed.getMessage() + "）。",
                "RISH_LAUNCH_FAILED");
        }
        Capture merged = new Capture();
        Thread reader = pump(process.getInputStream(), merged);
        // EOF on rish's stdin is fine: the wrapper does not read it, and the
        // loader's stdin forwarding ends quietly.
        process.getOutputStream().close();
        boolean finished;
        try {
            finished = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            finished = false;
        }
        boolean timedOut = !finished;
        if (timedOut) {
            process.destroyForcibly();
            try {
                process.waitFor(3, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        join(reader);
        int loaderExit;
        try {
            loaderExit = process.exitValue();
        } catch (IllegalThreadStateException stillRunning) {
            loaderExit = -1;
        }
        Result result = new Result();
        result.merged = merged;
        result.timedOut = timedOut;
        result.loaderExit = loaderExit;
        result.durationMs = System.currentTimeMillis() - started;
        result.parsed = parse(merged, token);
        if (!timedOut && result.parsed.rc == null) refuseIfLauncherFailed(merged);
        return result;
    }

    /**
     * User-initiated, side-effect-free capability check ("测试" in the device
     * sheet): runs {@code id} through the loader and returns the layered state.
     * Not gated — the user pressing the button is the same consent the gate
     * notification asks for, and the command is fixed.
     */
    static JSONObject probe(Context owner) throws Exception {
        JSONObject out = new JSONObject();
        try {
            Result result = execute(owner, "id", 15_000);
            String text = result.parsed.stdout == null ? "" : result.parsed.stdout;
            out.put("durationMs", result.durationMs);
            if (result.timedOut) {
                record("SHIZUKU_TIMEOUT", "loader did not answer in 15s");
                out.put("state", "SHIZUKU_TIMEOUT");
            } else if (text.contains("uid=2000(shell)")) {
                record("ok", firstLine(text));
                out.put("state", "ok").put("stdout", firstLine(text));
            } else {
                record("UNEXPECTED_OUTPUT", firstLine(text));
                out.put("state", "UNEXPECTED_OUTPUT").put("stdout", firstLine(text));
            }
        } catch (BridgeServer.Refusal refusal) {
            record(refusal.code, refusal.getMessage());
            out.put("state", refusal.code).put("error", refusal.getMessage());
        } catch (Exception failure) {
            record("BRIDGE_INTERNAL", String.valueOf(failure.getMessage()));
            out.put("state", "BRIDGE_INTERNAL").put("error", String.valueOf(failure.getMessage()));
        }
        out.put("probedAt", lastProbeAt);
        return out;
    }

    /**
     * The remote one-shot: the command travels as a heredoc (so no quoting and
     * no stray parenthesis can break the wrapper) to a subshell whose stderr
     * goes to a temp file; the status and that file come back behind a marker
     * line. Everything travels on the remote stdout — the one stream rish
     * reliably carries (to whichever local stream, hence the local merge).
     */
    private static String wrapper(String command, String token) {
        return "__e=/data/local/tmp/dsh-e." + token + ".$$;"
            + " sh -s 2>\"$__e\" <<'DSH_" + token + "_EOF'\n"
            + command + "\n"
            + "DSH_" + token + "_EOF\n"
            + "__r=$?; echo; echo \"__DSH_RC__${__r}__" + token + "__END__\";"
            + " cat \"$__e\"; rm -f \"$__e\"";
    }

    private static final class Parsed {
        Integer rc;
        String stdout = "";
        String stderr = "";
    }

    /** Splits the merged loader output back into stdout / stderr / status by the marker. */
    private static Parsed parse(Capture capture, String token) {
        Parsed parsed = new Parsed();
        String text = new String(capture.bytes(), StandardCharsets.UTF_8);
        Matcher matcher = RESULT_MARKER.matcher(text);
        while (matcher.find()) {
            if (!token.equals(matcher.group(2))) continue;
            parsed.rc = Integer.parseInt(matcher.group(1));
            parsed.stdout = trimEdge(text.substring(0, matcher.start()), true);
            parsed.stderr = trimEdge(text.substring(matcher.end()), false);
        }
        return parsed;
    }

    /** Drops the newline the wrapper's bare echo added before the marker / the join after it. */
    private static String trimEdge(String text, boolean trailing) {
        if (trailing) return text.endsWith("\n") ? text.substring(0, text.length() - 1) : text;
        return text.startsWith("\n") ? text.substring(1) : text;
    }

    /**
     * The loader itself failing (server gone, call not authorized) leaves no
     * marker behind and prints a short complaint; a command that legitimately
     * says "shizuku" produced a marker, so "no marker + short output" is the
     * discriminator. Long output without a marker is reported as-is.
     */
    private static void refuseIfLauncherFailed(Capture merged) throws BridgeServer.Refusal {
        String text = new String(merged.bytes(), StandardCharsets.UTF_8);
        if (text.length() > 4096) return;
        String lower = text.toLowerCase(Locale.ROOT);
        if (lower.contains("request timeout")) {
            throw refusal("Shizuku 等待授权超时：第一次使用时它会弹出授权请求，需要用户在 Shizuku 应用里点「允许」后重试。",
                "SHIZUKU_UNAUTHORIZED");
        }
        if (lower.contains("shizuku") || lower.contains("server is not running") || lower.contains("not running")) {
            throw refusal("无法通过 Shizuku 执行：请用户打开 Shizuku 应用，确认首页显示「正在运行」（手机重启后它会停止，需要重新点「启动」），并且已授权 DSH。",
                "SHIZUKU_NOT_RUNNING");
        }
    }

    /**
     * Places Shizuku's loader dex at {@code files/bin/rish_shizuku.dex}, read
     * only, and keeps it in step with the installed Shizuku version.
     */
    private static File ensureDex(Context owner) throws Exception {
        File bin = new File(owner.getFilesDir(), "bin");
        if (!bin.isDirectory() && !bin.mkdirs()) throw refusal("cannot create " + bin, "RISH_DEX_DIR");
        File dex = new File(bin, DEX_NAME);
        File stamp = new File(bin, DEX_NAME + ".stamp");
        ApplicationInfo shizuku;
        long shizukuUpdate;
        try {
            shizuku = owner.getPackageManager().getApplicationInfo(SHIZUKU_PACKAGE, 0);
            shizukuUpdate = owner.getPackageManager().getPackageInfo(SHIZUKU_PACKAGE, 0).lastUpdateTime;
        } catch (PackageManager.NameNotFoundException absent) {
            throw refusal("手机上没有安装 Shizuku。android_shell 需要 Shizuku（https://shizuku.rikka.app）："
                + "安装后打开它，按指引启动一次（无线调试或连接电脑），再重试。", "SHIZUKU_NOT_INSTALLED");
        }
        String version = shizuku.sourceDir + ":" + shizukuUpdate;
        if (dex.isFile() && dex.canRead() && !dex.canWrite() && version.equals(slurp(stamp))) return dex;

        File temp = new File(bin, DEX_NAME + ".tmp");
        try (ZipFile zip = new ZipFile(shizuku.sourceDir)) {
            ZipEntry entry = zip.getEntry(DEX_ENTRY);
            if (entry == null) {
                throw refusal("已安装的 Shizuku 里没有 " + DEX_ENTRY + "（版本不兼容）。", "RISH_DEX_MISSING");
            }
            try (InputStream in = zip.getInputStream(entry); OutputStream out = new FileOutputStream(temp)) {
                byte[] chunk = new byte[65536];
                int read;
                while ((read = in.read(chunk)) > 0) out.write(chunk, 0, read);
            }
        }
        // Android 14+ refuses to load a writable dex through app_process: the
        // file must end up owner-readable and nothing else.
        temp.setWritable(false, false);
        temp.setReadable(true, false);
        temp.setExecutable(false, false);
        if (temp.canWrite()) {
            // Some ROMs ignore File#set* from app code; the kernel still honours chmod.
            new ProcessBuilder("chmod", "400", temp.getAbsolutePath()).start().waitFor();
        }
        if (temp.canWrite() || !temp.canRead()) {
            temp.delete();
            throw refusal("无法把 Shizuku 的加载器设为只读（Android 14 及以上要求如此）。", "RISH_DEX_WRITABLE");
        }
        dex.delete();
        if (!temp.renameTo(dex)) {
            // Same directory, so rename should hold; copy is the belt to the braces.
            byte[] bytes = new byte[(int) temp.length()];
            try (InputStream in = new java.io.FileInputStream(temp)) {
                int off = 0;
                int read;
                while (off < bytes.length && (read = in.read(bytes, off, bytes.length - off)) > 0) off += read;
            }
            try (OutputStream out = new FileOutputStream(dex)) {
                out.write(bytes);
            }
            dex.setWritable(false, false);
            dex.setReadable(true, false);
            dex.setExecutable(false, false);
            temp.delete();
            if (dex.canWrite()) {
                dex.delete();
                throw refusal("无法把 Shizuku 的加载器设为只读（Android 14 及以上要求如此）。", "RISH_DEX_WRITABLE");
            }
        }
        try (OutputStream out = new FileOutputStream(stamp)) {
            out.write(version.getBytes(StandardCharsets.UTF_8));
        }
        Log.i(TAG, "provisioned " + dex + " for Shizuku " + version);
        return dex;
    }

    // ── output capture ───────────────────────────────────────────────────

    /** Bounded byte sink that also counts what it dropped. */
    private static final class Capture {
        private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        private int total;

        synchronized void accept(byte[] chunk, int length) {
            total += length;
            int room = HARD_CAP - buffer.size();
            if (room > 0) buffer.write(chunk, 0, Math.min(length, room));
        }

        synchronized byte[] bytes() { return buffer.toByteArray(); }
        synchronized int size() { return total; }
    }

    private static Thread pump(InputStream in, Capture capture) {
        Thread thread = new Thread(() -> {
            byte[] chunk = new byte[8192];
            int read;
            try (InputStream source = in) {
                while ((read = source.read(chunk)) >= 0) capture.accept(chunk, read);
            } catch (IOException closed) {
                // The process died under us (timeout kill): what was read is what there is.
            }
        }, "dsh-shell-pump");
        thread.setDaemon(true);
        thread.start();
        return thread;
    }

    private static void join(Thread thread) {
        try {
            thread.join(2000);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /** Inline text up to {@link #INLINE_CAP} bytes; the whole merged output otherwise goes to a workspace file. */
    private static String spill(Context owner, Capture capture) throws Exception {
        File dir = new File(owner.getFilesDir(), "workspace/shell");
        if (!dir.isDirectory() && !dir.mkdirs()) throw refusal("cannot create " + dir, "SHELL_SPILL_DIR");
        File spill = new File(dir, new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.US).format(new Date()) + ".log");
        try (OutputStream file = new FileOutputStream(spill)) {
            file.write(capture.bytes());
        }
        return spill.getAbsolutePath();
    }

    private static JSONObject stream(String text, boolean truncated, String spillPath) throws Exception {
        JSONObject out = new JSONObject()
            .put("text", truncated ? text.substring(0, Math.min(INLINE_CAP, text.length())) : text)
            .put("truncated", truncated);
        if (spillPath != null) out.put("spillPath", spillPath);
        return out;
    }

    // ── small helpers ────────────────────────────────────────────────────

    private static BridgeServer.Refusal refusal(String message, String code) {
        return new BridgeServer.Refusal(message, code);
    }

    private static String firstLine(String text) {
        String line = text.split("\\r?\\n", 2)[0].trim();
        return line.length() > 200 ? line.substring(0, 200) + "…" : line;
    }

    private static String slurp(File file) {
        if (!file.isFile()) return "";
        try (InputStream in = new java.io.FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int read;
            while ((read = in.read(chunk)) > 0) out.write(chunk, 0, read);
            return new String(out.toByteArray(), StandardCharsets.UTF_8).trim();
        } catch (IOException unreadable) {
            return "";
        }
    }
}
