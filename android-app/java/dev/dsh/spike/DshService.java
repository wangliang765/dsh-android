package dev.dsh.spike;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.nio.file.Files;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * M1 shell service: extracts the dsh runtime payload from assets, then spawns
 * the bundled node ELF to run `dsh web` with the android patch overlay. The
 * ready line from stdout flips {@link #readyUrl}; MainActivity polls it.
 */
public class DshService extends Service {
    private static final String TAG = "dsh-spike";
    /** Shared by the FGS notification and model-posted bridge notifications. */
    static final String CHANNEL_ID = "dsh";
    private static final int NOTIFICATION_ID = 42;
    /**
     * Ready line emitted by `dsh web` once the server binds.
     *
     * The WHOLE URL must be captured, query string included. Upstream rc.2
     * began printing an auth token as `...:3080/?token=<secret>`, and the
     * WebView is rejected with 401 when it loads the URL without it. The
     * previous pattern stopped at the port (`http://127\.0\.0\.1:\d+`), which
     * silently dropped `/?token=...` — the GUI then showed only
     * "dsh web authentication required; reopen the URL printed by dsh web".
     *
     * `\S+` (not `\d+`) mirrors upstream's own test regex
     * (`apps/cli/tests/github-webhook-real.e2e.ts`: /dsh web: (http:\/\/[^\s]+)/u),
     * so a future change to the printed query cannot break this again.
     */
    private static final Pattern READY = Pattern.compile("dsh web: (http://127\\.0\\.0\\.1:\\d+\\S*)");
    private static final Pattern PORT = Pattern.compile("--port (\\d+)");

    /** Ready URL once the server binds; null until then. Written by the reader thread. */
    public static volatile String readyUrl;
    /** Last log lines for the activity status view. */
    public static volatile String tail = "";
    /** Live service for {@link #syncControlAction}; null once destroyed. */
    static volatile DshService instance;
    /**
     * Per-process bearer token for the Bridge's device-control endpoints
     * (/a11y/*, /shell/*): handed to the node runtime through the environment
     * and mirrored to files/bridge_token for adb-driven acceptance runs.
     */
    static volatile String bridgeToken;

    private Process process;
    /** API key passed through the start intent (headless test seam). */
    private volatile String intentApiKey;
    /** M2 native-capability bridge the toolkit plugin calls over loopback. */
    private BridgeServer bridge;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        bridgeToken = newBridgeToken();
        startForegroundTyped();
        bridge = new BridgeServer(this);
        bridge.start();
        new Thread(this::run, "dsh-boot").start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.hasExtra("api_key")) {
            intentApiKey = intent.getStringExtra("api_key");
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        instance = null;
        if (bridge != null) bridge.stop();
        if (process != null) process.destroy();
        super.onDestroy();
    }

    private void startForegroundTyped() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, "DeepSeek Harness", NotificationManager.IMPORTANCE_LOW);
        manager.createNotificationChannel(channel);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("DSH runtime")
            .setContentText("local agent runtime running")
            .setSmallIcon(android.R.drawable.sym_def_app_icon)
            .setOngoing(true)
            // Tapping the always-present notification opens the device &
            // permissions sheet: the one place the gate states are visible.
            .setContentIntent(PendingIntent.getActivity(this, 1,
                new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra(MainActivity.EXTRA_DEVICE_SHEET, true),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        // The kill switch for device control rides on the same notification, so
        // it is reachable from any app. Re-posted whenever the gate changes.
        if (DeviceGate.isArmed()) {
            PendingIntent stop = PendingIntent.getBroadcast(this, 2,
                new Intent(this, GateReceiver.class).setAction(GateReceiver.ACTION_DISARM),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_lock_lock), "停止操控", stop).build());
        }
        Notification notification = builder.build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    /** Re-posts the foreground notification so its "stop control" action tracks the gate. */
    static void syncControlAction() {
        DshService service = instance;
        if (service != null) service.startForegroundTyped();
    }

    private static String newBridgeToken() {
        byte[] raw = new byte[24];
        new java.security.SecureRandom().nextBytes(raw);
        StringBuilder hex = new StringBuilder(raw.length * 2);
        for (byte b : raw) hex.append(String.format("%02x", b));
        return hex.toString();
    }

    /**
     * API key resolution order: start-intent extra (headless test seam), then
     * preferences, then files/api_key.txt.
     */
    private String resolveApiKey() {
        if (intentApiKey != null && !intentApiKey.isEmpty()) return intentApiKey;
        String stored = MainActivity.apiKey(this);
        if (!stored.isEmpty()) return stored;
        try {
            File file = new File(getFilesDir(), "api_key.txt");
            if (file.isFile()) {
                BufferedReader reader = new BufferedReader(new InputStreamReader(
                    new FileInputStream(file), "UTF-8"));
                String line = reader.readLine();
                reader.close();
                if (line != null) return line.trim();
            }
        } catch (Exception ignored) {
            Log.w(TAG, "api_key.txt read failed");
        }
        return "";
    }

    private void run() {
        try {
            File filesDir = canonicalFilesDir();
            File runtimeDir = new File(filesDir, "runtime");
            extractAssets(runtimeDir);
            bridgePhoneStorage(filesDir);
            fixExecPermissions(runtimeDir);

            ArrayList<String> argv = new ArrayList<>();
            argv.add(new File(getApplicationInfo().nativeLibraryDir, "libnode_dsh.so").getAbsolutePath());
            // The post-boot watch-only HMR mount requires loader internals access.
            argv.add("--expose-internals");
            // Launch the deploy's LAUNCHER copy (runtime/lib/bin.js), not the
            // inner node_modules copy: the 0.2.x runtime resolution roots its
            // installation-scope dependency walk at `bin.js -> ../package.json`,
            // and the port plugins are registered in the launcher manifest
            // (payload root). The inner bin.js anchors at the inner manifest,
            // whose dependency graph never visits @dsh-external/* — every port
            // plugin row then fails at import with ERR_MODULE_NOT_FOUND. This
            // is the same entry the PC smoke (`payload/dsh/lib/bin.js`) uses.
            argv.add(new File(runtimeDir, "lib/bin.js").getAbsolutePath());
            argv.add("web");
            argv.add("--host");
            argv.add("127.0.0.1");
            argv.add("--port");
            argv.add("3080");

            ProcessBuilder builder = new ProcessBuilder(argv);
            Map<String, String> env = builder.environment();
            String nativeDir = getApplicationInfo().nativeLibraryDir;
            env.put("LD_LIBRARY_PATH", nativeDir);
            // The model's shell commands run through `bash -c`; stock Android
            // ships no bash binary (/system/bin has only toybox sh). Expose the
            // bundled termux bash (jniLibs libbash.so) on PATH via a symlink:
            // execve resolves through it into nativeLibraryDir, the one
            // W^X-exempt location on targetSdk >= 29, so SELinux allows it.
            File binDir = ensureBashOnPath(filesDir, nativeDir);
            env.put("PATH", binDir.getAbsolutePath() + ":" + nativeDir + ":/system/bin:/system/xbin");
            env.put("HOME", filesDir.getAbsolutePath());
            env.put("DSH_HOME", new File(filesDir, ".dsh").getAbsolutePath());
            env.put("DSH_AGENTS_HOME", new File(filesDir, ".agents").getAbsolutePath());
            env.put("TMPDIR", getCacheDir().getAbsolutePath());
            env.put("SSL_CERT_FILE", new File(filesDir, "etc/tls/cert.pem").getAbsolutePath());
            env.put("DEEPSEEK_API_KEY", resolveApiKey());
            env.put("DSH_PERMISSION_MODE", "danger-full-access");
            // The toolkit plugin (@dsh-external/android-bridge-tools) reads this
            // to reach the native-capability BridgeServer on loopback.
            env.put("DSH_ANDROID_BRIDGE_PORT", "3081");
            // The same plugin sends it back on /a11y/* and /shell/* calls.
            env.put("DSH_ANDROID_BRIDGE_TOKEN", bridgeToken);
            env.put("DSH_TELEMETRY_DISABLED", "1");
            env.put("LANG", "en_US.UTF-8");
            env.put("LC_ALL", "en_US.UTF-8");
            env.put("TERM", "xterm-256color");
            env.put("COLUMNS", "120");
            env.put("LINES", "40");

            File workspace = new File(filesDir, "workspace");
            workspace.mkdirs();
            builder.directory(workspace);
            builder.redirectErrorStream(true);
            // Mirror of the in-process token, readable through run-as on a
            // debuggable build: acceptance drivers forward the Bridge port.
            writeFile(new File(filesDir, "bridge_token"), bridgeToken + "\n");

            appendTail("spawn: " + joinArgv(argv));
            process = builder.start();
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(process.getInputStream()));
            String line;
            while ((line = reader.readLine()) != null) {
                Log.i(TAG, line);
                appendTail(line);
                Matcher matcher = READY.matcher(line);
                if (matcher.find()) {
                    readyUrl = matcher.group(1);
                    Log.i(TAG, "READY " + readyUrl);
                }
            }
            appendTail("node exited: " + process.waitFor());
        } catch (Throwable throwable) {
            Log.e(TAG, "boot failed", throwable);
            appendTail("ERROR " + Log.getStackTraceString(throwable));
        }
    }

    /**
     * Extracts runtime.zip / android.patch.yml / ca-cert.pem from assets when the
     * installed APK is newer than the last extraction (marker file comparison).
     */
    private void extractAssets(File runtimeDir) throws Exception {
        File marker = new File(runtimeDir, ".extracted");
        String fingerprint = Long.toString(
            getPackageManager().getPackageInfo(getPackageName(), 0).lastUpdateTime);
        runtimeDir.mkdirs();
        if (marker.exists() && fingerprint.equals(readFile(marker))) {
            appendTail("assets up to date, skipping extraction");
            return;
        }
        appendTail("extracting runtime payload...");
        // The zip stores files under their payload paths, and 0.2.x deploys ship
        // packages whose realpath-deduped entries only exist under nested paths.
        // Extracting over a stale tree silently keeps old-only files (seen live:
        // an old @deepseek-ai/cosmokit shadowed the new one and boot died with
        // "does not provide an export named 'updateVolatile'"). Same rule as
        // rebuild-payload.ps1: never mix payload halves across versions.
        deleteContents(runtimeDir);
        appendTail("stale runtime cleared");
        unzip(getAssets().open("runtime.zip"), runtimeDir);
        // pnpm's isolated layout ships as real files + a links.txt manifest
        // (see make_runtime_zip.py): junctions become POSIX symlinks so on-device
        // resolution matches the PC payload exactly, including per-consumer
        // dependency versions inside the .pnpm virtual store.
        createRuntimeLinks(runtimeDir);
        // runtime.zip carries the patch overlay and CA bundle at its root next
        // to the node_modules tree; deploy each to its runtime location.
        File profileLayer = new File(new File(getFilesDir(), ".dsh/profiles/web"), "cordis.patch.yml");
        profileLayer.getParentFile().mkdirs();
        if (!new File(runtimeDir, "android.patch.yml").renameTo(profileLayer)) {
            throw new IllegalStateException("runtime.zip missing android.patch.yml entry");
        }
        File etcTls = new File(getFilesDir(), "etc/tls");
        etcTls.mkdirs();
        if (!new File(runtimeDir, "ca-cert.pem").renameTo(new File(etcTls, "cert.pem"))) {
            throw new IllegalStateException("runtime.zip missing ca-cert.pem entry");
        }
        mirrorUserAgentPresets(new File(runtimeDir, "config/user-agent-presets"));
        writeFile(marker, fingerprint);
        appendTail("extraction done");
    }

    /**
     * Mirror shipped user agent presets (payload config/user-agent-presets,
     * staged by androidize_payload.install_user_agent_presets) into
     * $DSH_HOME/.agent-presets so they appear in the session preset picker.
     * DSH only scans first-level directories there; the mirror is additive:
     * presets the user deleted are restored on the next APK update, which is
     * the accepted trade-off for shipping them inside the APK.
     */
    private void mirrorUserAgentPresets(File staged) {
        File[] dirs = staged.listFiles(File::isDirectory);
        if (dirs == null || dirs.length == 0) return;
        File target = new File(new File(getFilesDir(), ".dsh/.agent-presets"), "");
        target.mkdirs();
        for (File dir : dirs) {
            File dst = new File(target, dir.getName());
            dst.mkdirs();
            copyTree(dir, dst);
            Log.i(TAG, "mirrored user agent preset: " + dst);
        }
    }

    private void copyTree(File src, File dst) {
        File[] children = src.listFiles();
        if (children == null) return;
        for (File child : children) {
            File out = new File(dst, child.getName());
            if (child.isDirectory()) {
                out.mkdirs();
                copyTree(child, out);
            } else {
                try (java.io.FileInputStream in = new java.io.FileInputStream(child);
                     java.io.FileOutputStream fout = new java.io.FileOutputStream(out)) {
                    byte[] buffer = new byte[65536];
                    int read;
                    while ((read = in.read(buffer)) > 0) fout.write(buffer, 0, read);
                } catch (Exception e) {
                    Log.w(TAG, "preset copy failed: " + child, e);
                }
            }
        }
    }

    /**
     * ZipInputStream does not preserve POSIX permission bits, so binaries
     * extracted from runtime.zip land as non-executable. Walk the tree and
     * chmod +x the known native executables (ripgrep, etc.). Files under
     * node_modules/@vscode/ripgrep-linux-arm64/bin are the glob/grep backend.
     */
    private void fixExecPermissions(File runtimeDir) {
        File rgBin = new File(runtimeDir,
            "node_modules/@vscode/ripgrep-android-arm64/bin/rg");
        if (rgBin.isFile() && !rgBin.canExecute()) {
            try {
                setExecutable(rgBin);
                Log.i(TAG, "chmod +x " + rgBin);
            } catch (Exception e) {
                Log.w(TAG, "chmod failed for rg", e);
            }
        }
    }

    /** Executes chmod via ProcessBuilder (java.io.File.setExecutable is a no-op on some ROMs). */
    private void setExecutable(File file) throws Exception {
        new ProcessBuilder("chmod", "755", file.getAbsolutePath())
            .inheritIO().start().waitFor();
    }

    /**
     * Bridges shared storage into the directory-picker's browse root. The GUI
     * workspace dialog lists homedir() (= filesDir here) and its crumb trail
     * collapses everything above home, so /storage is unreachable by climbing.
     * A `files/storage` symlink makes shared storage one visible, enterable
     * row; past it the picker shows the full ancestry with jump crumbs.
     * Requires MANAGE_EXTERNAL_STORAGE for entry (Settings grant); the link
     * itself always creates fine.
     */
    private void bridgePhoneStorage(File filesDir) {
        File link = new File(filesDir, "storage");
        File target = new File("/storage/emulated/0");
        try {
            boolean valid = false;
            try {
                valid = link.exists()
                    && target.getCanonicalPath().equals(link.getCanonicalPath());
            } catch (IOException ignored) {
                // Unreadable/stale link: re-create below.
            }
            if (!valid) {
                link.delete();
                Files.createSymbolicLink(link.toPath(), target.toPath());
                Log.i(TAG, "bridged phone storage: " + link + " -> " + target);
            }
        } catch (Exception e) {
            // Non-fatal: private-dir workspaces keep working; log for diagnosis.
            Log.w(TAG, "phone storage bridge failed", e);
        }
    }

    /**
     * Ensures files/bin/bash exists as a symlink to the bundled termux bash
     * (libbash.so inside nativeLibraryDir) and returns the bin dir for PATH.
     * Re-links when the install path changed (each update gets a new
     * /data/app/~~random/ directory). Also links rg (ripgrep) from librg.so.
     */
    private File ensureBashOnPath(File filesDir, String nativeDir) throws Exception {
        File binDir = new File(filesDir, "bin");
        if (!binDir.isDirectory() && !binDir.mkdirs()) {
            throw new IllegalStateException("cannot create app bin dir: " + binDir);
        }
        linkNativeBinary(binDir, "bash", new File(nativeDir, "libbash.so"));
        linkNativeBinary(binDir, "rg", new File(nativeDir, "librg.so"));
        return binDir;
    }

    /** Creates or refreshes a symlink in binDir linking name to target. */
    private void linkNativeBinary(File binDir, String name, File target) throws Exception {
        if (!target.isFile()) {
            appendTail("WARN: native binary missing: " + target);
            return;
        }
        File link = new File(binDir, name);
        boolean valid = false;
        try {
            valid = link.exists() && target.getAbsolutePath().equals(link.getCanonicalPath());
        } catch (IOException ignored) {
            // Stale or unreadable link: fall through and re-create it.
        }
        if (!valid) {
            link.delete();
            Files.createSymbolicLink(link.toPath(), target.toPath());
            appendTail("linked " + name + " -> " + target);
        }
    }

    private void unzip(InputStream input, File targetDir) throws Exception {
        byte[] buffer = new byte[1 << 16];
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                File target = new File(targetDir, entry.getName());
                if (!target.getCanonicalPath().startsWith(targetDir.getCanonicalPath() + File.separator)
                    && !target.getCanonicalPath().equals(targetDir.getCanonicalPath())) {
                    throw new SecurityException("zip entry escapes target dir: " + entry.getName());
                }
                if (entry.isDirectory()) {
                    target.mkdirs();
                    continue;
                }
                target.getParentFile().mkdirs();
                try (OutputStream output = new FileOutputStream(target)) {
                    int read;
                    while ((read = zip.read(buffer)) > 0) {
                        output.write(buffer, 0, read);
                    }
                }
            }
        }
    }

    private static synchronized void appendTail(String line) {
        StringBuilder next = new StringBuilder(tail);
        next.append(line).append('\n');
        if (next.length() > 8192) next.delete(0, next.length() - 4096);
        tail = next.toString();
    }

    private static String joinArgv(ArrayList<String> argv) {
        StringBuilder out = new StringBuilder();
        for (String arg : argv) out.append(arg).append(' ');
        return out.toString();
    }

    private static String readFile(File file) throws Exception {
        try (InputStream input = new FileInputStream(file)) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int read;
            while ((read = input.read(buffer)) > 0) out.write(buffer, 0, read);
            return out.toString("UTF-8").trim();
        }
    }

    private static void writeFile(File file, String content) throws Exception {
        try (FileOutputStream output = new FileOutputStream(file)) {
            output.write(content.getBytes("UTF-8"));
        }
    }

    /**
     * The files dir in its canonical (realpath) form. On multi-user Android,
     * {@link android.content.Context#getFilesDir} returns
     * `/data/user/0/<pkg>/files` while Node's realpath resolves the same
     * location to `/data/data/<pkg>/files` — and app-boot's interception router
     * matches the profile directory against the resolution's package paths by
     * STRING PREFIX. Mixed path forms (loader URLs in /data/user/0 form,
     * resolution entries realpath'd to /data/data) never prefix-match, every
     * port-plugin import falls through to Node's default resolution and dies
     * with ERR_MODULE_NOT_FOUND. One canonical form everywhere avoids that.
     */
    private File canonicalFilesDir() throws Exception {
        return getFilesDir().getCanonicalFile();
    }

    /** Deletes every child of dir (dir itself stays); files first, then dirs. */
    private static void deleteContents(File dir) throws Exception {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.isDirectory()) deleteContents(child);
            if (!child.delete() && child.exists()) {
                throw new IllegalStateException("cannot delete stale runtime file: " + child);
            }
        }
    }

    /**
     * Recreates the payload's symlinks from the links.txt manifest the zip
     * carries. Every line is `LINK\t<link-path>\t<target-entry-path>` with
     * payload-relative forward-slash paths; targets are resolved inside the
     * runtime dir (never outside it). Node resolves symlinks with the same
     * realpath semantics the PC payload relies on.
     */
    private static void createRuntimeLinks(File runtimeDir) throws Exception {
        File manifest = new File(runtimeDir, "links.txt");
        if (!manifest.isFile()) {
            throw new IllegalStateException("runtime.zip missing links.txt (layout drift)");
        }
        java.nio.file.Path root = runtimeDir.toPath().toRealPath();
        int created = 0;
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(new FileInputStream(manifest), "UTF-8"))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty()) continue;
                String[] parts = line.split("\t");
                if (parts.length != 3 || !parts[0].equals("LINK")) {
                    throw new IllegalStateException("malformed links.txt line: " + line);
                }
                java.nio.file.Path link = root.resolve(parts[1]).normalize();
                java.nio.file.Path target = root.resolve(parts[2]).normalize();
                if (!link.startsWith(root) || !target.startsWith(root)) {
                    throw new SecurityException("links.txt entry escapes runtime dir: " + line);
                }
                java.nio.file.Files.createDirectories(link.getParent());
                try {
                    java.nio.file.Files.delete(link);
                } catch (java.nio.file.NoSuchFileException ignored) {
                    // Fresh extraction: the link path does not exist yet.
                }
                java.nio.file.Files.createSymbolicLink(link, target);
                created++;
            }
        }
        if (!manifest.delete()) {
            throw new IllegalStateException("cannot delete links.txt manifest");
        }
        Log.i(TAG, "runtime links recreated: " + created);
    }
}
