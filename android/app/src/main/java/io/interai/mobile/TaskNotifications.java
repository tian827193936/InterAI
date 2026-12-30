package io.interai.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.UUID;

/** Notification opt-in, private click destinations and generic lock-screen content. */
final class TaskNotifications {
    static final int PERMISSION = 41;
    static final int PROGRESS_ID = 1;
    private static final String RESULTS = "task_results";
    private static final String PROGRESS = "task_sync";
    private static final String CLICK = "io.interai.mobile.RESULT.";
    private static final int MAX_RESULTS = 32;

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("task_notifications", Context.MODE_PRIVATE);
    }

    private static NotificationManager manager(Context context) {
        return context.getSystemService(NotificationManager.class);
    }

    static String state(Context context) {
        if (!prefs(context).getBoolean("enabled", false)) return "disabled";
        NotificationManager manager = manager(context);
        NotificationChannel channel = manager.getNotificationChannel(RESULTS);
        if (!manager.areNotificationsEnabled() ||
                (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) ||
                (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED)) return "blocked";
        return "enabled";
    }

    static void setEnabled(Activity activity, boolean enabled) {
        boolean blocked = "blocked".equals(state(activity));
        prefs(activity).edit().putBoolean("enabled", enabled).apply();
        if (!enabled) {
            activity.stopService(new Intent(activity, TaskWatchService.class));
            manager(activity).cancelAll();
            prefs(activity).edit().clear().apply();
            return;
        }
        manager(activity).createNotificationChannel(new NotificationChannel(
                RESULTS, "任务结果", NotificationManager.IMPORTANCE_DEFAULT));
        manager(activity).createNotificationChannel(new NotificationChannel(
                PROGRESS, "正在等待任务结果", NotificationManager.IMPORTANCE_LOW));
        try {
            if (!blocked && Build.VERSION.SDK_INT >= 33 &&
                    activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                            != PackageManager.PERMISSION_GRANTED) {
                activity.requestPermissions(new String[]{ Manifest.permission.POST_NOTIFICATIONS }, PERMISSION);
            } else if ("blocked".equals(state(activity))) {
                activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
            }
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            Toast.makeText(activity, "请在系统设置中允许 InterAI 通知", Toast.LENGTH_SHORT).show();
        }
    }

    private static Notification.Builder builder(Context context, String channel) {
        return new Notification.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_notify)
                .setColor(0xff375fd9)
                .setVisibility(Notification.VISIBILITY_PRIVATE);
    }

    static Notification progress(Context context, int count) {
        PendingIntent open = PendingIntent.getActivity(context, 0, new Intent(context, MainActivity.class),
                PendingIntent.FLAG_IMMUTABLE);
        PendingIntent cancel = PendingIntent.getService(context, 0,
                new Intent(context, TaskWatchService.class).setAction(TaskWatchService.STOP),
                PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder notification = builder(context, PROGRESS)
                .setContentTitle("正在等待任务结果")
                .setContentText("跟踪 " + count + " 个任务，停止提醒不会中断电脑任务。")
                .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false)
                .addAction(new Notification.Action.Builder(null, "停止本次提醒", cancel).build());
        if (Build.VERSION.SDK_INT >= 31) {
            notification.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return notification.build();
    }

    static void result(Context context, String url, String threadId, String title) {
        if (!"enabled".equals(state(context))) return;
        // Never interpret a URL or thread ID supplied by an external launcher intent.
        // PendingIntents contain only a one-use random action. Cap undismissed routes.
        SharedPreferences store = prefs(context);
        int slot = store.getInt("next", 0) % MAX_RESULTS;
        String action = CLICK + UUID.randomUUID();
        String route;
        try {
            route = new JSONObject().put("url", url).put("threadId", threadId).toString();
        } catch (JSONException invalid) { return; }
        String key = "slot" + slot;
        String previous = store.getString(key, "");
        store.edit().remove(previous).putString(key, action).putString(action, route)
                .putInt("next", slot + 1).apply();
        Intent target = new Intent(context, MainActivity.class).setAction(action)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent click = PendingIntent.getActivity(context, slot, target,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
        Notification notification = builder(context, RESULTS)
                .setContentTitle(title).setContentText("点按返回 InterAI 查看会话")
                .setContentIntent(click).setAutoCancel(true).build();
        try {
            manager(context).notify(100 + slot, notification);
        } catch (SecurityException denied) { /* Permission was withdrawn during delivery. */ }
    }

    static String consume(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null || !action.startsWith(CLICK) || action.length() != CLICK.length() + 36) return "";
        SharedPreferences store = prefs(context);
        String target = store.getString(action, "");
        if (!target.isEmpty()) store.edit().remove(action).apply();
        return target;
    }
}
