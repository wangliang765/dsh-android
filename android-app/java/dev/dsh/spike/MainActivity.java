package dev.dsh.spike;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** M1 shell: collect the API key, start the foreground runtime, show the GUI when ready. */
public class MainActivity extends Activity {
    private static final String TAG = "dsh-spike";
    private static final int REQUEST_NOTIFICATIONS = 7;
    private static final int REQUEST_PICK_FILE = 11;
    private static final int REQUEST_PICK_TREE = 12;
    /** Intent extra: open the "设备与权限" sheet (the foreground notification and the gate prompts use it). */
    static final String EXTRA_DEVICE_SHEET = "dsh_dev";

    /** Pick id the in-flight SAF request is staged under; null when idle. */
    public static volatile String pendingPickId;
    /** JSON args for the in-flight pick (mimeTypes/title), staged by BridgeServer. */
    public static volatile String pendingPickRequest;
    /** Same staging slot for android_workspace_pick (ACTION_OPEN_DOCUMENT_TREE). */
    public static volatile String pendingTreeId;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView webView;
    private TextView status;
    private boolean webShown;
    /** The device & permissions sheet while it is showing; refreshed on resume. */
    private AlertDialog deviceSheet;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Debug-build aid: expose the WebView to `chrome://inspect` so the GUI
        // can be driven and diagnosed from a PC over CDP (adb forward to the
        // devtools socket). Harmless while this build stays debug-signed.
        WebView.setWebContentsDebuggingEnabled(true);

