package io.interai.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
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
    private final ImagePicker images;
    private final NetworkMonitor network;
    private final BridgeChunks chunks = new BridgeChunks();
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
        images = new ImagePicker(activity, web);
        network = new NetworkMonitor(activity, () -> {
            if (!disposed) web.evaluateJavascript("window.__interAINetwork?.()", null);
        });
    }

    void resumeNetwork() { if (!disposed) network.resume(); }
    void pauseNetwork() { network.pause(); }

    @JavascriptInterface public String networkStatus() { return network.status(); }

    @SuppressWarnings("deprecation")
    @JavascriptInterface public String appVersion() {
        try {
            String name = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionName;
            return name != null ? name : "";
        } catch (PackageManager.NameNotFoundException missing) { return ""; }
    }

    @JavascriptInterface public void openReleases() {
        activity.runOnUiThread(() -> {
            if (disposed) return;
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW,
                        Uri.parse("https://github.com/tian827193936/InterAI/releases/latest")));
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                Toast.makeText(activity, "未找到可用的浏览器", Toast.LENGTH_SHORT).show();
            }
        });
    }

    @JavascriptInterface public void pickImages(long requestId, int remaining) {
        activity.runOnUiThread(() -> {
            if (!disposed) images.open(requestId, remaining);
        });
    }

    void imageResult(int resultCode, Intent data) {
        if (!disposed) images.result(resultCode, data);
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
            try {
                Intent intent = activity.getPackageManager().getLaunchIntentForPackage(NetworkMonitor.TAILSCALE);
                if (intent == null) intent = new Intent(Intent.ACTION_MAIN)
                        .setClassName(NetworkMonitor.TAILSCALE, NetworkMonitor.TAILSCALE + ".MainActivity");
                activity.startActivity(intent);
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                Toast.makeText(activity, "请确认已安装并启用 Tailscale", Toast.LENGTH_LONG).show();
            }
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
        chunks.clear();
        enqueue(raw, -1);
    }

    @JavascriptInterface public void postChunk(int id, int index, int total, String chunk) {
        if (disposed) return;
        String raw = chunks.append(id, index, total, chunk);
        if (raw != null) enqueue(raw, id);
    }

    private void enqueue(String raw, int expectedId) {
        try { worker.execute(() -> process(raw, expectedId)); }
        catch (RejectedExecutionException closed) { /* Activity already gone. */ }
    }

    private void process(String raw, int expectedId) {
        if (disposed) return;
        int id = expectedId;
        try {
            JSONObject req = new JSONObject(raw);
            int requestId = req.getInt("id");
            if (expectedId != -1 && requestId != expectedId) throw new IllegalArgumentException();
            id = requestId;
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
        String json = event.toString();
        if (json.length() <= BridgeChunks.SIZE) {
            String script = "window.__interAIReceive && window.__interAIReceive(" + json + ")";
            web.post(() -> { if (!disposed) web.evaluateJavascript(script, null); });
            return;
        }
        int[] ends = BridgeChunks.eventEnds(json);
        if (ends == null) {
            if (event.has("socketId")) dispatch("socketId", event.optInt("socketId"), "type", "close", "code", 1009);
            return;
        }
        // Quote chunks off the UI thread. A single post keeps concurrent socket and RPC events separate.
        String[] scripts = new String[ends.length];
        int start = 0;
        for (int i = 0; i < ends.length; i++) {
            scripts[i] = "window.__interAIChunk?.(" + i + "," + ends.length + ","
                    + JSONObject.quote(json.substring(start, ends[i])) + ")";
            start = ends[i];
        }
        web.post(() -> {
            if (disposed) return;
            for (String script : scripts) web.evaluateJavascript(script, null);
        });
    }

    private void release() {
        if (connection != null) connection.close();
        connection = null;
        socketId = -1;
        endpoint = pin = null;
    }

    void close() {
        disposed = true;
        network.pause();
        chunks.clear();
        images.close();
        worker.execute(this::release);
        worker.shutdown();
    }
}
