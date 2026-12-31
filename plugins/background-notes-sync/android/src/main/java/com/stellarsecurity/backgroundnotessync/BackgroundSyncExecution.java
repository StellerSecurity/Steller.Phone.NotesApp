package com.stellarsecurity.backgroundnotessync;

/** Serializes periodic and immediate workers within this app process. */
final class BackgroundSyncExecution {
    private BackgroundSyncExecution() {}
    interface Check { boolean isStopped(); }
    interface Task<T> { T run(); }

    static synchronized <T> T run(Check stopped, Task<T> skipped, Task<T> work) {
        // A request may be cancelled while waiting for the current worker.
        return stopped.isStopped() ? skipped.run() : work.run();
    }
}
