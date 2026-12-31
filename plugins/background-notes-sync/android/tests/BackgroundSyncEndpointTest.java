package com.stellarsecurity.backgroundnotessync;

public final class BackgroundSyncEndpointTest {
    public static void main(String[] args) {
        String origin = "https://stellarprivatenotesuiappapiprod.stellarsecurity.com";
        String prefix = "/api/v1/notescontroller/";
        for (String action : new String[]{"download", "upload", "sync-plan"}) {
            String full = origin + prefix + action;
            if (!BackgroundSyncEndpoint.accepts(full, action, false)) throw new AssertionError(action);
            for (String invalid : new String[]{null, "", full + "?x", full + "#x", origin + ".invalid" + prefix + action,
                    full.replace("https:", "http:"), origin + prefix + "other", "http://localhost:5000/" + action}) {
                if (BackgroundSyncEndpoint.accepts(invalid, action, true)) throw new AssertionError("Unexpected destination");
            }
            String local = "http://127.0.0.1:24482" + prefix + action;
            if (BackgroundSyncEndpoint.accepts(local, action, false) || !BackgroundSyncEndpoint.accepts(local, action, true)) {
                throw new AssertionError("Only debug builds may use the local fixture");
            }
            System.out.println("PASS: verified " + action + " destination and isolated test endpoint");
        }
    }
}
