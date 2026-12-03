package dev.dsh.spike;

import android.app.Notification;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * M6 notification reader: a deliberately thin {@link NotificationListenerService}
 * that remembers the last {@link #CAP} posted notifications so the Bridge can
 * wait for a specific app's completion signal ("export finished", "backup done")
 * without screen-scraping.
 *
 * Off by default: the user enables it under 通知使用权. Content is kept in
 * memory only, capped, and never written to disk. Android 15+ redacts OTPs from
 * such notifications for untrusted listeners; that behaviour is inherited, not
 * worked around.
 */
public class DshNotificationListener extends NotificationListenerService {
    private static final int CAP = 100;
    private static final Object LOCK = new Object();
    private static final ArrayDeque<Entry> RECENT = new ArrayDeque<>();

    /** The bound listener, or null while the user has notification access off. */
    static volatile DshNotificationListener instance;

    static final class Entry {
        final String packageName;
        final String key;
        final String title;
        final String text;
        final long postTime;

        Entry(String packageName, String key, String title, String text, long postTime) {
            this.packageName = packageName;
            this.key = key;
            this.title = title;
            this.text = text;
            this.postTime = postTime;
        }
    }

    @Override
    public void onListenerConnected() {
        instance = this;
    }

    @Override
    public void onListenerDisconnected() {
        if (instance == this) instance = null;
    }

    @Override
    public void onNotificationPosted(StatusBarNotification posted) {
        if (posted == null) return;
        Notification notification = posted.getNotification();
        if (notification == null) return;
        Bundle extras = notification.extras;
        String title = text(extras, Notification.EXTRA_TITLE);
        String body = text(extras, Notification.EXTRA_TEXT);
        if (body.isEmpty()) body = text(extras, Notification.EXTRA_BIG_TEXT);
        if (body.isEmpty()) body = text(extras, Notification.EXTRA_SUMMARY_TEXT);
        synchronized (LOCK) {
            RECENT.addLast(new Entry(posted.getPackageName(), posted.getKey(),
                squeeze(title), squeeze(body), posted.getPostTime()));
            while (RECENT.size() > CAP) RECENT.removeFirst();
        }
    }

    static boolean connected() {
        return instance != null;
    }

    /**
     * Notifications posted at or after {@code sinceMs} from {@code packageName}
     * (all packages when empty) whose title/body contains {@code contains}
     * (case-insensitive, any when null), oldest first.
     */
    static List<Entry> since(long sinceMs, String packageName, String contains) {
        List<Entry> hits = new ArrayList<>();
        synchronized (LOCK) {
            for (Entry entry : RECENT) {
                if (entry.postTime < sinceMs) continue;
                if (!packageName.isEmpty() && !packageName.equals(entry.packageName)) continue;
                if (contains != null
                    && !entry.title.toLowerCase(java.util.Locale.ROOT).contains(contains)
                    && !entry.text.toLowerCase(java.util.Locale.ROOT).contains(contains)) continue;
                hits.add(entry);
            }
        }
        return hits;
    }

    private static String text(Bundle extras, String key) {
        if (extras == null) return "";
        CharSequence value = extras.getCharSequence(key);
        return value == null ? "" : value.toString();
    }

    private static String squeeze(String value) {
        String squeezed = value == null ? "" : value.replaceAll("\\s+", " ").trim();
        return squeezed.length() > 200 ? squeezed.substring(0, 200) + "…" : squeezed;
    }
}
