package com.stellarsecurity.backgroundnotessync;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import com.whitestein.securestorage.PasswordStorageHelper;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.text.*;
import java.util.*;
import java.util.regex.*;
import java.util.concurrent.*;

/** One renewal writer for the foreground and WorkManager. Never reads account keys or notes. */
final class NativeIdentitySession {
    private static final Object RENEWAL = new Object(), COMMIT = new Object();
    private static long generation;
    private static boolean suspended;
    private static final ScheduledExecutorService DEADLINES = Executors.newSingleThreadScheduledExecutor(task -> {
        Thread thread = new Thread(task, "Notes identity deadline"); thread.setDaemon(true); return thread;
    });
    private static final String DEFAULT_URL = "https://stellarprivatenotesuiappapiprod.stellarsecurity.com/api/v2/auth/refresh";
    private static final String URL_KEY = "identity_refresh_url";
    private static final Pattern ACCESS = Pattern.compile("[1-9][0-9]{0,19}\\|[A-Za-z0-9]{40}");
    private static final Pattern REFRESH = Pattern.compile("[a-f0-9]{32}\\.[A-Za-z0-9_-]{43}");
    private static final Pattern ISO = Pattern.compile("(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2})(?:\\.(\\d{1,3}))?(Z|[+-]\\d{2}:?\\d{2})");
    static void suspend() { synchronized (COMMIT) { generation++; suspended = true; } }
    static void resume() { synchronized (COMMIT) { generation++; suspended = false; } }
    static boolean allowed() { synchronized (COMMIT) { return !suspended; } }
    static void configure(Context context, String endpoint) throws Exception {
        URI uri = new URI(endpoint);
        boolean production = DEFAULT_URL.equals(endpoint);
        boolean debug = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        boolean loopback = debug && "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost())
            && "/api/v2/auth/refresh".equals(uri.getPath()) && uri.getRawQuery() == null && uri.getRawFragment() == null && uri.getRawUserInfo() == null;
        if (!production && !loopback) throw new IllegalArgumentException("Invalid identity endpoint");
        context.getSharedPreferences(BackgroundNotesSyncStore.PREFS, Context.MODE_PRIVATE).edit().putString(URL_KEY, endpoint).apply();
    }
    private static String get(PasswordStorageHelper store, String name) {
        byte[] bytes = store.getData(name);
        return bytes == null ? null : new String(bytes, StandardCharsets.UTF_8);
    }
    private static void set(PasswordStorageHelper store, String name, String value) {
        store.setData(name, value.getBytes(StandardCharsets.UTF_8));
        if (!value.equals(get(store, name))) throw new IllegalStateException("Identity persistence unavailable");
    }
    static long time(String value) {
        Matcher match = ISO.matcher(value);
        if (!match.matches()) return -1;
        String fraction = match.group(2) == null ? "000" : (match.group(2) + "00").substring(0, 3);
        String zone = "Z".equals(match.group(3)) ? "+0000" : match.group(3).replace(":", "");
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSZ", Locale.US);
        format.setLenient(false);
        ParsePosition position = new ParsePosition(0);
        String normalized = match.group(1) + "." + fraction + zone;
        Date date = format.parse(normalized, position);
        return date != null && position.getIndex() == normalized.length() ? date.getTime() : -1;
    }
    private static String id(String token) { return token.split("\\|", 2)[0]; }
    private static boolean current(PasswordStorageHelper store, long stamp, String raw, String token, String owner) {
        return !suspended && stamp == generation && Objects.equals(raw, get(store, "ssIdentitySession"))
            && Objects.equals(token, get(store, "ssToken")) && Objects.equals(owner, get(store, "ssUser"))
            && "2".equals(get(store, "ssAuthVersion"));
    }
    static boolean retryable(Context context) {
        try {
            synchronized (COMMIT) {
                if (suspended) return false;
                PasswordStorageHelper store = new PasswordStorageHelper(context);
                if (!"2".equals(get(store, "ssAuthVersion")) || get(store, "ssToken") == null) return false;
                JSONObject meta = new JSONObject(get(store, "ssIdentitySession"));
                return !meta.optBoolean("refreshRejected") && REFRESH.matcher(meta.optString("refreshToken")).matches()
                    && time(meta.optString("refreshExpiresAt")) > System.currentTimeMillis();
            }
        } catch (Exception ignored) { return false; }
    }
    static String ensure(Context context) {
        synchronized (RENEWAL) {
            try { return renew(context); } catch (Exception ignored) { return null; }
        }
    }
    private static String renew(Context context) throws Exception {
        if (!allowed()) return null;
        PasswordStorageHelper store = new PasswordStorageHelper(context);
        String token = get(store, "ssToken");
        if (!"2".equals(get(store, "ssAuthVersion"))) return token;
        String raw = get(store, "ssIdentitySession"), ownerRaw = get(store, "ssUser");
        if (token == null || raw == null || ownerRaw == null) return null;
        JSONObject session = new JSONObject(raw), owner = new JSONObject(ownerRaw);
        if (!(session.opt("accountId") instanceof String) || !(session.opt("email") instanceof String)
            || !session.optString("accountId").matches("[1-9][0-9]{0,19}") || !(owner.opt("email") instanceof String)
            || !String.valueOf(owner.opt("id")).equals(session.optString("accountId"))
            || !owner.optString("email").trim().toLowerCase(Locale.ROOT).equals(session.optString("email").trim().toLowerCase(Locale.ROOT))) return null;
        long stamp;
        synchronized (COMMIT) {
            stamp = generation;
            if (!current(store, stamp, raw, token, ownerRaw)) return null;
            String repair = session.optString("accessToken");
            if (ACCESS.matcher(repair).matches() && session.optString("tokenId").equals(id(repair))
                && session.optString("previousTokenId").equals(id(token)) && !token.equals(repair)) {
                set(store, "ssToken", repair); token = repair;
            }
        }
        long expires = time(session.optString("expiresAt"));
        if (!session.optString("tokenId").equals(id(token)) || expires < 0) return null;
        long now = System.currentTimeMillis();
        if (expires > now + 60000) return token;
        if (session.optBoolean("refreshRejected")) return null;
        if (!REFRESH.matcher(session.optString("refreshToken")).matches() || time(session.optString("refreshExpiresAt")) <= now) return expires > now ? token : null;
        synchronized (COMMIT) {
            if (!current(store, stamp, raw, token, ownerRaw)) return null;
            if (!session.optString("refreshRequestId").matches("[a-f0-9]{32}")) {
                byte[] bytes = new byte[16]; new SecureRandom().nextBytes(bytes);
                StringBuilder request = new StringBuilder();
                for (byte value : bytes) request.append(String.format(Locale.US, "%02x", value & 255));
                session.put("refreshRequestId", request.toString()); raw = session.toString();
                set(store, "ssIdentitySession", raw);
            }
        }
        HttpURLConnection connection = null;
        ScheduledFuture<?> deadline = null;
        try {
            String endpoint = context.getSharedPreferences(BackgroundNotesSyncStore.PREFS, Context.MODE_PRIVATE).getString(URL_KEY, DEFAULT_URL);
            configure(context, endpoint); // Revalidate stored configuration before sending a credential.
            connection = (HttpURLConnection) new URL(endpoint).openConnection();
            HttpURLConnection request = connection;
            deadline = DEADLINES.schedule(request::disconnect, 15, TimeUnit.SECONDS);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("POST"); connection.setConnectTimeout(15000); connection.setReadTimeout(15000);
            connection.setDoOutput(true); connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            JSONObject body = new JSONObject().put("refreshToken", session.getString("refreshToken")).put("requestId", session.getString("refreshRequestId"));
            try (OutputStream output = connection.getOutputStream()) { output.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            int status = connection.getResponseCode();
            if (status == 401) {
                synchronized (COMMIT) { if (current(store, stamp, raw, token, ownerRaw)) set(store, "ssIdentitySession", session.put("refreshRejected", true).toString()); }
                return null;
            }
            if (status < 200 || status >= 300) {
                synchronized (COMMIT) { return current(store,stamp,raw,token,ownerRaw) && expires > System.currentTimeMillis() ? token : null; }
            }
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            try (InputStream input = connection.getInputStream()) {
                byte[] buffer = new byte[4096]; int count;
                while ((count = input.read(buffer)) != -1) { if (bytes.size() + count > 1048576) throw new IOException("Identity response too large"); bytes.write(buffer,0,count); }
            }
            JSONObject next = new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
            now = System.currentTimeMillis();
            if (!session.getString("accountId").equals(next.opt("accountId")) || !ACCESS.matcher(next.optString("token")).matches()
                || !REFRESH.matcher(next.optString("refreshToken")).matches() || time(next.optString("expiresAt")) <= now
                || time(next.optString("expiresAt")) > now + 17 * 60000L || time(next.optString("refreshExpiresAt")) <= now
                || time(next.optString("refreshExpiresAt")) > now + 31 * 86400000L) throw new IOException("Invalid identity response");
            String nextToken = next.getString("token");
            JSONObject saved = new JSONObject().put("accountId", session.getString("accountId")).put("email", session.getString("email"))
                .put("tokenId",id(nextToken)).put("accessToken",nextToken).put("previousTokenId",id(token))
                .put("expiresAt",next.getString("expiresAt")).put("refreshToken",next.getString("refreshToken"))
                .put("refreshExpiresAt",next.getString("refreshExpiresAt"));
            if (session.has("keyEnvelope")) saved.put("keyEnvelope",session.get("keyEnvelope"));
            synchronized (COMMIT) {
                if (!current(store, stamp, raw, token, ownerRaw)) return null;
                set(store,"ssIdentitySession",saved.toString()); set(store,"ssToken",nextToken);
            }
            return nextToken;
        } catch (Exception ignored) {
            synchronized (COMMIT) { return current(store,stamp,raw,token,ownerRaw) && expires > System.currentTimeMillis() ? token : null; }
        } finally {
            if (deadline != null) deadline.cancel(false);
            if (connection != null) connection.disconnect();
        }
    }
}
