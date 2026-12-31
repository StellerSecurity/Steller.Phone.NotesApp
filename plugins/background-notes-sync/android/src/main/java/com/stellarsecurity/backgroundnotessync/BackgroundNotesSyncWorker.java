package com.stellarsecurity.backgroundnotessync;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.SharedPreferences;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import com.whitestein.securestorage.PasswordStorageHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

public class BackgroundNotesSyncWorker extends Worker {
    private static final String TAG = "BackgroundNotesSync";

    public BackgroundNotesSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        // Read the queue after the preceding worker has saved its acknowledgements
        // and retry deadlines. Never upload two snapshots of the same queue at once.
        return BackgroundSyncExecution.run(this::isStopped, Result::success, this::syncOnce);
    }

    private Result syncOnce() {
        try {
            String token = NativeIdentitySession.ensure(getApplicationContext());
            if (token == null || token.isEmpty()) {
                recordPullResult("skipped_session_unavailable", 0, 0, 0, 0);
                return NativeIdentitySession.retryable(getApplicationContext()) ? retryLater() : Result.success();
            }

            SharedPreferences preferences = getApplicationContext().getSharedPreferences(
                BackgroundNotesSyncStore.PREFS, Context.MODE_PRIVATE
            );
            String uploadUrl = preferences.getString(BackgroundNotesSyncStore.UPLOAD_URL, null);
            String syncPlanUrl = preferences.getString(BackgroundNotesSyncStore.SYNC_PLAN_URL, null);
            String downloadUrl = preferences.getString(BackgroundNotesSyncStore.DOWNLOAD_URL, null);

            JSONArray queue = BackgroundNotesSyncStore.readQueue(getApplicationContext());
            long now = System.currentTimeMillis();

            for (int i = 0; uploadUrl != null && syncPlanUrl != null && i < queue.length(); i++) {
                if (isStopped() || !isCurrentToken(token)) return Result.success();
                JSONObject operation = queue.optJSONObject(i);
                if (operation == null || operation.optBoolean("conflict", false) || operation.optLong("nextAt", 0) > now) continue;

                boolean uploaded = send(operation, token, uploadUrl, syncPlanUrl);
                if (isStopped() || !isCurrentToken(token)) return Result.success();
                int attempt = operation.optInt("attempt", 0) + (uploaded ? 0 : 1);
                BackgroundNotesSyncStore.updateAfterAttempt(
                    getApplicationContext(),
                    operation.optString("opId"),
                    uploaded,
                    attempt,
                    System.currentTimeMillis() + backoffMs(attempt)
                );
            }
            if (downloadUrl != null) {
                if (pull(token, downloadUrl)) return retryLater();
            } else {
                recordPullResult("skipped_no_download_url", 0, 0, 0, 0);
                Log.w(TAG, "Background pull skipped: download URL is not configured");
            }
            return Result.success();
        } catch (Exception error) {
            recordPullResult("worker_error_" + error.getClass().getSimpleName(), 0, 0, 0, 0);
            Log.w(TAG, "Background sync worker failed: " + error.getClass().getSimpleName());
            return retryLater();
        }
    }

    private boolean accepts(String endpoint, String action) {
        boolean debug = (getApplicationContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        return BackgroundSyncEndpoint.accepts(endpoint, action, debug);
    }

    private Result retryLater() {
        // After a bounded fast-retry cycle, keep the periodic fallback rather
        // than growing WorkManager backoff for hours. Nothing in the outbox or
        // inbox is removed by completing this scheduling attempt.
        return BackgroundSyncRetryPolicy.fastRetry(getRunAttemptCount()) ? Result.retry() : Result.success();
    }

    /** True means a temporary failure which WorkManager should retry. */
    private boolean pull(String token, String endpoint) {
        HttpURLConnection connection = null;
        try {
            if (isStopped() || !accepts(endpoint, "download") || !isCurrentToken(token)) return false;
            String userMarker = tokenMarker(token);
            JSONObject knownNotes = BackgroundNotesSyncStore.prepareDownload(getApplicationContext(), userMarker);

            // The durable inbox manifest is the only omission hint. A watermark
            // must not hide records after consumption, cache loss or account changes.
            long since = 0;
            JSONObject body = new JSONObject();
            body.put("since", since);
            body.put("limit", 1000);
            body.put("known_notes", knownNotes);
            connection = (HttpURLConnection) new URL(endpoint).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(20_000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                recordPullResult("http_error", status, 0, 0, since);
                Log.w(TAG, "Background pull returned HTTP " + status);
                return BackgroundSyncRetryPolicy.temporaryHttpFailure(status);
            }
            byte[] data;
            try (InputStream input = connection.getInputStream();
                 java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
                data = output.toByteArray();
            }
            JSONObject response = new JSONObject(new String(data, StandardCharsets.UTF_8));
            JSONArray notes = response.optJSONArray("notes");
            JSONArray folders = response.optJSONArray("folders");
            int noteCount = notes == null ? 0 : notes.length();
            int folderCount = folders == null ? 0 : folders.length();
            if (notes == null) throw new IllegalArgumentException("Missing notes array");
            if (isStopped() || !isCurrentToken(token)
                || !BackgroundNotesSyncStore.stageDownloaded(getApplicationContext(), response, userMarker)) {
                recordPullResult("skipped_stale_session", status, 0, 0, since);
                return false;
            }
            long watermark = response.optLong("watermark", since);
            recordPullResult("success", status, noteCount, folderCount, watermark);
            return false;
        } catch (Exception error) {
            recordPullResult("network_error_" + error.getClass().getSimpleName(), 0, 0, 0, 0);
            Log.w(TAG, "Background pull failed: " + error.getClass().getSimpleName());
            return true;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void recordPullResult(
        String result,
        int httpStatus,
        int noteCount,
        int folderCount,
        long watermark
    ) {
        getApplicationContext().getSharedPreferences(
            BackgroundNotesSyncStore.PREFS, Context.MODE_PRIVATE
        ).edit()
            .putLong("last_pull_at", System.currentTimeMillis())
            .putString("last_pull_result", result)
            .putInt("last_pull_http_status", httpStatus)
            .putInt("last_pull_note_count", noteCount)
            .putInt("last_pull_folder_count", folderCount)
            .putLong("last_pull_response_watermark", watermark)
            .apply();
    }

    private boolean isCurrentToken(String token) throws Exception {
        byte[] current = new PasswordStorageHelper(getApplicationContext()).getData("ssToken");
        return NativeIdentitySession.allowed() && current != null && token.equals(new String(current, StandardCharsets.UTF_8));
    }

    private String tokenMarker(String token) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8));
        StringBuilder result = new StringBuilder();
        for (byte value : digest) result.append(String.format("%02x", value));
        return result.toString();
    }

    private boolean send(JSONObject operation, String token, String uploadUrl, String syncPlanUrl) {
        HttpURLConnection connection = null;
        try {
            if (isStopped() || !isCurrentToken(token)) return false;
            boolean isDelete = "delete".equals(operation.optString("type"));
            JSONObject payload = operation.optJSONObject("payload");
            if (payload == null || (!isDelete && !"upload".equals(operation.optString("type")))) return false;
            if (!accepts(isDelete ? syncPlanUrl : uploadUrl, isDelete ? "sync-plan" : "upload")) return false;
            if (isDelete && (payload.optJSONArray("deleted_ids") == null || payload.optJSONArray("deleted_ids").length() == 0)) return false;

            JSONObject body = payload;
            String endpoint = uploadUrl;
            if (!isDelete) body.put("require_note_ack", true);
            if (isDelete) {
                endpoint = syncPlanUrl;
                body = new JSONObject();
                body.put("deleted_ids", payload.optJSONArray("deleted_ids") != null
                    ? payload.optJSONArray("deleted_ids") : new JSONArray());
                body.put("notes", new JSONArray());
            }

            connection = (HttpURLConnection) new URL(endpoint).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(15_000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");

            try (OutputStream output = connection.getOutputStream()) {
                output.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }

            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) return false;
            try (InputStream response = connection.getInputStream();
                 java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = response.read(buffer)) != -1) output.write(buffer, 0, read);
                if (isDelete) return true;
                // Legacy servers cannot confirm native uploads. Keep the operation;
                // the foreground worker verifies it using the legacy download API.
                JSONObject ack = new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8));
                return Boolean.TRUE.equals(ack.opt("note_ack_v1"));
            }
        } catch (Exception ignored) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private long backoffMs(int attempt) {
        int exponent = Math.max(0, Math.min(attempt - 1, 12));
        return Math.min(60L * 60L * 1000L, 1000L * (1L << exponent));
    }
}
