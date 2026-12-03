package dev.dsh.spike;

import android.content.ComponentName;
import android.content.Context;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import java.net.Socket;
import java.util.List;
import java.util.Locale;
import org.json.JSONObject;

/**
 * M6 notification and media endpoints behind the Bridge:
 *
 * <ul>
 *   <li>{@code /notify/wait} — block until a chosen app posts a notification
 *       (optionally matching text) after the call started. This turns "did the
 *       export finish?" into an event instead of a screen-scrape loop.</li>
 *   <li>{@code /media/control} — play/pause/skip on the active media session,
 *       using the notification-listener access as the only capability that
 *       grants {@link MediaSessionManager#getActiveSessions(ComponentName)}.</li>
 * </ul>
 *
 * Both need control armed (reads) or the user's per-tool confirmation
 * (mutations); neither can act while the listener is off.
 */
final class NotifyBridge {
    private NotifyBridge() {}

    /**
     * Waits for a notification posted at/after now. Filters: package (required)
     * and optional title/body substring. Answers {received:false, waitedMs} on
     * timeout — absence of a notification is never reported as success.
     */
    static void wait(DshService owner, Socket socket, JSONObject req) throws Exception {
        try {
            String pkg = req.optString("package", "").trim();
            if (pkg.isEmpty()) {
                throw new BridgeServer.Refusal("package is required（只等待指定应用的通知）。", "BAD_ARGS");
            }
            String contains = req.has("contains") && !req.isNull("contains")
                ? req.optString("contains", "").trim().toLowerCase(Locale.ROOT) : null;
            if (contains != null && contains.isEmpty()) contains = null;
            int timeoutMs = Math.max(1000, Math.min(120_000, req.optInt("timeoutMs", 20_000)));
            DeviceGate.Verdict verdict = DeviceGate.requireArmed(owner, "等待并读取其他应用的通知");
            if (!DeviceGate.passes(verdict)) throw BridgeServer.gateRefusal(verdict);
            if (!DshNotificationListener.connected()) {
                throw new BridgeServer.Refusal("通知使用权未开启：到 系统设置 → 通知 → 通知使用权（部分系统叫「设备与应用通知访问」）"
                    + "里允许「DSH 通知读取」，然后再调用。", "NOTIF_LISTENER_OFF");
            }
            long started = System.currentTimeMillis();
            long deadline = started + timeoutMs;
            while (true) {
                List<DshNotificationListener.Entry> hits =
                    DshNotificationListener.since(started, pkg, contains);
                if (!hits.isEmpty()) {
                    DshNotificationListener.Entry hit = hits.get(0);
                    BridgeServer.respond(socket, 200, BridgeServer.okObj()
                        .put("received", true)
                        .put("package", hit.packageName)
                        .put("title", hit.title)
                        .put("text", hit.text)
                        .put("postTime", hit.postTime)
                        .put("waitedMs", System.currentTimeMillis() - started));
                    return;
                }
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) break;
                try {
                    Thread.sleep(Math.min(200L, left));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("received", false)
                .put("package", pkg)
                .put("waitedMs", System.currentTimeMillis() - started));
        } catch (BridgeServer.Refusal refusal) {
            BridgeServer.safeRespond(socket, 200, BridgeServer.errStatic(refusal.getMessage(), refusal.code));
        }
    }

    /**
     * Controls the active media session. Notification-listener access doubles as
     * the MEDIA_CONTENT_CONTROL substitute here: enabled listeners may enumerate
     * sessions, and the transport controls only do what the session declares.
     */
    static void media(DshService owner, Socket socket, JSONObject req) throws Exception {
        try {
            String action = req.optString("action", "").trim().toLowerCase(Locale.ROOT);
            if (!action.matches("play|pause|toggle|stop|next|previous")) {
                throw new BridgeServer.Refusal("action must be play, pause, toggle, stop, next or previous.", "BAD_ARGS");
            }
            String pkg = req.optString("package", "").trim();
            DeviceGate.Verdict verdict = DeviceGate.confirm(owner, "media", "DSH 请求控制媒体播放",
                "媒体控制：" + action + (pkg.isEmpty() ? "（当前活跃的播放器）" : "（" + pkg + "）"));
            if (!DeviceGate.passes(verdict)) throw BridgeServer.gateRefusal(verdict);

            MediaSessionManager manager = (MediaSessionManager) owner.getSystemService(Context.MEDIA_SESSION_SERVICE);
            List<MediaController> sessions;
            try {
                sessions = manager.getActiveSessions(new ComponentName(owner, DshNotificationListener.class));
            } catch (SecurityException denied) {
                throw new BridgeServer.Refusal("读取媒体会话需要通知使用权：请先允许「DSH 通知读取」，再重试。", "MEDIA_NO_ACCESS");
            }
            MediaController target = null;
            for (MediaController candidate : sessions) {
                if (pkg.isEmpty() || pkg.equals(candidate.getPackageName())) {
                    target = candidate;
                    break;
                }
            }
            if (target == null) {
                throw new BridgeServer.Refusal(pkg.isEmpty()
                        ? "当前没有活跃的媒体会话（没有播放器在播放）。"
                        : "没有 " + pkg + " 的活跃媒体会话。",
                    "MEDIA_NO_SESSION");
            }
            MediaController.TransportControls controls = target.getTransportControls();
            switch (action) {
                case "play": controls.play(); break;
                case "pause": controls.pause(); break;
                case "toggle": {
                    PlaybackState state = target.getPlaybackState();
                    boolean playing = state != null && state.getState() == PlaybackState.STATE_PLAYING;
                    if (playing) controls.pause(); else controls.play();
                    break;
                }
                case "stop": controls.stop(); break;
                case "next": controls.skipToNext(); break;
                default: controls.skipToPrevious(); break;
            }
            BridgeServer.respond(socket, 200, BridgeServer.okObj()
                .put("controlled", true)
                .put("package", target.getPackageName())
                .put("action", action));
        } catch (BridgeServer.Refusal refusal) {
            BridgeServer.safeRespond(socket, 200, BridgeServer.errStatic(refusal.getMessage(), refusal.code));
        }
    }
}
