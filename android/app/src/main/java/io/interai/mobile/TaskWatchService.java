package io.interai.mobile;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.widget.Toast;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** Temporary, read-only task status monitoring. The phone never starts or replays work here. */
public final class TaskWatchService extends Service {
    static final String STOP = "io.interai.mobile.STOP_MONITORING";
    private static final long MAX_MS = TimeUnit.HOURS.toMillis(2);
    private static final int POLL_MS = 6000;
    private static final int MAX_JOBS = 8;
    private final Map<String, Job> active = new HashMap<>();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService workers = Executors.newFixedThreadPool(3);

    private static boolean validId(String id) {
        return id != null && id.matches("[a-zA-Z0-9_-]{1,128}");
    }

    static void watch(Context context, String url, String pin, String threadId, String turnId) {
        if (!validId(threadId) || !validId(turnId) || !"enabled".equals(TaskNotifications.state(context))) return;
        // The same Codex turn may be opened over both Wi-Fi and Tailscale.
        String key = threadId + ":" + turnId;
        if (finished(context, key)) return;
        Intent intent = new Intent(context, TaskWatchService.class)
                .putExtra("key", key).putExtra("url", url).putExtra("pin", pin)
                .putExtra("thread", threadId).putExtra("turn", turnId)
                .putExtra("expires", SystemClock.elapsedRealtime() + MAX_MS);
        try {
            context.startForegroundService(intent);
        } catch (IllegalStateException | SecurityException denied) {
            Toast.makeText(context, "系统未允许后台提醒，请回到 InterAI 查看任务", Toast.LENGTH_SHORT).show();
        }
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction()) || !"enabled".equals(TaskNotifications.state(this))) {
            for (String key : active.keySet()) remember(key);
            shutdown();
            return START_NOT_STICKY;
        }
        Job job = new Job(intent);
        Job previous = active.get(job.key);
        if (job.key == null || finished(this, job.key)
                || job.expires <= SystemClock.elapsedRealtime()) {
            if (active.isEmpty()) stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (previous != null) {
            if (previous.url.equals(job.url) && previous.pin.equals(job.pin)) return START_NOT_STICKY;
            previous.close();
            active.remove(job.key);
            job.expires = previous.expires;
        }
        if (active.size() >= MAX_JOBS) {
            Toast.makeText(this, "已在跟踪 8 个任务，请在应用中查看本次结果", Toast.LENGTH_SHORT).show();
            return START_NOT_STICKY;
        }
        active.put(job.key, job);
        if (!promote()) return START_NOT_STICKY;
        poll(job);
        return START_REDELIVER_INTENT;
    }

    private boolean promote() {
        try {
            startForeground(TaskNotifications.PROGRESS_ID, TaskNotifications.progress(this, active.size()));
            return true;
        } catch (IllegalStateException | SecurityException denied) {
            shutdown();
            return false;
        }
    }

    private void poll(Job job) {
        if (active.get(job.key) != job) return;
        if (!"enabled".equals(TaskNotifications.state(this))) {
            shutdown();
            return;
        }
        if (SystemClock.elapsedRealtime() >= job.expires) {
            finish(job, "已达到提醒时限，请查看任务进度");
            return;
        }
        workers.execute(() -> {
            String state = job.check(this);
            handler.post(() -> receive(job, state));
        });
    }

    private void receive(Job job, String state) {
        if (active.get(job.key) != job) return;
        switch (state) {
            case "completed": finish(job, "Codex 任务已完成"); return;
            case "failed": finish(job, "Codex 任务执行失败"); return;
            case "interrupted": finish(job, "Codex 任务已中断"); return;
            case "revoked": finish(job, null); return;
            case "unsupported": finish(job, "请更新电脑端以使用任务提醒"); return;
            case "unavailable":
                if (++job.unavailable >= 12) {
                    finish(job, "暂时无法确认任务结果");
                    return;
                }
                break;
            case "running": job.unavailable = 0; break;
            default: break; // Network errors do not signal successful completion.
        }
        handler.postDelayed(() -> poll(job), POLL_MS);
    }

    private static boolean finished(Context context, String key) {
        return context.getSharedPreferences("task_history", MODE_PRIVATE).contains(key);
    }

    // Bound local history and deduplicate redelivered starts even after process death.
    private void remember(String key) {
        SharedPreferences history = getSharedPreferences("task_history", MODE_PRIVATE);
        int next = history.getInt("next", 0) % 64;
        String slot = "slot" + next;
        history.edit().remove(history.getString(slot, "")).putString(slot, key)
                .putBoolean(key, true).putInt("next", next + 1).apply();
    }

    private void finish(Job job, String title) {
        active.remove(job.key);
        job.close();
        if (title != null) {
            TaskNotifications.result(this, job.url, job.threadId, title);
            remember(job.key);
        }
        if (active.isEmpty()) shutdown();
        else promote();
    }

    private void cancelAll() {
        handler.removeCallbacksAndMessages(null);
        for (Job job : active.values()) job.close();
        active.clear();
    }

    private void shutdown() {
        cancelAll();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onTimeout(int startId, int type) { shutdown(); }

    @Override public void onDestroy() {
        cancelAll();
        // Let queued TLS cleanup finish even when the last notification stops the service.
        workers.shutdown();
        super.onDestroy();
    }

    private final class Job {
        final String key, url, pin, threadId, turnId;
        long expires;
        int unavailable;
        private volatile boolean closed;
        private volatile Connection connection;

        Job(Intent intent) {
            key = intent.getStringExtra("key");
            url = intent.getStringExtra("url");
            pin = intent.getStringExtra("pin");
            threadId = intent.getStringExtra("thread");
            turnId = intent.getStringExtra("turn");
            expires = intent.getLongExtra("expires", 0);
        }

        String check(Context context) {
            try {
                if (closed) return "revoked";
                if (connection == null) connection = new Connection(context, url, pin);
                if (closed) {
                    connection.close();
                    return "revoked";
                }
                return connection.taskState(threadId, turnId);
            } catch (Exception offline) { return "offline"; }
        }

        void close() {
            closed = true;
            // Evicting pooled HTTPS connections can write TLS close_notify.
            Connection current = connection;
            if (current != null) workers.execute(current::close);
        }
    }
}
