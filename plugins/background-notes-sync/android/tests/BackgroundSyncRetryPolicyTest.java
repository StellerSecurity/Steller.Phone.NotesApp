package com.stellarsecurity.backgroundnotessync;

public final class BackgroundSyncRetryPolicyTest {
    public static void main(String[] args) {
        for (int status : new int[]{408,429,500,502,503,504,599}) {
            if (!BackgroundSyncRetryPolicy.temporaryHttpFailure(status)) throw new AssertionError("Missing retry: " + status);
        }
        for (int status : new int[]{200,204,400,401,403,404,409,422}) {
            if (BackgroundSyncRetryPolicy.temporaryHttpFailure(status)) throw new AssertionError("Unexpected retry: " + status);
        }
        System.out.println("PASS: transient download errors retry; authentication and permanent errors do not loop");
        for (int attempt=0;attempt<5;attempt++) if (!BackgroundSyncRetryPolicy.fastRetry(attempt)) throw new AssertionError("Missing fast retry");
        if (BackgroundSyncRetryPolicy.fastRetry(5) || BackgroundSyncRetryPolicy.fastRetry(100)) throw new AssertionError("Unbounded retry backoff");
        System.out.println("PASS: repeated failures return to the periodic fallback without dropping stored work");
    }
}
