package com.stellarsecurity.backgroundnotessync;

import java.net.URI;

/** Only the Notes service may receive a background request with account credentials. */
final class BackgroundSyncEndpoint {
    private static final String ORIGIN = "https://stellarprivatenotesuiappapiprod.stellarsecurity.com";
    private static final String PREFIX = "/api/v1/notescontroller/";
    private BackgroundSyncEndpoint() {}

    static boolean accepts(String endpoint, String action, boolean debug) {
        if (!"upload".equals(action) && !"sync-plan".equals(action) && !"download".equals(action)) return false;
        if ((ORIGIN + PREFIX + action).equals(endpoint)) return true;
        if (!debug || endpoint == null) return false;
        try {
            int port = URI.create(endpoint).getPort();
            if (port < 1 || port > 65535) return false;
            String local = "http://127.0.0.1:" + port;
            return (local + PREFIX + action).equals(endpoint) || (local + "/" + action).equals(endpoint);
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }
}
