package com.stellarsecurity.backgroundnotessync;

import android.content.Context;

import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.whitestein.securestorage.PasswordStorageHelper;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "BackgroundNotesSync")
public class BackgroundNotesSyncPlugin extends Plugin {
    private static final String PERIODIC_WORK = "stellar-notes-background-sync-periodic";
    private static final String IMMEDIATE_WORK = "stellar-notes-background-sync-immediate";
    private static final ExecutorService IDENTITY = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void ensureIdentitySession(PluginCall call) {
        String endpoint = call.getString("refreshUrl");
        IDENTITY.execute(() -> {
            try {
                if (endpoint != null) NativeIdentitySession.configure(getContext(), endpoint);
                String token = NativeIdentitySession.ensure(getContext());
                JSObject result = new JSObject();
                result.put("token", token == null ? org.json.JSONObject.NULL : token);
                call.resolve(result);
            } catch (Exception ignored) { call.reject("Identity session unavailable"); }
        });
    }

    @PluginMethod
    public void suspendIdentityRenewal(PluginCall call) {
        NativeIdentitySession.suspend(); call.resolve();
    }

    @PluginMethod
    public void resumeIdentityRenewal(PluginCall call) {
        NativeIdentitySession.resume(); call.resolve();
    }

    @Override
    public void load() {
        schedulePeriodic(getContext());
    }

    @Override
    protected void handleOnStop() {
        // Incoming edits matter even when this phone has nothing to upload.
        // Keep the periodic fallback and request one pull after leaving the app.
        try {
            byte[] token = new PasswordStorageHelper(getContext()).getData("ssToken");
            if (token != null && token.length > 0) scheduleImmediate(getContext());
        } catch (Exception ignored) {
            // The periodic worker will retry if secure storage is unavailable.
        }
    }

    @PluginMethod
    public void replaceQueue(PluginCall call) {
        try {
            JSArray operations = call.getArray("operations", new JSArray());
            String uploadUrl = call.getString("uploadUrl");
            String syncPlanUrl = call.getString("syncPlanUrl");
            if (uploadUrl == null || syncPlanUrl == null) {
                call.reject("Missing sync endpoint");
                return;
            }

            getContext().getSharedPreferences(BackgroundNotesSyncStore.PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(BackgroundNotesSyncStore.UPLOAD_URL, uploadUrl)
                .putString(BackgroundNotesSyncStore.SYNC_PLAN_URL, syncPlanUrl)
                .apply();
            BackgroundNotesSyncStore.replaceQueue(getContext(), operations);
            schedulePeriodic(getContext());
            if (operations.length() > 0) scheduleImmediate(getContext());
            call.resolve();
        } catch (Exception error) {
            call.reject("Unable to persist background sync queue", error);
        }
    }

    @PluginMethod
    public void consumeCompleted(PluginCall call) {
        JSObject result = new JSObject();
        result.put("opIds", BackgroundNotesSyncStore.consumeCompleted(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void configurePull(PluginCall call) {
        String downloadUrl = call.getString("downloadUrl");
        if (downloadUrl == null || downloadUrl.isEmpty()) {
            call.reject("Missing download endpoint");
            return;
        }
        getContext().getSharedPreferences(BackgroundNotesSyncStore.PREFS, Context.MODE_PRIVATE)
            .edit().putString(BackgroundNotesSyncStore.DOWNLOAD_URL, downloadUrl).apply();
        schedulePeriodic(getContext());
        call.resolve();
    }

    @PluginMethod
    public void consumeDownloaded(PluginCall call) {
        JSObject result = new JSObject();
        result.put("responses", BackgroundNotesSyncStore.consumeDownloaded(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void peekDownloaded(PluginCall call) {
        try { call.resolve(JSObject.fromJSONObject(BackgroundNotesSyncStore.peekDownloaded(getContext()))); }
        catch (Exception ignored) { call.reject("Unable to read background downloads"); }
    }

    @PluginMethod
    public void acknowledgeDownloaded(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("acknowledged", BackgroundNotesSyncStore.acknowledgeDownloaded(getContext(), call.getString("receipt")));
            call.resolve(result);
        } catch (Exception ignored) { call.reject("Unable to acknowledge background downloads"); }
    }

    @PluginMethod
    public void clearDownloaded(PluginCall call) {
        BackgroundNotesSyncStore.clearDownloaded(getContext());
        call.resolve();
    }

    private static Constraints networkConstraints() {
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }

    private static void schedulePeriodic(Context context) {
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(
            BackgroundNotesSyncWorker.class, 15, TimeUnit.MINUTES
        ).setConstraints(networkConstraints()).build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC_WORK, ExistingPeriodicWorkPolicy.KEEP, request
        );
    }

    private static void scheduleImmediate(Context context) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(BackgroundNotesSyncWorker.class)
            .setConstraints(networkConstraints())
            .setInitialDelay(10, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(
            IMMEDIATE_WORK, ExistingWorkPolicy.REPLACE, request
        );
    }
}
