package com.stellarsecurity.backgroundnotessync;

final class BackgroundSyncRetryPolicy {
    private BackgroundSyncRetryPolicy() {}
    static boolean temporaryHttpFailure(int status) {
        return status == 408 || status == 429 || status >= 500 && status <= 599;
    }
    static boolean fastRetry(int attempt) { return attempt >= 0 && attempt < 5; }
}
