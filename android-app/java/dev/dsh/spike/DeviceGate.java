package dev.dsh.spike;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.util.Log;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * M5 operation gate: nothing in {@link A11yBridge} or {@link ShizukuShell} acts on
 * the device until the user says so on the device itself.
 *
 * The state lives in this process only (gone after a restart, by design):
 * <ul>
 *   <li>control is DISARMED until the user approves the first request. That one
 *       approval also covers screen reads (ui tree, screenshot) for the run;</li>
 *   <li>every mutating tool (click, set_text, scroll, gesture, key, shell) is
 *       confirmed per call until the user picks "always allow" for that tool.</li>
 * </ul>
 * Prompts are heads-up notifications with action buttons rather than dialogs:
 * the target app has to stay in front while DSH asks. {@link GateReceiver}
 * delivers the answers; "stop control" on the foreground notification calls
 * {@link #disarm()}.
 */
final class DeviceGate {
    private static final String TAG = "dsh-gate";
    static final String CHANNEL_ID = "dsh_gate";
    /** Gate notifications start here; clear of the FGS id (42) and bridge posts (1000+). */
    private static final int NOTIFY_BASE_ID = 2000;
    /** How long one prompt waits for the user (ms). The plugin's tool timeouts sit above this. */
    static final long PROMPT_TIMEOUT_MS = 60_000;

    enum Verdict { ALLOW, ALWAYS, DENY, TIMEOUT, UNAVAILABLE, REVOKED }

    /** True for the verdicts an endpoint may proceed on. */
    static boolean passes(Verdict verdict) {
        return verdict == Verdict.ALLOW || verdict == Verdict.ALWAYS;
    }

    private static volatile boolean armed;
    private static final Set<String> alwaysAllowed = ConcurrentHashMap.newKeySet();
    private static final AtomicInteger sequence = new AtomicInteger();
    private static final Map<Integer, Pending> pending = new ConcurrentHashMap<>();
    private static volatile NotificationManager notificationManager;

    private static final class Pending {
        final CountDownLatch latch = new CountDownLatch(1);
        volatile String answer;
    }

    private DeviceGate() {}

    static boolean isArmed() { return armed; }

    /** Prompts currently waiting for the user; acceptance watchers poll this instead of dumpsys. */
    static int pendingCount() { return pending.size(); }

    /** Withdraw everything: no request passes until the user arms again. */
    static void disarm() {
        armed = false;
        alwaysAllowed.clear();
        for (Map.Entry<Integer, Pending> entry : pending.entrySet()) {
            entry.getValue().answer = "revoke";
            entry.getValue().latch.countDown();
            cancel(entry.getKey());
        }
        pending.clear();
        DshService.syncControlAction();
        Log.i(TAG, "control disarmed");
    }

    /** Screen reads: pass once armed; otherwise ask, and arm on approval. */
    static Verdict requireArmed(Context context, String purpose) {
        if (armed) return Verdict.ALLOW;
        Verdict verdict = ask(context, "DSH 请求开启设备操控",
            purpose + "。开启后，本次运行内 DSH 可读取屏幕内容；点击、输入和命令每类首次仍会询问。",
            new String[][]{{"allow", "开启"}, {"deny", "拒绝"}});
        if (verdict == Verdict.ALLOW) {
            armed = true;
            DshService.syncControlAction();
        }
        return verdict;
    }

    /** Mutating actions: need control armed and, per tool, the user's approval. */
    static Verdict confirm(Context context, String tool, String title, String detail) {
        Verdict verdict;
        if (!armed) {
            verdict = ask(context, title,
                detail + "\n这需要先开启设备操控：本次运行内 DSH 可读取屏幕内容，其他动作每类首次仍会询问。",
                new String[][]{{"allow", "开启并允许"}, {"always", "开启且本次都允许"}, {"deny", "拒绝"}});
            if (passes(verdict)) {
                armed = true;
                DshService.syncControlAction();
            }
        } else if (alwaysAllowed.contains(tool)) {
            verdict = Verdict.ALWAYS;
        } else {
            verdict = ask(context, title, detail,
                new String[][]{{"allow", "允许"}, {"always", "本次都允许"}, {"deny", "拒绝"}});
        }
        if (verdict == Verdict.ALWAYS) alwaysAllowed.add(tool);
        return verdict;
    }

    /** Answers one prompt; id 0 answers the oldest pending one (an adb-driven acceptance run cannot know the ids). */
    static void answer(int id, String answer) {
        if (id == 0) {
            int oldest = 0;
            for (int pendingId : pending.keySet()) {
                if (oldest == 0 || pendingId < oldest) oldest = pendingId;
            }
            id = oldest;
        }
        Pending request = pending.get(id);
        if (request == null) return;
        request.answer = answer;
        request.latch.countDown();
        cancel(id);
    }

    /**
     * Posts one confirmation notification and blocks until answered or timed out.
     * Each prompt owns a notification id, so concurrent requests (the Bridge pool
     * has three workers) never overwrite each other.
     */
    private static Verdict ask(Context context, String title, String text, String[][] answers) {
        Context app = context.getApplicationContext();
        NotificationManager nm = (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
        notificationManager = nm;
        if (nm == null || !nm.areNotificationsEnabled()
            || (Build.VERSION.SDK_INT >= 33 && app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED)) {
            return Verdict.UNAVAILABLE;
        }
        int id = sequence.incrementAndGet();
        Pending request = new Pending();
        pending.put(id, request);

        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, "DSH 设备操控确认", NotificationManager.IMPORTANCE_HIGH);
        channel.setSound(null, null);
        channel.enableVibration(true);
        nm.createNotificationChannel(channel);
        Notification.Builder builder = new Notification.Builder(app, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setPriority(Notification.PRIORITY_HIGH)
            .setCategory(Notification.CATEGORY_RECOMMENDATION)
            .setOngoing(true)
            .setTimeoutAfter(PROMPT_TIMEOUT_MS + 2000);
        // Tapping the body opens the device & permissions sheet; the buttons answer.
        builder.setContentIntent(PendingIntent.getActivity(app, id * 8,
            new Intent(app, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(MainActivity.EXTRA_DEVICE_SHEET, true),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        Icon icon = Icon.createWithResource(app, android.R.drawable.ic_menu_send);
        int requestCode = id * 8 + 1;
        for (String[] answer : answers) {
            Intent intent = new Intent(app, GateReceiver.class)
                .setAction(GateReceiver.ACTION_ANSWER)
                .putExtra(GateReceiver.EXTRA_ID, id)
                .putExtra(GateReceiver.EXTRA_ANSWER, answer[0]);
            PendingIntent pendingIntent = PendingIntent.getBroadcast(app, requestCode++, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(new Notification.Action.Builder(icon, answer[1], pendingIntent).build());
        }
        nm.notify(notificationId(id), builder.build());

        try {
            boolean answered;
            try {
                answered = request.latch.await(PROMPT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return Verdict.REVOKED;
            }
            String choice = request.answer;
            if ("revoke".equals(choice)) return Verdict.REVOKED;
            if (!answered || choice == null) return Verdict.TIMEOUT;
            if ("allow".equals(choice)) return Verdict.ALLOW;
            if ("always".equals(choice)) return Verdict.ALWAYS;
            return Verdict.DENY;
        } finally {
            pending.remove(id);
            cancel(id);
        }
    }

    private static int notificationId(int id) {
        return NOTIFY_BASE_ID + (id % 100_000);
    }

    private static void cancel(int id) {
        NotificationManager nm = notificationManager;
        if (nm != null) nm.cancel(notificationId(id));
    }
}
