package dev.dsh.spike;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.InputMethod;
import android.content.Intent;
import android.os.Build;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;

/**
 * M5 accessibility service: the system's handle onto the screen for
 * {@link A11yBridge}. Kept deliberately thin — it only publishes itself and
 * remembers which window came to front last. All tree walking and actions live
 * in A11yBridge so they can be reasoned about (and tested) apart from the
 * service lifecycle.
 *
 * The system may bind this service before DshService exists (e.g. right after
 * boot), so nothing here may assume the Bridge or the node runtime is up.
 *
 * M6 adds the API 33+ editor capability: with FLAG_INPUT_METHOD_EDITOR the
 * service sees the focused editor's InputConnection, which {@link A11yBridge}
 * uses to commit text or trigger the editor's declared action (search/next).
 */
public class DshA11yService extends AccessibilityService {
    private static final String TAG = "dsh-a11y";

    /** The bound service, or null while the user has it disabled in system settings. */
    static volatile DshA11yService instance;

    /** Package of the last window that came to front; the after-envelope reads it. */
    private volatile String foregroundPackage = "";
    private volatile String foregroundActivity = "";
    private volatile long lastWindowEvent;
    /** Last TYPE_WINDOW_CONTENT_CHANGED time; android_ui_wait retries on it. */
    private volatile long lastContentEvent;
    /** API 33+ editor handle created lazily; null below 33. */
    private volatile InputMethod inputMethod;

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        // API 33+: also act as an editor for the focused field. The flag makes
        // the system hand over the InputConnection alongside the user's IME.
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                AccessibilityServiceInfo info = getServiceInfo();
                if (info != null) {
                    info.flags |= AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR;
                    setServiceInfo(info);
                }
            } catch (RuntimeException unsupported) {
                Log.w(TAG, "input method editor flag not applied", unsupported);
            }
        }
        Log.i(TAG, "accessibility service connected");
    }

    @Override
    public InputMethod onCreateInputMethod() {
        if (Build.VERSION.SDK_INT < 33) return null;
        InputMethod method = new InputMethod(this);
        inputMethod = method;
        return method;
    }

    /** The editor handle, or null when the OS/current version does not provide one. */
    InputMethod editor() {
        return inputMethod;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        instance = null;
        Log.i(TAG, "accessibility service unbound");
        return super.onUnbind(intent);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        int type = event.getEventType();
        if (type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            // M6: android_ui_wait re-walks on content changes too; window-state
            // alone misses "the results list just filled in" on one screen.
            lastContentEvent = event.getEventTime();
            return;
        }
        if (type != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return;
        CharSequence pkg = event.getPackageName();
        if (pkg == null) return;
        foregroundPackage = pkg.toString();
        CharSequence cls = event.getClassName();
        foregroundActivity = cls == null ? "" : cls.toString();
        lastWindowEvent = event.getEventTime();
    }

    @Override
    public void onInterrupt() {
        // No feedback to interrupt: the service announces nothing.
    }

    String foregroundPackage() { return foregroundPackage; }
    String foregroundActivity() { return foregroundActivity; }
    long lastWindowEvent() { return lastWindowEvent; }
    long lastContentEvent() { return lastContentEvent; }
}
