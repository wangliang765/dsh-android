package dev.dsh.spike;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Receives the operation-gate answers. Declared in the manifest with
 * android:exported="false": only the PendingIntents DSH created for its
 * notification buttons (and nothing else on the device) can reach it.
 */
public class GateReceiver extends BroadcastReceiver {
    static final String ACTION_ANSWER = "dev.dsh.spike.GATE_ANSWER";
    /** "Stop control" action on the foreground notification. */
    static final String ACTION_DISARM = "dev.dsh.spike.GATE_DISARM";
    static final String EXTRA_ID = "id";
    static final String EXTRA_ANSWER = "answer";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (ACTION_DISARM.equals(action)) {
            DeviceGate.disarm();
        } else if (ACTION_ANSWER.equals(action)) {
            DeviceGate.answer(intent.getIntExtra(EXTRA_ID, 0), intent.getStringExtra(EXTRA_ANSWER));
        }
    }
}