        status = new TextView(this);
        status.setTextIsSelectable(true);
        status.setPadding(32, 32, 32, 32);
        ScrollView scroller = new ScrollView(this);
        scroller.addView(status);
        setContentView(scroller);
        status.setText("starting dsh runtime...\n");

        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
        }

        if (TextUtils.isEmpty(apiKey(this)) && TextUtils.isEmpty(getIntent().getStringExtra("api_key"))) {
            promptApiKey();
            return;
        }
        startRuntime();
        handleSendIntent(getIntent());
        maybeStartPick(getIntent());
        maybeStartTreePick(getIntent());
        if (getIntent().getBooleanExtra(EXTRA_DEVICE_SHEET, false)) showDeviceSheet();
    }

    /**
     * BridgeServer relays android_pick_file here (results only reach the
     * activity that starts them). The relay intent carries the pick id; the
     * request JSON sits in the static pendingPickRequest slot.
     */
    private void maybeStartPick(Intent intent) {
        if (intent == null || !intent.hasExtra("dsh_pick")) return;
        String pickId = intent.getStringExtra("dsh_pick");
        if (!pickId.equals(pendingPickId) || pendingPickRequest == null) return;
        // One-shot: a recreated activity (low-memory rebuild while the picker is
        // in front) must not replay the relay, or cancelling the picker would
        // immediately reopen it forever.
        intent.removeExtra("dsh_pick");
        try {
            JSONObject req = new JSONObject(pendingPickRequest);
            Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            pick.addCategory(Intent.CATEGORY_OPENABLE);
            java.util.ArrayList<String> mimes = new java.util.ArrayList<>();
            org.json.JSONArray arr = req.optJSONArray("mimeTypes");
            if (arr != null) for (int i = 0; i < arr.length(); i++) mimes.add(arr.optString(i));
            if (mimes.size() == 1) pick.setType(mimes.get(0));
            else if (mimes.isEmpty()) pick.setType("*/*");
            else {
                pick.setType("*/*");
                pick.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
            }
            startActivityForResult(pick, REQUEST_PICK_FILE);
        } catch (Exception e) {
            Log.w(TAG, "pick relay failed", e);
            JSONObject fail = new JSONObject();
            try {
                fail.put("ok", false).put("error", String.valueOf(e.getMessage())).put("code", "PICK_LAUNCH_FAILED");
            } catch (Exception ignored) {}
            stagePickResult(pickId, fail);
        }
    }

    /** BridgeServer relays android_workspace_pick here: same staging, tree picker. */
    private void maybeStartTreePick(Intent intent) {
        if (intent == null || !intent.hasExtra("dsh_tree")) return;
        String treeId = intent.getStringExtra("dsh_tree");
        if (!treeId.equals(pendingTreeId)) return;
        // One-shot, same reason as maybeStartPick: without this, returning from
        // a cancelled tree picker can relaunch the picker on activity recreate.
        intent.removeExtra("dsh_tree");
        try {
            startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), REQUEST_PICK_TREE);
        } catch (Exception e) {
            Log.w(TAG, "tree pick relay failed", e);
            JSONObject fail = new JSONObject();
            try {
                fail.put("ok", false).put("error", String.valueOf(e.getMessage())).put("code", "WORKSPACE_LAUNCH_FAILED");
            } catch (Exception ignored) {}
            stagePickResult(treeId, fail);
        }
    }

    /** The user-facing picker from the device sheet (no Bridge caller waiting). */
    private void startTreePicker() {
        try {
            startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), REQUEST_PICK_TREE);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开目录选择器：" + e.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    /** Stages shared text; consumed once the WebView exists. */
    private void handleSendIntent(Intent intent) {
        if (intent == null || !"android.intent.action.SEND".equals(intent.getAction())) return;
        String type = intent.getType();
        if (type == null || !type.startsWith("text/")) return;
        String shared = intent.getStringExtra(Intent.EXTRA_TEXT);
        if (shared == null || shared.isEmpty()) return;
        prefs(this).edit().putString("pending_share", shared).apply();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleSendIntent(intent);
        maybeStartPick(intent);
        maybeStartTreePick(intent);
        injectPendingShare();
        if (intent.getBooleanExtra(EXTRA_DEVICE_SHEET, false)) showDeviceSheet();
    }

    /** Injects the queued share into the composer, if the WebView is live. */
    private void injectPendingShare() {
        if (!webShown || webView == null) return;
        String text = prefs(this).getString("pending_share", "");
        if (text.isEmpty()) return;
        prefs(this).edit().remove("pending_share").apply();
        String js = "(function(){var ta=document.querySelector('textarea');"
            + "if(!ta){return 'no-composer';}"
            + "ta.focus();"
            + "var setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;"
            + "setter.call(ta," + org.json.JSONObject.quote(text) + ");"
            + "ta.dispatchEvent(new Event('input',{bubbles:true}));"
            + "return 'seeded';})()";
        webView.evaluateJavascript(js, null);
    }

    private static MainActivity instance;

    @Override
    protected void onResume() {
        super.onResume();
        instance = this;
        injectPendingShare();
        // Back from a settings screen the sheet linked to: show the new states.
        if (deviceSheet != null && deviceSheet.isShowing()) {
            deviceSheet.dismiss();
            showDeviceSheet();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        instance = null;
    }

    /**
     * SAF outcome for android_pick_file: copies the picked content into
     * workspace/picked/<display name> and stages the result JSON under
     * files/picked/<pickId>.json where BridgeServer.handlePickFile polls it.
     * Cancel stages {picked:false}; every failure degrades to a staged error
     * so the tool call always settles with a structured answer.
     */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_PICK_TREE) {
            onTreePickResult(resultCode, data);
            return;
        }
        if (requestCode != REQUEST_PICK_FILE) return;
        String pickId = pendingPickId;
        pendingPickId = null;
        pendingPickRequest = null;
        if (pickId == null) return;
        JSONObject out = new JSONObject();
        try {
            Uri uri = data != null ? data.getData() : null;
            if (resultCode != RESULT_OK || uri == null) {
                out.put("ok", true).put("picked", false).put("reason", "cancelled");
            } else {
                String name = queryDisplayName(uri);
                File pickedDir = new File(getFilesDir(), "workspace/picked");
                pickedDir.mkdirs();
                File target = uniqueTarget(pickedDir, name != null ? name : "picked-file");
                long bytes = copyStream(getContentResolver().openInputStream(uri), target);
                String mime = getContentResolver().getType(uri);
                out.put("ok", true).put("picked", true)
                    .put("path", "picked/" + target.getName())
                    .put("displayName", target.getName())
                    .put("sizeBytes", bytes)
                    .putOpt("mimeType", mime == null ? null : mime);
            }
        } catch (Throwable t) {
            Log.w(TAG, "pick handling failed", t);
            JSONObject fail = new JSONObject();
            try {
                fail.put("ok", false).put("error", String.valueOf(t.getMessage())).put("code", "PICK_COPY_FAILED");
            } catch (Exception ignored) {}
            out = fail;
        }
        stagePickResult(pickId, out);
    }

    /**
     * SAF directory grant outcome: persist the exact read/write flags the user
     * granted and stage the result JSON for BridgeServer's poller (or, for a
     * sheet-initiated pick, just let onResume refresh the row).
     */
    private void onTreePickResult(int resultCode, Intent data) {
        String treeId = pendingTreeId;
        pendingTreeId = null;
        JSONObject out = new JSONObject();
        try {
            Uri uri = data != null ? data.getData() : null;
            if (resultCode != RESULT_OK || uri == null) {
                out.put("ok", true).put("picked", false).put("reason", "cancelled");
            } else {
                WorkspaceStore.bind(this, uri, data.getFlags());
                out.put("ok", true).put("picked", true)
                    .put("handle", WorkspaceStore.handle(this))
                    .put("displayName", WorkspaceStore.describe(this))
                    .put("writable", WorkspaceStore.writable(this));
                Toast.makeText(this, "已绑定目录：" + WorkspaceStore.describe(this), Toast.LENGTH_SHORT).show();
            }
        } catch (Throwable t) {
            Log.w(TAG, "tree pick handling failed", t);
            JSONObject fail = new JSONObject();
            try {
                fail.put("ok", false).put("error", String.valueOf(t.getMessage())).put("code", "WORKSPACE_BIND_FAILED");
            } catch (Exception ignored) {}
            out = fail;
        }
        if (treeId != null) stagePickResult(treeId, out);
    }

    /**
     * Writes the outcome JSON BridgeServer.handlePickFile polls for. An instance
     * method on purpose: it runs from onActivityResult, i.e. after onPause
     * cleared the static instance, so a static here would find nothing and the
     * tool call would hang until PICK_TIMEOUT.
     */
    private void stagePickResult(String pickId, JSONObject out) {
        try {
            File signal = new File(new File(getFilesDir(), "picked"), pickId + ".json");
            FileOutputStream fout = new FileOutputStream(signal);
            fout.write(out.toString().getBytes(StandardCharsets.UTF_8));
            fout.close();
        } catch (Exception e) {
            Log.e(TAG, "cannot stage pick result", e);
        }
    }

    /**
     * The "设备与权限" sheet, opened from the foreground notification: one row
     * per prerequisite of device control with its live state and the settings
     * screen that changes it. Rebuilt on every open, so the states are current.
     */
    private void showDeviceSheet() {
        LinearLayout rows = new LinearLayout(this);
        rows.setOrientation(LinearLayout.VERTICAL);
        rows.setPadding(dp(20), dp(8), dp(20), 0);

        boolean a11y = DshA11yService.instance != null;
        boolean canWrite = Settings.System.canWrite(this);
        boolean shizuku = ShizukuShell.installed(this);
        boolean armed = DeviceGate.isArmed();
        Uri self = Uri.parse("package:" + getPackageName());

        rows.addView(deviceRow("无障碍服务", a11y ? "已开启" : "未开启 —— 读取界面、点击、输入和截屏都需要它",
            "去设置", v -> open(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))));
        if (!a11y) {
            rows.addView(deviceRow("受限制的设置", "开关若是灰的并提示「受限制的设置」，先在这里允许，再回去打开",
                "应用信息", v -> open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self))));
        }
        rows.addView(deviceRow("修改系统设置", canWrite ? "已允许" : "未允许 —— 调节亮度需要它",
            "去设置", v -> open(new Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, self))));
        Intent notifications = Build.VERSION.SDK_INT >= 26
            ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
            : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self);
        rows.addView(deviceRow("确认通知", "设备操控的确认靠通知横幅：请允许通知，并打开「悬浮通知」",
            "通知设置", v -> open(notifications)));
        rows.addView(deviceRow("通知使用权", DshNotificationListener.connected()
                ? "已允许 —— 等待应用通知与媒体控制可用"
                : "未允许 —— 等待应用通知（android_notification_wait）和媒体控制需要它",
            "去设置", v -> open(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))));
        String workspace = WorkspaceStore.describe(this);
        rows.addView(deviceRow("工作区目录", workspace != null
                ? "已授权：" + workspace + (WorkspaceStore.writable(this) ? "（可读写）" : "（只读）")
                : "未选择 —— 让模型在用户选定目录内列目录/读文件/新建文件（SAF 授权）",
            workspace != null ? "解除" : "选择", v -> {
                if (WorkspaceStore.bound(this)) {
                    WorkspaceStore.release(this);
                    Toast.makeText(this, "已解除目录授权", Toast.LENGTH_SHORT).show();
                    showDeviceSheet();
                } else {
                    startTreePicker();
                }
            }));
        String shizukuProbe = ShizukuShell.lastProbe();
        rows.addView(deviceRow("Shizuku", !shizuku
                ? "未安装 —— 执行 adb 级命令（android_shell）需要它；不影响界面操控"
                : "ok".equals(shizukuProbe)
                    ? "已安装，shell 可用 —— " + brief(ShizukuShell.lastProbeDetail())
                    : "已安装，shell 尚未确认 —— 上次："
                        + ("never".equals(shizukuProbe) ? "未测试" : brief(shizukuProbe + ": " + ShizukuShell.lastProbeDetail())),
            shizuku ? "测试" : null, shizuku ? v -> testShizuku() : null));
        rows.addView(deviceRow("设备操控", armed
                ? "已开启，仅本次运行有效。改动类动作每类首次仍会在通知栏询问"
                : "未开启。模型第一次需要时会在通知栏请求开启",
            armed ? "停止操控" : null, v -> {
                DeviceGate.disarm();
                Toast.makeText(this, "已停止设备操控", Toast.LENGTH_SHORT).show();
                showDeviceSheet();
            }));

        ScrollView scroller = new ScrollView(this);
        scroller.addView(rows);
        if (deviceSheet != null) deviceSheet.dismiss();
        deviceSheet = new AlertDialog.Builder(this)
            .setTitle("设备与权限")
            .setView(scroller)
            .setPositiveButton("关闭", null)
            .show();
    }

    /** First line / 80 chars of a probe detail, for the sheet row. */
    private static String brief(String text) {
        String squeezed = text == null ? "" : text.replaceAll("\\s+", " ").trim();
        return squeezed.length() > 80 ? squeezed.substring(0, 80) + "…" : squeezed;
    }

    /** User-initiated layered check: runs `id` through the Shizuku loader. */
    private void testShizuku() {
        Toast.makeText(this, "正在测试 Shizuku（首次可能需要在 Shizuku 里点「允许」）…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            String message;
            try {
                JSONObject out = ShizukuShell.probe(this);
                String state = out.optString("state", "?");
                message = "ok".equals(state)
                    ? "Shizuku shell 可用：" + brief(out.optString("stdout", ""))
                    : "未通过（" + state + "）：" + brief(out.optString("error", ""));
            } catch (Exception e) {
                message = "测试失败：" + brief(String.valueOf(e.getMessage()));
            }
            String finalMessage = message;
            runOnUiThread(() -> {
                Toast.makeText(this, finalMessage, Toast.LENGTH_LONG).show();
                if (deviceSheet != null && deviceSheet.isShowing()) {
                    deviceSheet.dismiss();
                    showDeviceSheet();
                }
            });
        }, "dsh-shizuku-probe").start();
    }

    /** One sheet row: label + state on the left, an optional action button on the right. */
    private View deviceRow(String label, String state, String action, View.OnClickListener listener) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(10), 0, dp(10));
        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        TextView title = new TextView(this);
        title.setText(label);
        title.setTextSize(16);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        TextView detail = new TextView(this);
        detail.setText(state);
        detail.setTextSize(13);
        texts.addView(title);
        texts.addView(detail);
        row.addView(texts, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        if (action != null) {
            Button button = new Button(this);
            button.setText(action);
            button.setOnClickListener(listener);
            row.addView(button, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        }
        return row;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void open(Intent intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            startActivity(intent);
        } catch (Exception e) {
            Log.w(TAG, "cannot open " + intent.getAction(), e);
            Toast.makeText(this, "无法打开这个设置页面", Toast.LENGTH_SHORT).show();
        }
    }

    static MainActivity getInstance() { return instance; }

    /** OpenableColumns display-name lookup; null when the provider omits it. */
    private String queryDisplayName(Uri uri) {
        try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && !cursor.isNull(idx)) return cursor.getString(idx);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    /** Appends -2/-3/… before the extension when the name already exists. */
    private static File uniqueTarget(File dir, String name) {
        File candidate = new File(dir, name);
        if (!candidate.exists()) return candidate;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 2; i < 1000; i++) {
            candidate = new File(dir, base + "-" + i + ext);
            if (!candidate.exists()) return candidate;
        }
        throw new IllegalStateException("cannot find a free name for " + name);
    }

    private static long copyStream(InputStream input, File target) throws Exception {
        OutputStream fout = new FileOutputStream(target);
        byte[] buffer = new byte[65536];
        long total = 0;
        try {
            int read;
            while ((read = input.read(buffer)) > 0) {
                fout.write(buffer, 0, read);
                total += read;
            }
        } finally {
            try { input.close(); } catch (Exception ignored) {}
            fout.close();
        }
        return total;
    }

    private void promptApiKey() {
        EditText input = new EditText(this);
        input.setHint("DEEPSEEK_API_KEY (sk-...)");
        new AlertDialog.Builder(this)
            .setTitle("DeepSeek API Key")
            .setMessage("Stored in app-private preferences and passed to the local runtime as an environment variable.")
            .setView(input)
            .setCancelable(false)
            .setPositiveButton("Save & start", (dialog, which) -> {
                SharedPreferences prefs = prefs(this);
                prefs.edit().putString("api_key", input.getText().toString().trim()).apply();
                startRuntime();
            })
            .show();
    }

    private void startRuntime() {
        Intent intent = new Intent(this, DshService.class);
        // Test seam: an --es api_key extra overrides stored credentials so
        // headless emulator runs can inject a key without UI interaction.
        String extra = getIntent().getStringExtra("api_key");
        if (extra != null && !extra.isEmpty()) intent.putExtra("api_key", extra);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent);
        else startService(intent);
        handler.postDelayed(this::pollReady, 1000);
    }

    /** Polls the service's ready URL; swaps the status view for the WebView once bound. */
    private void pollReady() {
        String url = DshService.readyUrl;
        if (url == null) {
            String snapshot = DshService.tail;
            if (!webShown && snapshot.length() > 0) {
                String tail = snapshot.length() > 4000
                    ? snapshot.substring(snapshot.length() - 4000)
                    : snapshot;
                status.setText(tail);
            }
            handler.postDelayed(this::pollReady, 1000);
            return;
        }
        if (webShown) return;
        webShown = true;
        Log.i(TAG, "loading GUI at " + url);
        setContentView(webView());
        webView.loadUrl(url);
        injectPendingShare();
    }

    private WebView webView() {
        webView = new WebView(this);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        // An EXPLICIT client is required, even an empty one. 0.2.x answers the
        // token URL with a server 303 to ./ plus an auth cookie; observed on a
        // client-less WebView, that redirect is never followed in-view and the
        // view stays at about:blank (white screen). The empty client answers
        // shouldOverrideUrlLoading with "load it here".
        webView.setWebViewClient(new WebViewClient());
        return webView;
    }

    // NOTE: the res/raw mobile_overrides.css overlay (0.1.5-era settings-dialog
    // narrow-screen adaptation) was retired with the 0.2.x upgrade. Upstream
    // 0.2.x ships its own sub-768px layout for the settings dialog (horizontal
    // section strip), and the old overlay's `nav > div:first-child { display:
    // none }` rule — written to hide the OLD dialog's in-nav title — matched
    // the NEW dialog's section LIST (the nav's first child) and hid every
    // settings section but 通用设置. Do not reintroduce app-side GUI overrides
    // keyed to upstream DOM shape without re-checking them per upgrade; the
    // CDP probe (scripts/cdp-eval.mjs over the WebView devtools socket) is the
    // way to validate them.

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("dsh", Context.MODE_PRIVATE);
    }

    static String apiKey(Context context) {
        return prefs(context).getString("api_key", "");
    }
}
