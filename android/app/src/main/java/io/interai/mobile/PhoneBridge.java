package io.interai.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLException;

/** Exposed only to the APK's bundled UI. No arbitrary HTTP requests or Android intents. */
public final class PhoneBridge {
    private final Activity activity;
    private final WebView web;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicReference<String> notification = new AtomicReference<>("");
    private volatile boolean disposed;
    private Connection connection;
    private String endpoint;
    private String pin;
    private int socketId = -1;

    PhoneBridge(Activity activity, WebView web) {
        this.activity = activity;
        this.web = web;
    }

    @JavascriptInterface public String defaults() {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                activity.getAssets().open("computers.json"), StandardCharsets.UTF_8))) {
            return reader.readLine();
        } catch (Exception error) { return "[]"; }
    }

    @JavascriptInterface public void openTailscale() {
        activity.runOnUiThread(() -> {
            if (disposed) return;
            Intent intent = activity.getPackageManager().getLaunchIntentForPackage("com.tailscale.ipn");
            if (intent != null) {
                try {
                    activity.startActivity(intent);
                    return;
                } catch (ActivityNotFoundException | SecurityException ignored) {
                    // The package may have been disabled or removed.
                }
            }
            Toast.makeText(activity, "请确认已安装并启用 Tailscale", Toast.LENGTH_LONG).show();
        });
    }

    boolean receiveNotification(Intent intent) {
        String destination = TaskNotifications.consume(activity, intent);
        if (destination.isEmpty()) return false;
        notification.set(destination);
        return true;
    }

    void refreshNotifications() {
        if (!disposed) web.evaluateJavascript("window.__interAINotifications?.()", null);
    }

    @JavascriptInterface public String takeNotification() {
        return notification.getAndSet("");
    }

    @JavascriptInterface public String notifications() {
        return TaskNotifications.state(activity);
    }

    @JavascriptInterface public void setNotifications(boolean enabled) {
        activity.runOnUiThread(() -> {
            if (disposed) return;
            TaskNotifications.setEnabled(activity, enabled);
            refreshNotifications();
        });
    }

    @JavascriptInterface public void watchTask(String url, String fingerprint, String threadId, String turnId) {
        if (disposed) return;
        try {
            worker.execute(() -> {
                if (disposed || connection == null || !endpoint.equals(url)
                        || !pin.equals(fingerprint) || !connection.paired()) return;
                activity.runOnUiThread(() -> {
                    if (!disposed) TaskWatchService.watch(activity, url, fingerprint, threadId, turnId);
                });
            });
        } catch (RejectedExecutionException closed) { /* Activity already gone. */ }
    }

    @JavascriptInterface public void postMessage(String raw) {
        if (disposed || raw == null || raw.length() > 400_000) return;
        try { worker.execute(() -> process(raw)); }
        catch (RejectedExecutionException closed) { /* Activity already gone. */ }
    }

    private void process(String raw) {
        if (disposed) return;
        int id = -1;
        try {
            JSONObject req = new JSONObject(raw);
            id = req.getInt("id");
            String method = req.getString("method");
            String url = req.getString("url");
            String fingerprint = req.optString("fingerprint");
            int sid = req.optInt("socketId", -1);
            JSONObject result = new JSONObject();
            switch (method) {
                case "probe":
                    result.put("fingerprint", Connection.probe(url));
                    break;
                case "forget":
                    if (url.equals(endpoint)) release();
                    Connection.forget(activity, url);
                    break;
                case "close":
                    if (sid == socketId && url.equals(endpoint)) release();
                    break;
                case "send":
                    if (connection == null || sid != socketId || !url.equals(endpoint)
                            || !fingerprint.equals(pin) || !connection.send(req.getString("data"))) {
                        throw new IllegalStateException();
                    }
                    break;
                case "open":
                    if (sid < 0) throw new IllegalArgumentException();
                    ensure(url, fingerprint);
                    socketId = sid;
                    connection.open(new Connection.Listener() {
                        public void message(String data) {
                            dispatch("socketId", sid, "type", "message", "data", data);
                        }
                        public void closed(int code) {
                            dispatch("socketId", sid, "type", "close", "code", code);
                        }
                    });
                    break;
                case "pair":
                case "info":
                case "logout":
                    ensure(url, fingerprint);
                    result = new JSONObject(connection.request(method, req.optString("code")));
                    if ("logout".equals(method)) release();
                    break;
                default: throw new IllegalArgumentException();
            }
            dispatch("id", id, "result", result);
        } catch (SSLException changed) {
            dispatch("id", id, "error", "CERT_CHANGED");
        } catch (Exception unavailable) {
            dispatch("id", id, "error", "电脑暂时无法连接，请检查网络和 InterAI 服务。");
        }
    }

    private void ensure(String url, String fingerprint) throws Exception {
        if (connection != null && url.equals(endpoint) && fingerprint.equals(pin)) return;
        release();
        connection = new Connection(activity, url, fingerprint);
        endpoint = url;
        pin = fingerprint;
    }

    private void dispatch(Object... fields) {
        if (disposed) return;
        JSONObject event = new JSONObject();
        try {
            for (int i = 0; i < fields.length; i += 2) event.put((String)fields[i], fields[i+1]);
        } catch (JSONException invalid) { return; }
        String script = "window.__interAIReceive && window.__interAIReceive(" + event + ")";
        web.post(() -> { if (!disposed) web.evaluateJavascript(script, null); });
    }

    private void release() {
        if (connection != null) connection.close();
        connection = null;
        socketId = -1;
        endpoint = pin = null;
    }

    void close() {
        disposed = true;
        worker.execute(this::release);
        worker.shutdown();
    }
}
