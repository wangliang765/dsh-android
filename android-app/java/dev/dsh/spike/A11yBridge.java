package dev.dsh.spike;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.accessibilityservice.GestureDescription;
import android.os.Build;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.File;
import java.io.FileOutputStream;
import java.net.Socket;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * M5 accessibility bridge: the {@code /a11y/*} endpoints of {@link BridgeServer},
 * backed by {@link DshA11yService}.
 *
 * Model of a screen: {@link #tree} walks the active window, keeps the visible
 * "interesting" nodes and numbers them. An action names one of them by that
 * index, which only means the same node for as long as nobody has taken a newer
 * snapshot — each action re-resolves the node (refresh, else re-walk the child
 * path) and refuses with A11Y_NODE_STALE / A11Y_STALE_SNAPSHOT when the screen
 * moved, so the model re-reads instead of clicking a stranger.
 *
 * Every endpoint passes {@link DeviceGate} first: reads need control armed,
 * mutations need the user's per-tool approval. Between approval and execution a
 * re-check compares foreground package and snapshot freshness (A11Y_TARGET_MOVED
 * on mismatch), so an approval click on a moved screen never fires. A loop guard
 * refuses the same logical target after repeated attempts (A11Y_LOOP_GUARD).
 * Fallbacks are deliberate: a non-clickable node is clicked through its nearest
 * clickable parent, and only then by a tap at its center — and a
 * {@code performed:false} means exactly that nothing fired, which the plugin
 * surfaces verbatim instead of "Clicked".
 */
final class A11yBridge {
    private static final String TAG = "dsh-a11y-bridge";
    /** Upper bound on nodes visited per snapshot, so a huge list cannot stall a worker. */
    private static final int VISIT_CAP = 6000;
    /**
     * Wall-clock budget for one snapshot. A node interaction against a slow or
     * wedged app (WebView-heavy screens hang this way) can block for seconds,
     * so the visit cap alone does not bound the walk: return the partial tree
     * flagged truncated instead of pinning a Bridge worker.
     */
    private static final long SNAPSHOT_BUDGET_MS = 8_000;
    /** Time an action waits for the UI to settle before the after-envelope is read. */
    private static final int SETTLE_MS = 400;
    /**
     * Loop guard: clicking the same logical target over and over is a symptom
     * that the click is not taking effect (or the wrong element was picked).
     * Attempts inside this window are counted per target signature; over the
     * budget the action is refused instead of fired again.
     */
    private static final long LOOP_WINDOW_MS = 10_000;
    private static final int LOOP_MAX_ATTEMPTS = 3;

    private static final Map<String, Integer> GLOBAL_ACTIONS = new HashMap<>();
    private static final Map<String, String> GLOBAL_LABELS = new HashMap<>();
    private static final Map<String, Integer> SCROLL_ACTIONS = new HashMap<>();
    private static final Map<String, String> SCROLL_LABELS = new HashMap<>();
    /** API 33+ editor actions: what the IME's enter key would do in that field. */
    private static final Map<String, Integer> EDITOR_ACTIONS = new HashMap<>();
    static {
        EDITOR_ACTIONS.put("search", android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH);
        EDITOR_ACTIONS.put("go", android.view.inputmethod.EditorInfo.IME_ACTION_GO);
        EDITOR_ACTIONS.put("done", android.view.inputmethod.EditorInfo.IME_ACTION_DONE);
        EDITOR_ACTIONS.put("next", android.view.inputmethod.EditorInfo.IME_ACTION_NEXT);
        EDITOR_ACTIONS.put("previous", android.view.inputmethod.EditorInfo.IME_ACTION_PREVIOUS);
        EDITOR_ACTIONS.put("send", android.view.inputmethod.EditorInfo.IME_ACTION_SEND);
        GLOBAL_ACTIONS.put("back", AccessibilityService.GLOBAL_ACTION_BACK);
        GLOBAL_ACTIONS.put("home", AccessibilityService.GLOBAL_ACTION_HOME);
        GLOBAL_ACTIONS.put("recents", AccessibilityService.GLOBAL_ACTION_RECENTS);
        GLOBAL_ACTIONS.put("notifications", AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS);
        GLOBAL_ACTIONS.put("quick_settings", AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS);
        GLOBAL_ACTIONS.put("lock_screen", AccessibilityService.GLOBAL_ACTION_LOCK_SCREEN);
        GLOBAL_LABELS.put("back", "返回");
        GLOBAL_LABELS.put("home", "回到桌面");
        GLOBAL_LABELS.put("recents", "打开最近任务");
        GLOBAL_LABELS.put("notifications", "下拉通知栏");
        GLOBAL_LABELS.put("quick_settings", "下拉快捷设置");
        GLOBAL_LABELS.put("lock_screen", "锁屏");
        SCROLL_ACTIONS.put("up", AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.getId());
        SCROLL_ACTIONS.put("down", AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.getId());
        SCROLL_ACTIONS.put("left", AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.getId());
        SCROLL_ACTIONS.put("right", AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.getId());
        SCROLL_LABELS.put("up", "向上");
        SCROLL_LABELS.put("down", "向下");
        SCROLL_LABELS.put("left", "向左");
        SCROLL_LABELS.put("right", "向右");
    }

    private A11yBridge() {}

    // ── endpoints ────────────────────────────────────────────────────────

    /** Always-allowed diagnostic: what is ready, and what the user should do next. */
    static void status(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            boolean a11y = a11yConnected();
            boolean canWrite = Settings.System.canWrite(owner);
            boolean shizuku = ShizukuShell.installed(owner);
            String shizukuProbe = ShizukuShell.lastProbe();
            boolean armed = DeviceGate.isArmed();
            JSONArray hints = new JSONArray();
            if (!a11y) hints.put(serviceOffHint());
            if (!canWrite) hints.put("亮度调节需要「修改系统设置」：系统设置 → 应用 → DSH → 修改系统设置 → 允许。");
            if (!shizuku) {
                hints.put("android_shell 需要 Shizuku（https://shizuku.rikka.app）：安装后在 Shizuku 里启动一次，它才能以 adb 权限执行命令；不装不影响界面操控。");
            } else if ("never".equals(shizukuProbe)) {
                hints.put("已安装 Shizuku，但还没试过执行：在 DSH 的「设备与权限」面板点 Shizuku 一行右侧的「测试」可确认是否可用。");
            } else if ("SHIZUKU_UNAUTHORIZED".equals(shizukuProbe)) {
                hints.put("上次尝试时 Shizuku 没授权：打开 Shizuku 应用点「允许」，HyperOS 上如果它长时间未用，先打开一次解除后台冻结再试。");
            } else if (!"ok".equals(shizukuProbe)) {
                hints.put("上次 shell 尝试未通过（" + shizukuProbe + "）：让用户打开 Shizuku 确认首页显示「正在运行」，并在 DSH 面板点「测试」复查。");
            }
            if (!DshNotificationListener.connected()) hints.put("通知等待与媒体控制需要「通知使用权」：系统设置 → 通知 → 通知使用权（部分系统叫「设备与应用通知访问」）里允许「DSH 通知读取」。");
            if (!armed) hints.put("设备操控尚未开启：模型第一次调用时通知栏会出现「DSH 请求开启设备操控」，点「开启」即可；没看到横幅就下拉通知栏。");
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("a11yEnabled", a11y)
                .put("canScreenshot", Build.VERSION.SDK_INT >= 30)
                .put("canWriteSettings", canWrite)
                .put("shizukuInstalled", shizuku)
                .put("shizukuProbe", shizukuProbe)
                .put("shizukuProbeDetail", ShizukuShell.lastProbeDetail())
                .put("shizukuProbeAt", ShizukuShell.lastProbeAt())
                .put("notificationListener", DshNotificationListener.connected())
                .put("controlArmed", armed)
                .put("gatePending", DeviceGate.pendingCount())
                .put("hints", hints));
        });
    }

    /** Numbered snapshot of the active window (see {@link #capture}). */
    static void tree(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            service();
            requireArmed(owner, "读取当前屏幕的界面元素");
            DshA11yService live = service();
            Snapshot snapshot = capture(live, req);
            // WebView content populates lazily: the first query after the page
            // (or the service) came up can answer with a bare shell.
            if (!snapshot.truncated && snapshot.elements.size() <= 4 && hasWebView(snapshot)) {
                settle(500);
                Snapshot again = capture(live, req);
                if (again.elements.size() > snapshot.elements.size()) snapshot = again;
            }
            JSONArray elements = new JSONArray();
            for (Element element : snapshot.elements) elements.put(element.toJson());
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("snapshotId", snapshot.id)
                .put("foreground", new JSONObject()
                    .put("package", snapshot.packageName)
                    .put("activity", snapshot.activity))
                .put("screen", screen(owner))
                .put("count", snapshot.elements.size())
                .put("truncated", snapshot.truncated)
                .put("elements", elements));
        });
    }

    static void click(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            Target target = target(service, req, true, false);
            boolean longClick = req.optBoolean("long", false);
            String verb = longClick ? "长按" : "点击";
            Integer approvedSnapshotId = req.has("snapshotId") ? req.optInt("snapshotId") : null;
            refuseUnless(DeviceGate.confirm(owner, "ui_click", "DSH 请求" + verb,
                verb + " " + target.element.describe() + "\n所在应用：" + target.packageName()));
            // Approval took a user-visible while: the screen may have moved on.
            recheckAfterApproval(service(), target, approvedSnapshotId);
            String guardKind = longClick ? "long_click" : "click";
            loopGuardCheck(guardKind, target);
            DshA11yService live = service();
            long before = live.lastWindowEvent();
            int action = longClick ? AccessibilityNodeInfo.ACTION_LONG_CLICK : AccessibilityNodeInfo.ACTION_CLICK;
            boolean done = false;
            String method = "ancestor";
            if (longClick ? target.node.isLongClickable() : target.node.isClickable()) {
                done = target.node.performAction(action);
                method = "action";
            } else {
                AccessibilityNodeInfo parent = target.node.getParent();
                for (int hops = 0; !done && parent != null && hops < 4; hops++) {
                    if (longClick ? parent.isLongClickable() : parent.isClickable()) {
                        done = parent.performAction(action);
                    }
                    parent = parent.getParent();
                }
            }
            if (!done) {
                // Last resort: a tap on the node itself. No visible box, no tap.
                Rect box = bounds(target.node);
                done = !box.isEmpty() && stroke(live, tapPath(box), longClick ? 600 : 60);
                method = "gesture";
            }
            settle();
            loopGuardRecord(guardKind, target, done);
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("performed", done)
                .put("method", method)
                .put("target", target.element.describe())
                .put("after", after(live, before)));
        });
    }

    static void setText(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            String text = req.optString("text", "");
            if (!req.has("text")) throw badArgs("text is required");
            Target target = target(service, req, false, true);
            if (!target.node.isEditable()) {
                throw new BridgeServer.Refusal(target.element.describe() + " 不是可输入的文本框；先 android_ui_click 聚焦它，或用 android_ui_tree 找到输入框的 index。",
                    "A11Y_NOT_EDITABLE");
            }
            refuseUnless(DeviceGate.confirm(owner, "ui_set_text", "DSH 请求输入文字",
                "在 " + target.element.describe() + " 中输入：" + preview(text) + "\n所在应用：" + target.packageName()));
            Integer approvedSnapshotId = req.has("snapshotId") ? req.optInt("snapshotId") : null;
            recheckAfterApproval(service(), target, approvedSnapshotId);
            loopGuardCheck("set_text", target);
            DshA11yService live = service();
            long before = live.lastWindowEvent();
            android.os.Bundle arguments = new android.os.Bundle();
            arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
            boolean done = target.node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
            if (!done) {
                target.node.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                done = target.node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
            }
            if (!done) {
                loopGuardRecord("set_text", target, false);
                throw new BridgeServer.Refusal("应用拒绝了直接写入文本框。改用：android_ui_click 聚焦该文本框后重试，或用 android_shell input text。",
                    "A11Y_SET_TEXT_FAILED");
            }
            settle();
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("performed", true)
                .put("target", target.element.describe())
                .put("after", after(live, before)));
        });
    }

    static void scroll(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            String direction = req.optString("direction", "");
            Integer action = SCROLL_ACTIONS.get(direction);
            if (action == null) throw badArgs("direction must be up, down, left or right");
            String label = SCROLL_LABELS.get(direction);
            AccessibilityNodeInfo scroller;
            String targetLabel;
            if (req.has("index")) {
                Element element = element(service, req);
                scroller = nearestScrollable(element.node);
                targetLabel = element.describe();
            } else {
                // No index: the list around the focused input, else the biggest scrollable on screen.
                AccessibilityNodeInfo root = activeRoot(service);
                scroller = nearestScrollable(root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT));
                if (scroller == null) scroller = largestScrollable(root);
                targetLabel = scroller == null ? "当前屏幕" : describe(scroller, 0, null).describe();
            }
            refuseUnless(DeviceGate.confirm(owner, "ui_scroll", "DSH 请求滚动屏幕",
                label + "滚动 " + targetLabel + "\n所在应用：" + (scroller == null ? service.foregroundPackage() : packageOf(scroller))));
            Integer approvedSnapshotId = req.has("index") && req.has("snapshotId") ? req.optInt("snapshotId") : null;
            Target guardTarget = new Target(
                scroller == null ? activeRoot(service) : scroller,
                scroller == null ? describe(activeRoot(service), 0, null) : describe(scroller, 0, null),
                scroller == null ? service.foregroundPackage() : packageOf(scroller));
            if (scroller != null) {
                recheckAfterApproval(service(), new Target(scroller, describe(scroller, 0, null), packageOf(scroller)), approvedSnapshotId);
            }
            loopGuardCheck("scroll_" + direction, guardTarget);
            DshA11yService live = service();
            long before = live.lastWindowEvent();
            boolean done = scroller != null && scroller.performAction(action);
            // A plain ScrollView speaks scroll-forward/backward rather than the directional actions.
            if (!done && scroller != null && ("down".equals(direction) || "up".equals(direction))) {
                done = scroller.performAction("down".equals(direction)
                    ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                    : AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD);
            }
            String method = "action";
            if (!done) {
                Rect area = scroller != null ? bounds(scroller) : new Rect();
                if (area.isEmpty()) area = screenRect(owner);
                done = stroke(live, swipePath(area, direction), 400);
                method = "gesture";
            }
            settle();
            loopGuardRecord("scroll_" + direction, guardTarget, done);
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("performed", done)
                .put("method", method)
                .put("after", after(live, before)));
        });
    }

    static void gesture(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            JSONArray points = req.optJSONArray("points");
            if (points == null || points.length() < 2 || points.length() > 10) {
                throw badArgs("points must hold 2-10 {x,y} screen coordinates");
            }
            long durationMs = clamp(req.optInt("durationMs", 300), 50, 10_000);
            Path path = new Path();
            float[] x = new float[points.length()];
            float[] y = new float[points.length()];
            for (int i = 0; i < points.length(); i++) {
                JSONObject point = points.optJSONObject(i);
                double px = point == null ? Double.NaN : point.optDouble("x", Double.NaN);
                double py = point == null ? Double.NaN : point.optDouble("y", Double.NaN);
                if (Double.isNaN(px) || Double.isNaN(py)) throw badArgs("points[" + i + "] needs numeric x and y");
                x[i] = (float) px;
                y[i] = (float) py;
                if (i == 0) path.moveTo(x[i], y[i]); else path.lineTo(x[i], y[i]);
            }
            int last = points.length() - 1;
            refuseUnless(DeviceGate.confirm(owner, "ui_gesture", "DSH 请求滑动手势",
                String.format(Locale.US, "从 (%.0f, %.0f) 划到 (%.0f, %.0f)，共 %d 个点，用时 %d 毫秒",
                    x[0], y[0], x[last], y[last], points.length(), durationMs)
                    + "\n所在应用：" + service.foregroundPackage()));
            loopGuardCheck("gesture_" + (long) x[0] + "," + (long) y[0] + ">" + (long) x[last] + "," + (long) y[last],
                new Target(null, describe(activeRoot(service), 0, null), service.foregroundPackage()));
            DshA11yService live = service();
            long before = live.lastWindowEvent();
            boolean done = stroke(live, path, durationMs);
            settle();
            loopGuardRecord("gesture_" + (long) x[0] + "," + (long) y[0] + ">" + (long) x[last] + "," + (long) y[last],
                new Target(null, describe(activeRoot(service), 0, null), service.foregroundPackage()), done);
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("performed", done)
                .put("durationMs", durationMs)
                .put("after", after(live, before)));
        });
    }

    static void key(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            String action = req.optString("action", "");
            Integer global = GLOBAL_ACTIONS.get(action);
            if (global == null) throw badArgs("action must be one of back, home, recents, notifications, quick_settings, lock_screen");
            refuseUnless(DeviceGate.confirm(owner, "ui_key", "DSH 请求按键",
                GLOBAL_LABELS.get(action) + "（" + action + "）"));
            loopGuardCheck("key_" + action, new Target(null, describe(activeRoot(service), 0, null), service.foregroundPackage()));
            DshA11yService live = service();
            long before = live.lastWindowEvent();
            boolean done = live.performGlobalAction(global);
            settle();
            loopGuardRecord("key_" + action, new Target(null, describe(activeRoot(service), 0, null), service.foregroundPackage()), done);
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("performed", done)
                .put("action", action)
                .put("after", after(live, before)));
        });
    }

    /**
     * API 33+ editor endpoint: commit text or trigger the editor's declared
     * action (search/next/done…) through the accessibility InputMethod — the
     * same channel the soft keyboard uses, so it also reaches editors that
     * refuse ACTION_SET_TEXT (WebView inputs often do).
     */
    static void editorAction(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            if (Build.VERSION.SDK_INT < 33) {
                throw new BridgeServer.Refusal("编辑器动作需要 Android 13（API 33）及以上；请改用 android_ui_set_text。",
                    "A11Y_NO_EDITOR_API");
            }
            String kind = req.optString("kind", "").trim();
            String text = "";
            String actionName = "";
            Integer actionId = null;
            if ("text".equals(kind)) {
                if (!req.has("text")) throw badArgs("text is required when kind=text");
                text = req.optString("text", "");
            } else if ("action".equals(kind)) {
                actionName = req.optString("action", "").trim().toLowerCase(Locale.ROOT);
                actionId = EDITOR_ACTIONS.get(actionName);
                if (actionId == null) throw badArgs("action must be one of search, go, done, next, previous, send");
            } else {
                throw badArgs("kind must be text or action");
            }
            String detail = "text".equals(kind)
                ? "向当前输入框提交文字：" + preview(text)
                : "触发当前输入框的动作：" + actionName;
            refuseUnless(DeviceGate.confirm(owner, "ui_editor", "DSH 请求操作输入框", detail));
            DshA11yService live = service();
            android.accessibilityservice.InputMethod method = live.editor();
            android.accessibilityservice.InputMethod.AccessibilityInputConnection connection =
                method == null ? null : method.getCurrentInputConnection();
            if (connection == null) {
                throw new BridgeServer.Refusal("当前没有输入连接：焦点不在可编辑控件上，或系统没有把编辑器交给无障碍服务。"
                    + "先 android_ui_click 聚焦输入框再试。", "A11Y_NO_EDITOR");
            }
            long before = live.lastWindowEvent();
            if ("text".equals(kind)) {
                connection.commitText(text, 1, null);
            } else {
                connection.performEditorAction(actionId);
            }
            settle();
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("performed", true)
                .put("kind", kind)
                .putOpt("action", "action".equals(kind) ? actionName : null)
                .put("after", after(live, before)));
        });
    }

    // ── conditional wait (M6) ────────────────────────────────────────────

    /**
     * Blocks until the screen reaches a state: a package comes to front, an
     * element matching a selector appears/disappears, or an element's text
     * equals the expected value. Checks the current state first, then re-walks
     * on relevant events (window/content) with a bounded poll floor, so a
     * fixed sleep is replaced by "the results actually arrived".
     *
     * met:false is the only honest answer on timeout — and for "disappear" a
     * truncated walk never counts as proof of absence. The wait bypasses the
     * shared snapshot on purpose: a status check must not invalidate the
     * model's snapshotId for index-based actions.
     */
    static void waitFor(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            service();
            String type = req.optString("type", "").trim();
            String pkg = trimOrNull(req, "package");
            String contains = trimOrNull(req, "contains");
            String textEquals = trimOrNull(req, "textEquals");
            String viewId = trimOrNull(req, "viewId");
            int timeoutMs = clamp(req.optInt("timeoutMs", 15_000), 500, 60_000);
            switch (type) {
                case "foreground":
                    if (pkg == null) throw badArgs("package is required for type=foreground");
                    break;
                case "appear":
                case "disappear":
                    if (contains == null && viewId == null) throw badArgs("contains or viewId is required for type=" + type);
                    break;
                case "text_equals":
                    if (textEquals == null) throw badArgs("textEquals is required for type=text_equals");
                    break;
                default:
                    throw badArgs("type must be foreground, appear, disappear or text_equals");
            }
            requireArmed(owner, "等待界面进入指定状态");
            long started = System.currentTimeMillis();
            long deadline = started + timeoutMs;
            int polls = 0;
            long lastWalkAt = 0;
            long lastSignals = -1;
            boolean lastTruncated = false;
            String lastPkg = "";
            while (true) {
                // The user's stop control must break a long wait immediately.
                if (!DeviceGate.isArmed()) {
                    throw new BridgeServer.Refusal("用户已停止设备操控：等待已取消。", "GATE_DISARMED");
                }
                if (socket.isClosed()) return;
                DshA11yService current = serviceQuiet();
                if (current == null) {
                    // UiAutomation clients (uiautomator dump in acceptance runs)
                    // briefly unbind the service: ride that out instead of
                    // failing a wait that would otherwise have succeeded.
                    if (System.currentTimeMillis() >= deadline) {
                        throw new BridgeServer.Refusal(serviceOffHint(), "A11Y_SERVICE_OFF");
                    }
                    sleepQuiet(200);
                    continue;
                }
                lastPkg = activePackage(current);
                boolean met;
                String label = "";
                if ("foreground".equals(type)) {
                    met = lastPkg.equals(pkg);
                } else {
                    long signals = current.lastWindowEvent() + current.lastContentEvent();
                    long now = System.currentTimeMillis();
                    if (signals == lastSignals && now - lastWalkAt < 500) {
                        // Nothing happened and the poll floor has not elapsed:
                        // idle without touching the tree.
                        if (now >= deadline) break;
                        sleepQuiet(Math.min(120L, deadline - now));
                        continue;
                    }
                    lastSignals = signals;
                    lastWalkAt = now;
                    Match match = findElement(current, contains, textEquals, viewId);
                    lastTruncated = match.truncated;
                    if ("appear".equals(type) || "text_equals".equals(type)) {
                        met = match.found;
                    } else {
                        // Absence only counts when the walk actually covered the window.
                        met = !match.found && !match.truncated;
                    }
                    label = match.label;
                }
                polls++;
                if (met) {
                    BridgeServer.respond(socket, 200, BridgeServer.okObj()
                        .put("met", true)
                        .put("type", type)
                        .put("waitedMs", System.currentTimeMillis() - started)
                        .put("polls", polls)
                        .put("foregroundPackage", lastPkg)
                        .put("element", label)
                        .put("truncated", lastTruncated));
                    return;
                }
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) break;
                sleepQuiet(Math.min(120L, left));
            }
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("met", false)
                .put("type", type)
                .put("waitedMs", System.currentTimeMillis() - started)
                .put("polls", polls)
                .put("foregroundPackage", lastPkg)
                .put("element", "")
                .put("truncated", lastTruncated));
        });
    }

    private static void sleepQuiet(long ms) {
        try {
            Thread.sleep(Math.max(1L, ms));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private static final class Match {
        boolean found;
        boolean truncated;
        String label = "";
    }

    /**
     * One exact selector walk that does NOT publish a snapshot. textEquals is
     * case-insensitive equality; contains is a case-insensitive substring over
     * text/desc/view id; viewId accepts the short form (button1) or full id.
     */
    private static Match findElement(DshA11yService service, String contains, String textEquals, String viewId) throws Exception {
        Match out = new Match();
        AccessibilityNodeInfo root = activeRoot(service);
        String fullViewId = viewId == null ? null
            : (viewId.contains(":") ? viewId : packageOf(root) + ":id/" + viewId);
        String needle = contains == null ? null : contains.toLowerCase(Locale.ROOT);
        ArrayDeque<AccessibilityNodeInfo> queue = new ArrayDeque<>();
        queue.add(root);
        int visited = 0;
        long deadline = System.currentTimeMillis() + SNAPSHOT_BUDGET_MS;
        while (!queue.isEmpty()) {
            if (System.currentTimeMillis() > deadline || ++visited > VISIT_CAP) {
                out.truncated = true;
                break;
            }
            AccessibilityNodeInfo node = queue.poll();
            try {
                if (!node.isVisibleToUser()) continue;
                boolean hit;
                if (fullViewId != null) {
                    hit = fullViewId.equals(string(node.getViewIdResourceName()));
                } else if (textEquals != null) {
                    hit = textEquals.equalsIgnoreCase(squeeze(node.getText()));
                } else {
                    hit = squeeze(node.getText()).toLowerCase(Locale.ROOT).contains(needle)
                        || squeeze(node.getContentDescription()).toLowerCase(Locale.ROOT).contains(needle)
                        || string(node.getViewIdResourceName()).toLowerCase(Locale.ROOT).contains(needle);
                }
                if (hit) {
                    out.found = true;
                    out.label = describe(node, 0, null).describe();
                    return out;
                }
                for (int i = 0, count = node.getChildCount(); i < count; i++) {
                    AccessibilityNodeInfo child = node.getChild(i);
                    if (child != null) queue.add(child);
                }
            } catch (RuntimeException stale) {
                // A node that vanished mid-walk (list refresh): skip it.
            }
        }
        return out;
    }

    /** PNG into the workspace; the model views it through read_image / analyze_image. */
    static void screenshot(DshService owner, Socket socket, JSONObject req) throws Exception {
        guarded(socket, () -> {
            DshA11yService service = service();
            requireArmed(owner, "截取当前屏幕");
            DshA11yService live = service();
            if (Build.VERSION.SDK_INT < 30) {
                throw new BridgeServer.Refusal("无障碍截屏需要 Android 11 及以上；Android 10 请改用 android_shell screencap。",
                    "A11Y_NO_SCREENSHOT_API");
            }
            double scale = req.has("scale") ? req.optDouble("scale", 1.0) : 1.0;
            if (!(scale >= 0.1 && scale <= 1.0)) throw badArgs("scale must be within 0.1-1.0");
            String name = "shot-" + new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.US).format(new Date()) + ".png";
            File dir = new File(owner.getFilesDir(), "workspace/screenshots");
            if (!dir.isDirectory() && !dir.mkdirs()) {
                throw new BridgeServer.Refusal("cannot create " + dir, "A11Y_SCREENSHOT_DIR");
            }
            File target = new File(dir, name);
            Bitmap full = Screens.grab(live);
            int width;
            int height;
            try {
                Bitmap out = full;
                if (scale < 1.0) {
                    out = Bitmap.createScaledBitmap(full,
                        Math.max(1, Math.round(full.getWidth() * (float) scale)),
                        Math.max(1, Math.round(full.getHeight() * (float) scale)), true);
                }
                try (FileOutputStream stream = new FileOutputStream(target)) {
                    if (!out.compress(Bitmap.CompressFormat.PNG, 100, stream)) {
                        throw new BridgeServer.Refusal("PNG encoding failed", "A11Y_SCREENSHOT_FAILED");
                    }
                }
                width = out.getWidth();
                height = out.getHeight();
                if (out != full) out.recycle();
            } finally {
                full.recycle();
            }
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("path", target.getAbsolutePath())
                .put("relativePath", "screenshots/" + name)
                .put("width", width)
                .put("height", height)
                .put("bytes", target.length())
                .put("foregroundPackage", activePackage(live)));
        });
    }

    // ── plumbing ─────────────────────────────────────────────────────────

    /** One endpoint body: a {@link BridgeServer.Refusal} becomes the Bridge's structured error. */
    private interface Body {
        void run() throws Exception;
    }

    private static void guarded(Socket socket, Body body) throws Exception {
        try {
            body.run();
        } catch (BridgeServer.Refusal refusal) {
            BridgeServer.safeRespond(socket, 200, BridgeServer.errStatic(refusal.getMessage(), refusal.code));
        }
    }

    /**
     * The connected service. It is unbound and rebound whenever a UiAutomation
     * client (uiautomator, test runners) comes and goes, so a brief wait turns
     * that flutter into a success instead of a false "service off".
     */
    private static DshA11yService service() throws BridgeServer.Refusal {
        DshA11yService service = serviceQuiet();
        if (service == null) throw new BridgeServer.Refusal(serviceOffHint(), "A11Y_SERVICE_OFF");
        return service;
    }

    /** Same tolerance as {@link #service}: the binding flaps for a moment right after the setting is applied. */
    private static boolean a11yConnected() {
        return serviceQuiet() != null;
    }

    private static DshA11yService serviceQuiet() {
        DshA11yService service = DshA11yService.instance;
        for (int waited = 0; service == null && waited < 1500; waited += 100) {
            try {
                Thread.sleep(100);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
            service = DshA11yService.instance;
        }
        return service;
    }

    private static String serviceOffHint() {
        return "DSH 无障碍服务未连接：请用户在 系统设置 → 无障碍 → 已安装的应用（部分系统叫「已下载的应用」）里打开「DSH 设备操控」。"
            + "若提示「受限制的设置」，先到 应用信息 → 右上角 ⋮ → 允许受限制的设置。点 DSH 的常驻通知可以直接打开这些页面。";
    }

    private static void requireArmed(DshService owner, String purpose) throws BridgeServer.Refusal {
        refuseUnless(DeviceGate.requireArmed(owner, purpose));
    }

    private static void refuseUnless(DeviceGate.Verdict verdict) throws BridgeServer.Refusal {
        if (!DeviceGate.passes(verdict)) throw BridgeServer.gateRefusal(verdict);
    }

    private static BridgeServer.Refusal badArgs(String message) {
        return new BridgeServer.Refusal(message, "BAD_ARGS");
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    private static void settle() {
        settle(SETTLE_MS);
    }

    private static void settle(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private static boolean hasWebView(Snapshot snapshot) {
        for (Element element : snapshot.elements) {
            if (element.className.endsWith(".WebView")) return true;
        }
        return false;
    }

    private static String preview(String text) {
        String squeezed = text.replaceAll("\\s+", " ").trim();
        return squeezed.length() > 80 ? "「" + squeezed.substring(0, 80) + "…」（共 " + text.length() + " 字）" : "「" + squeezed + "」";
    }

    // ── the active window ────────────────────────────────────────────────

    private static AccessibilityNodeInfo activeRoot(DshA11yService service) throws BridgeServer.Refusal {
        AccessibilityNodeInfo root = service.getRootInActiveWindow();
        if (root != null) return root;
        // Pop-ups and IME windows can be the interactive one without being "active".
        for (AccessibilityWindowInfo window : service.getWindows()) {
            if (!window.isActive() && !window.isFocused()) continue;
            root = window.getRoot();
            if (root != null) return root;
        }
        throw new BridgeServer.Refusal("当前没有可读取的窗口（屏幕熄灭、已锁屏，或前台是不可读的安全窗口）。", "A11Y_NO_WINDOW");
    }

    private static JSONObject screen(DshService owner) throws Exception {
        DisplayMetrics metrics = new DisplayMetrics();
        ((WindowManager) owner.getSystemService(Context.WINDOW_SERVICE))
            .getDefaultDisplay().getRealMetrics(metrics);
        return new JSONObject().put("width", metrics.widthPixels).put("height", metrics.heightPixels);
    }

    private static Rect screenRect(DshService owner) {
        DisplayMetrics metrics = new DisplayMetrics();
        ((WindowManager) owner.getSystemService(Context.WINDOW_SERVICE))
            .getDefaultDisplay().getRealMetrics(metrics);
        return new Rect(0, 0, metrics.widthPixels, metrics.heightPixels);
    }

    /** The after-envelope: what is in front once the action settled (PLAN.md M5 item 4). */
    private static JSONObject after(DshA11yService service, long before) throws Exception {
        return new JSONObject().put("package", activePackage(service)).put("screenChanged", service.lastWindowEvent() > before);
    }

    /**
     * Package of the window actually in front. The window-state event trail can
     * lag behind (a system window that just went away), so the active window wins.
     */
    private static String activePackage(DshA11yService service) {
        try {
            AccessibilityNodeInfo root = service.getRootInActiveWindow();
            if (root != null && root.getPackageName() != null) return root.getPackageName().toString();
        } catch (RuntimeException ignored) {
            // The active window vanished right before this read: fall back to the event trail.
        }
        return service.foregroundPackage();
    }

    // ── snapshot ─────────────────────────────────────────────────────────

    /** One kept node of the latest snapshot; {@code index} is its model-facing number. */
    private static final class Element {
        AccessibilityNodeInfo node;
        int[] path;
        int index = -1;
        int depth;
        String className = "";
        String text = "";
        String desc = "";
        String viewId = "";
        String label = "";
        Rect bounds = new Rect();
        boolean click;
        boolean longClick;
        boolean edit;
        boolean scroll;
        boolean checkable;
        boolean checked;
        boolean focus;
        boolean enabled = true;
        boolean password;

        boolean matches(String needle) {
            String n = needle.toLowerCase(Locale.ROOT);
            return text.toLowerCase(Locale.ROOT).contains(n)
                || desc.toLowerCase(Locale.ROOT).contains(n)
                || viewId.toLowerCase(Locale.ROOT).contains(n);
        }

        String describe() {
            StringBuilder out = new StringBuilder(index >= 0 ? "[" + index + "] " : "").append(simple(className));
            if (!label.isEmpty()) out.append(" #").append(label);
            if (!text.isEmpty()) out.append(" \"").append(text).append('"');
            else if (!desc.isEmpty()) out.append(" \"").append(desc).append('"');
            return out.toString();
        }

        JSONObject toJson() throws Exception {
            JSONArray box = new JSONArray()
                .put(bounds.left).put(bounds.top).put(bounds.right).put(bounds.bottom);
            return new JSONObject()
                .put("index", index)
                .put("text", text)
                .put("desc", desc)
                .put("id", label)
                .put("cls", simple(className))
                .put("bounds", box)
                .put("click", click)
                .put("long", longClick)
                .put("edit", edit)
                .put("scroll", scroll)
                .put("check", checkable)
                .put("checked", checked)
                .put("focus", focus)
                .put("enabled", enabled)
                .put("password", password)
                .put("depth", depth);
        }
    }

    private static final class Snapshot {
        final int id;
        final List<Element> elements;
        final boolean truncated;
        final String packageName;
        final String activity;
        /** Fingerprint of the captured tree, so a re-check can tell "same screen" from "redrawn elsewhere". */
        final long fingerprint;

        Snapshot(int id, List<Element> elements, boolean truncated, String packageName, String activity, long fingerprint) {
            this.id = id;
            this.elements = elements;
            this.truncated = truncated;
            this.packageName = packageName;
            this.activity = activity;
            this.fingerprint = fingerprint;
        }
    }

    private static final AtomicInteger SNAPSHOT_SEQ = new AtomicInteger();
    private static volatile Snapshot last;

    /**
     * Breadth-first walk of the visible tree. Every node keeps its child path so
     * an action can re-walk to it after the cached node went stale. Filters and
     * caps apply to what is kept; the walk itself always covers the window up to
     * {@link #VISIT_CAP} nodes.
     */
    private static Snapshot capture(DshA11yService service, JSONObject req) throws Exception {
        int maxElements = clamp(req.optInt("maxElements", 60), 1, 300);
        int maxDepth = clamp(req.optInt("maxDepth", 15), 1, 30);
        String contains = trimOrNull(req, "contains");
        String onlyPackage = trimOrNull(req, "package");
        AccessibilityNodeInfo root = activeRoot(service);

        List<Element> out = new ArrayList<>();
        boolean truncated = false;
        int visited = 0;
        long deadline = System.currentTimeMillis() + SNAPSHOT_BUDGET_MS;
        ArrayDeque<Object[]> queue = new ArrayDeque<>();
        queue.add(new Object[]{root, 0, new int[0]});
        while (!queue.isEmpty()) {
            Object[] frame = queue.poll();
            AccessibilityNodeInfo node = (AccessibilityNodeInfo) frame[0];
            int depth = (Integer) frame[1];
            int[] path = (int[]) frame[2];
            try {
                if (System.currentTimeMillis() > deadline) {
                    truncated = true;
                    break;
                }
                if (!node.isVisibleToUser()) continue;
                if (++visited > VISIT_CAP) {
                    truncated = true;
                    break;
                }
                Element element = describe(node, depth, path);
                boolean wanted = (contains == null || element.matches(contains))
                    && (onlyPackage == null || onlyPackage.contentEquals(node.getPackageName()));
                if (wanted) {
                    if (out.size() >= maxElements) {
                        truncated = true;
                        break;
                    }
                    element.index = out.size();
                    out.add(element);
                }
                if (depth < maxDepth) {
                    int count = node.getChildCount();
                    for (int i = 0; i < count; i++) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) queue.add(new Object[]{child, depth + 1, append(path, i)});
                    }
                }
            } catch (RuntimeException stale) {
                // A node that vanished mid-walk: skip it, the rest of the window still reads.
                Log.d(TAG, "node vanished during snapshot", stale);
            }
        }
        Snapshot snapshot = new Snapshot(SNAPSHOT_SEQ.incrementAndGet(), out, truncated,
            String.valueOf(root.getPackageName()), service.foregroundActivity(), fingerprint(out));
        last = snapshot;
        return snapshot;
    }

    /**
     * One hash over every kept element's identity (class, id, text, desc, box).
     * A click that got approved while the screen moved to a different state
     * produces a different fingerprint — that is what the post-approval re-check
     * compares. Deliberately NOT part of the model-facing snapshotId: it is an
     * internal liveness check, not an extra id the model must track.
     */
    private static long fingerprint(List<Element> elements) {
        long hash = 1125899906842597L;
        for (Element element : elements) {
            hash = 31 * hash + element.index;
            hash = 31 * hash + element.className.hashCode();
            hash = 31 * hash + element.viewId.hashCode();
            hash = 31 * hash + element.text.hashCode();
            hash = 31 * hash + element.desc.hashCode();
            hash = 31 * hash + element.bounds.left;
            hash = 31 * hash + element.bounds.top;
            hash = 31 * hash + element.bounds.right;
            hash = 31 * hash + element.bounds.bottom;
        }
        return hash;
    }

    private static Element describe(AccessibilityNodeInfo node, int depth, int[] path) {
        Element element = new Element();
        element.node = node;
        element.depth = depth;
        element.path = path == null ? new int[0] : path;
        element.className = string(node.getClassName());
        element.password = node.isPassword();
        element.text = element.password ? "••••" : squeeze(node.getText());
        element.desc = squeeze(node.getContentDescription());
        element.viewId = string(node.getViewIdResourceName());
        element.label = shortId(element.viewId);
        node.getBoundsInScreen(element.bounds);
        element.click = node.isClickable();
        element.longClick = node.isLongClickable();
        element.edit = node.isEditable();
        element.scroll = node.isScrollable();
        element.checkable = node.isCheckable();
        element.checked = node.isChecked();
        element.focus = node.isFocused();
        element.enabled = node.isEnabled();
        return element;
    }

    /** The kept element for {@code index}, re-resolved against the live window. */
    private static Element element(DshA11yService service, JSONObject req) throws Exception {
        Snapshot snapshot = last;
        if (snapshot == null) {
            throw new BridgeServer.Refusal("还没有界面快照：先调用 android_ui_tree。", "A11Y_NO_SNAPSHOT");
        }
        int index = req.optInt("index", -1);
        if (index < 0 || index >= snapshot.elements.size()) {
            throw new BridgeServer.Refusal("index " + index + " 超出快照 #" + snapshot.id + " 的范围（0–" + (snapshot.elements.size() - 1)
                + "）；用 android_ui_tree 重新读取。", "A11Y_BAD_INDEX");
        }
        if (!req.has("snapshotId")) {
            // The index only means the same element while this snapshot is still
            // the newest one; without the id the caller may be pinning an
            // arbitrary older screen. Required so approval-time re-checks below
            // are always possible.
            throw new BridgeServer.Refusal("index 操作必须带 snapshotId（android_ui_tree 返回的快照编号）：防止界面已刷新后按旧编号点错元素。",
                "A11Y_SNAPSHOT_REQUIRED");
        }
        if (req.optInt("snapshotId") != snapshot.id) {
            throw new BridgeServer.Refusal("快照 #" + req.optInt("snapshotId") + " 已过期（最新是 #" + snapshot.id
                + "）：界面变过，先用 android_ui_tree 重新读取再按新的 index 操作。", "A11Y_STALE_SNAPSHOT");
        }
        Element element = snapshot.elements.get(index);
        if (!element.node.refresh()) {
            // Cached node is gone: re-walk the remembered child path and insist on the same class.
            AccessibilityNodeInfo current = activeRoot(service);
            for (int child : element.path) {
                current = current.getChild(child);
                if (current == null) break;
            }
            if (current == null || !element.className.equals(string(current.getClassName()))) {
                throw new BridgeServer.Refusal("元素 " + element.describe() + " 已不在屏幕上：用 android_ui_tree 重新读取。",
                    "A11Y_NODE_STALE");
            }
            element.node = current;
        }
        if (bounds(element.node).isEmpty()) {
            throw new BridgeServer.Refusal("元素 " + element.describe() + " 当前没有可见区域（已滚出屏幕或被遮挡）：先 android_ui_tree 重新读取。",
                "A11Y_NODE_STALE");
        }
        element.node.getBoundsInScreen(element.bounds);
        return element;
    }

    /**
     * Resolves the action target by index, exact text/description, or view id (in
     * that preference); with nothing given, the focused input when allowed.
     * {@code allowText} is off for set_text, whose "text" is the payload, not a
     * selector.
     */
    private static Target target(DshA11yService service, JSONObject req, boolean allowText, boolean allowFocused) throws Exception {
        if (req.has("index")) {
            Element element = element(service, req);
            return new Target(element.node, element, packageOf(element.node));
        }
        AccessibilityNodeInfo root = activeRoot(service);
        String text = allowText ? trimOrNull(req, "text") : null;
        String viewId = trimOrNull(req, "viewId");
        if (text != null) {
            List<AccessibilityNodeInfo> hits = root.findAccessibilityNodeInfosByText(text);
            AccessibilityNodeInfo best = null;
            for (AccessibilityNodeInfo hit : hits) {
                if (text.equalsIgnoreCase(squeeze(hit.getText())) || text.equalsIgnoreCase(squeeze(hit.getContentDescription()))) {
                    best = hit;
                    break;
                }
                if (best == null && hit.isVisibleToUser()) best = hit;
            }
            if (best == null) {
                throw new BridgeServer.Refusal("当前屏幕上没有文本为「" + text + "」的元素；用 android_ui_tree 读取后再试。",
                    "A11Y_NOT_FOUND");
            }
            return new Target(best, describe(best, 0, null), packageOf(best));
        }
        if (viewId != null) {
            String full = viewId.contains(":") ? viewId : packageOf(root) + ":id/" + viewId;
            List<AccessibilityNodeInfo> hits = root.findAccessibilityNodeInfosByViewId(full);
            if (hits.isEmpty()) {
                throw new BridgeServer.Refusal("当前屏幕上没有控件 id 为「" + viewId + "」的元素；用 android_ui_tree 读取后再试。",
                    "A11Y_NOT_FOUND");
            }
            return new Target(hits.get(0), describe(hits.get(0), 0, null), packageOf(hits.get(0)));
        }
        if (allowFocused) {
            AccessibilityNodeInfo focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (focused != null) return new Target(focused, describe(focused, 0, null), packageOf(focused));
        }
        throw badArgs("index、text、viewId 至少给一个");
    }

    /**
     * Re-checks the resolved target against the screen after the user approved:
     * the approval click may have taken seconds, during which the screen could
     * have moved on — or the user hit "stop control" on the foreground
     * notification in that same window. Refuses on gate disarm, when the
     * foreground app changed, when the newest snapshot no longer matches the
     * one the target came from, or when the element itself left the visible
     * area. Index targets carry the approved snapshot id; text/viewId targets
     * re-check package + visibility only.
     */
    private static void recheckAfterApproval(DshA11yService service, Target target, Integer approvedSnapshotId) throws BridgeServer.Refusal {
        if (!DeviceGate.isArmed()) {
            throw new BridgeServer.Refusal("用户在确认期间停止了设备操控：不执行。只有用户明确要求后才能再次发起。",
                "GATE_DISARMED");
        }
        String now = activePackage(service);
        if (!target.packageName().isEmpty() && !now.equals(target.packageName())) {
            throw new BridgeServer.Refusal("确认期间前台应用从 " + target.packageName() + " 切到了 " + now
                + "：不执行。重新 android_ui_tree 观察后再操作。", "A11Y_TARGET_MOVED");
        }
        if (approvedSnapshotId != null) {
            Snapshot snapshot = last;
            if (snapshot == null || snapshot.id != approvedSnapshotId) {
                throw new BridgeServer.Refusal("确认期间界面已刷新（快照 #" + approvedSnapshotId + " 不再是最新的）：不执行。"
                    + "重新 android_ui_tree 观察后再操作。", "A11Y_TARGET_MOVED");
            }
            // Cheap sanity re-read of the element's live box: the cached node may
            // still be valid, but if it lost its visible area the click would go
            // nowhere (or onto whatever now sits there).
            if (bounds(target.node).isEmpty()) {
                throw new BridgeServer.Refusal("确认期间目标元素 " + target.element.describe() + " 已不可见：不执行。"
                    + "重新 android_ui_tree 观察后再操作。", "A11Y_TARGET_MOVED");
            }
        }
    }

    // ── loop guard ───────────────────────────────────────────────────────

    /** One FAILED attempt against a target signature, for the loop guard. */
    private static final class Attempt {
        final long at;
        Attempt(long at) { this.at = at; }
    }

    private static final Map<String, List<Attempt>> ATTEMPTS = new HashMap<>();

    /**
     * Signature of the logical target: same element + same action counts as a
     * repeat even across re-reads. Successes are never recorded, so legitimate
     * repetition (paging through a long list) stays unbounded; only failures pile up.
     */
    private static String signature(String kind, Target target) {
        Element e = target.element;
        return kind + "|" + target.packageName() + "|" + e.className + "|" + e.viewId + "|"
            + e.text + "|" + e.desc + "|" + e.bounds.left + "," + e.bounds.top;
    }

    /**
     * Refuses when the same logical target already failed too many times inside
     * {@link #LOOP_WINDOW_MS}: the click is not taking effect (or the wrong
     * element was picked) and firing it again would only keep clicking.
     */
    private static void loopGuardCheck(String kind, Target target) throws BridgeServer.Refusal {
        String sig = signature(kind, target);
        long now = System.currentTimeMillis();
        synchronized (ATTEMPTS) {
            List<Attempt> log = ATTEMPTS.get(sig);
            int recent = 0;
            if (log != null) {
                log.removeIf(a -> now - a.at > LOOP_WINDOW_MS);
                recent = log.size();
            }
            if (recent >= LOOP_MAX_ATTEMPTS) {
                throw new BridgeServer.Refusal(
                    "对同一目标（" + target.element.describe() + "）已连续失败 " + recent + " 次：停止执行。"
                        + "界面可能没有响应这个动作，或目标不对——重新观察屏幕、换目标或向用户说明，不要继续重试。",
                    "A11Y_LOOP_GUARD");
            }
        }
    }

    /** Records a failed attempt for the loop guard; successes are not counted. */
    private static void loopGuardRecord(String kind, Target target, boolean ok) {
        if (ok) return;
        String sig = signature(kind, target);
        synchronized (ATTEMPTS) {
            List<Attempt> log = ATTEMPTS.computeIfAbsent(sig, k -> new ArrayList<>());
            log.add(new Attempt(System.currentTimeMillis()));
            if (log.size() > 32) log.removeIf(a -> System.currentTimeMillis() - a.at > LOOP_WINDOW_MS);
        }
    }

    private static final class Target {
        final AccessibilityNodeInfo node;
        final Element element;
        private final String pkg;

        Target(AccessibilityNodeInfo node, Element element, String pkg) {
            this.node = node;
            this.element = element;
            this.pkg = pkg == null ? "" : pkg;
        }

        String packageName() { return pkg; }
    }

    // ── actions ──────────────────────────────────────────────────────────

    private static AccessibilityNodeInfo nearestScrollable(AccessibilityNodeInfo node) {
        for (int hops = 0; node != null && hops < 8; hops++) {
            if (node.isScrollable()) return node;
            node = node.getParent();
        }
        return null;
    }

    /** Largest visible scrollable container under root: the list that a scroll means. */
    private static AccessibilityNodeInfo largestScrollable(AccessibilityNodeInfo root) {
        ArrayDeque<AccessibilityNodeInfo> queue = new ArrayDeque<>();
        queue.add(root);
        AccessibilityNodeInfo best = null;
        long bestArea = 0;
        int visited = 0;
        long deadline = System.currentTimeMillis() + SNAPSHOT_BUDGET_MS;
        while (!queue.isEmpty() && visited++ < 800) {
            AccessibilityNodeInfo node = queue.poll();
            try {
                if (System.currentTimeMillis() > deadline) break;
                if (node.isVisibleToUser() && node.isScrollable()) {
                    Rect box = bounds(node);
                    long area = (long) box.width() * box.height();
                    if (area > bestArea) {
                        bestArea = area;
                        best = node;
                    }
                }
                for (int i = 0, count = node.getChildCount(); i < count; i++) {
                    AccessibilityNodeInfo child = node.getChild(i);
                    if (child != null) queue.add(child);
                }
            } catch (RuntimeException stale) {
                Log.d(TAG, "node vanished while looking for a scroller", stale);
            }
        }
        return best;
    }

    private static Path tapPath(Rect box) {
        Path path = new Path();
        path.moveTo(box.centerX(), box.centerY());
        return path;
    }

    /**
     * Swipe across {@code area} that scrolls it in {@code direction}: "down"
     * means reveal what is below, i.e. the finger travels up.
     */
    private static Path swipePath(Rect area, String direction) {
        float x = area.centerX();
        float y = area.centerY();
        float left = area.left + area.width() * 0.25f;
        float right = area.left + area.width() * 0.75f;
        float top = area.top + area.height() * 0.25f;
        float bottom = area.top + area.height() * 0.75f;
        Path path = new Path();
        switch (direction) {
            case "down": path.moveTo(x, bottom); path.lineTo(x, top); break;
            case "up": path.moveTo(x, top); path.lineTo(x, bottom); break;
            case "right": path.moveTo(right, y); path.lineTo(left, y); break;
            default: path.moveTo(left, y); path.lineTo(right, y); break;
        }
        return path;
    }

    /** One straight stroke; true only when the system reports it completed. */
    private static boolean stroke(DshA11yService service, Path path, long durationMs) {
        final CountDownLatch done = new CountDownLatch(1);
        final boolean[] completed = new boolean[1];
        GestureDescription gesture = new GestureDescription.Builder()
            .addStroke(new GestureDescription.StrokeDescription(path, 0, durationMs))
            .build();
        boolean dispatched = service.dispatchGesture(gesture, new AccessibilityService.GestureResultCallback() {
            @Override
            public void onCompleted(GestureDescription gestureDescription) {
                completed[0] = true;
                done.countDown();
            }

            @Override
            public void onCancelled(GestureDescription gestureDescription) {
                done.countDown();
            }
        }, null);
        if (!dispatched) return false;
        try {
            done.await(durationMs + 3000, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
        return completed[0];
    }

    // ── screenshot (API 30+) ─────────────────────────────────────────────

    /** Isolated so an API 29 device never loads these classes. */
    private static final class Screens {
        static Bitmap grab(DshA11yService service) throws Exception {
            final AccessibilityService.ScreenshotResult[] result = new AccessibilityService.ScreenshotResult[1];
            final int[] error = new int[1];
            final CountDownLatch done = new CountDownLatch(1);
            service.takeScreenshot(android.view.Display.DEFAULT_DISPLAY, Runnable::run,
                new AccessibilityService.TakeScreenshotCallback() {
                    @Override
                    public void onSuccess(AccessibilityService.ScreenshotResult screenshot) {
                        result[0] = screenshot;
                        done.countDown();
                    }

                    @Override
                    public void onFailure(int errorCode) {
                        error[0] = errorCode;
                        done.countDown();
                    }
                });
            if (!done.await(10, TimeUnit.SECONDS)) {
                throw new BridgeServer.Refusal("截屏在 10 秒内没有返回。", "A11Y_SCREENSHOT_TIMEOUT");
            }
            if (result[0] == null) {
                throw new BridgeServer.Refusal("系统拒绝了无障碍截屏（错误码 " + error[0] + "）。", "A11Y_SCREENSHOT_FAILED");
            }
            // The buffer is hardware-only (often Display P3): copy to a plain
            // software bitmap before PNG-encoding it.
            android.hardware.HardwareBuffer buffer = result[0].getHardwareBuffer();
            Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, result[0].getColorSpace());
            Bitmap software = null;
            try {
                if (hardware != null) software = hardware.copy(Bitmap.Config.ARGB_8888, false);
            } finally {
                if (hardware != null) hardware.recycle();
                buffer.close();
            }
            if (software == null) {
                throw new BridgeServer.Refusal("无法读取截屏缓冲区。", "A11Y_SCREENSHOT_FAILED");
            }
            return software;
        }
    }

    // ── small helpers ────────────────────────────────────────────────────

    private static Rect bounds(AccessibilityNodeInfo node) {
        Rect box = new Rect();
        node.getBoundsInScreen(box);
        return box;
    }

    private static String packageOf(AccessibilityNodeInfo node) {
        CharSequence pkg = node.getPackageName();
        return pkg == null ? "" : pkg.toString();
    }

    private static int[] append(int[] path, int child) {
        int[] longer = java.util.Arrays.copyOf(path, path.length + 1);
        longer[path.length] = child;
        return longer;
    }

    private static String string(CharSequence value) {
        return value == null ? "" : value.toString();
    }

    private static String squeeze(CharSequence value) {
        if (value == null) return "";
        String squeezed = value.toString().replaceAll("\\s+", " ").trim();
        return squeezed.length() > 200 ? squeezed.substring(0, 200) + "…" : squeezed;
    }

    private static String simple(String className) {
        int dot = className.lastIndexOf('.');
        String simple = dot >= 0 ? className.substring(dot + 1) : className;
        return simple.isEmpty() ? "View" : simple;
    }

    /** {@code com.android.settings:id/button1} → {@code button1}. */
    private static String shortId(String viewId) {
        int at = viewId.indexOf(":id/");
        return at >= 0 ? viewId.substring(at + 4) : viewId;
    }

    private static String trimOrNull(JSONObject req, String key) {
        if (!req.has(key) || req.isNull(key)) return null;
        String value = req.optString(key, "").trim();
        return value.isEmpty() ? null : value;
    }
}
