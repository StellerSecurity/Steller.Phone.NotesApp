package com.stellarsecurity.backgroundnotessync;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public final class BackgroundSyncExecutionTest {
    static void check(String name, boolean passed) {
        if (!passed) throw new AssertionError(name);
        System.out.println("PASS: " + name);
    }
    static void await(CountDownLatch latch) {
        try { if (!latch.await(5, TimeUnit.SECONDS)) throw new AssertionError("Timed out"); }
        catch (InterruptedException error) { Thread.currentThread().interrupt(); throw new AssertionError(error); }
    }
    public static void main(String[] args) throws Exception {
        ExecutorService threads = Executors.newFixedThreadPool(2);
        try {
            AtomicInteger uploads = new AtomicInteger();
            AtomicBoolean pending = new AtomicBoolean(true);
            CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
            Future<Integer> first = threads.submit(() -> BackgroundSyncExecution.run(() -> false, () -> -1, () -> {
                boolean queued = pending.get();
                entered.countDown(); await(release);
                if (queued) { uploads.incrementAndGet(); pending.set(false); }
                return 1;
            }));
            await(entered);
            CountDownLatch secondStarted = new CountDownLatch(1);
            Future<Integer> second = threads.submit(() -> {
                secondStarted.countDown();
                return BackgroundSyncExecution.run(() -> false, () -> -1, () -> {
                    if (pending.get()) { uploads.incrementAndGet(); pending.set(false); }
                    return 2;
                });
            });
            await(secondStarted);
            check("second worker waits for the first acknowledgement", !second.isDone());
            release.countDown();
            check("both workers finish", first.get(5, TimeUnit.SECONDS) == 1 && second.get(5, TimeUnit.SECONDS) == 2);
            check("acknowledged operation is uploaded once", uploads.get() == 1);

            AtomicBoolean cancelled = new AtomicBoolean(false);
            CountDownLatch busy = new CountDownLatch(1), done = new CountDownLatch(1), waiting = new CountDownLatch(1);
            Future<Integer> active = threads.submit(() -> BackgroundSyncExecution.run(() -> false, () -> -1, () -> {
                busy.countDown(); await(done); return 1;
            }));
            await(busy);
            Future<Integer> cancelledWorker = threads.submit(() -> {
                waiting.countDown();
                return BackgroundSyncExecution.run(cancelled::get, () -> -1, () -> { throw new AssertionError("Cancelled work ran"); });
            });
            await(waiting); cancelled.set(true); done.countDown(); active.get(5, TimeUnit.SECONDS);
            check("cancellation while waiting prevents network work", cancelledWorker.get(5, TimeUnit.SECONDS) == -1);

            try { BackgroundSyncExecution.run(() -> false, () -> 0, () -> { throw new IllegalStateException("synthetic failure"); }); }
            catch (IllegalStateException expected) { /* Another request must still be able to proceed. */ }
            check("a failed worker releases the gate", BackgroundSyncExecution.run(() -> false, () -> 0, () -> 7) == 7);
        } finally { threads.shutdownNow(); }
    }
}
