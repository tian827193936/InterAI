package io.interai.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.IOException;
import java.net.Proxy;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Cookie;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.Utf8;

/** The packaged UI receives JSON messages only. Device credentials stay in this transport. */
public final class Connection implements AutoCloseable {
    public interface Listener {
        void message(String data);
        void closed(int code);
    }

    private static final String PREFS = "interai_devices";
    private static final String COOKIE = "__Host-InterAI";
    private static final int MAX_SEND_BYTES = 4 * 1024 * 1024 + 256 * 1024 + 1024;
    private static final MediaType JSON = MediaType.get("application/json");
    private final String origin;
    private final String pin;
    private final SharedPreferences prefs;
    private final OkHttpClient client;
    private WebSocket current;
    private volatile boolean disposed;

    public static String probe(String endpoint) throws Exception {
        return ConnectionTls.probe(endpoint);
    }

    public Connection(Context context, String endpoint, String fingerprint) throws Exception {
        ConnectionTls tls = new ConnectionTls(endpoint, fingerprint);
        if (tls.pin.isEmpty()) throw new IllegalArgumentException("请先确认电脑证书。");
        origin = endpoint;
        pin = tls.pin;
        prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        client = new OkHttpClient.Builder()
                .proxy(Proxy.NO_PROXY)
                .sslSocketFactory(tls.factory(), tls)
                .protocols(Collections.singletonList(Protocol.HTTP_1_1))
                .followRedirects(false).followSslRedirects(false)
                .retryOnConnectionFailure(false)
                .connectTimeout(ConnectionTls.CONNECT_MS, TimeUnit.MILLISECONDS)
                .readTimeout(15, TimeUnit.SECONDS).writeTimeout(15, TimeUnit.SECONDS)
                .pingInterval(20, TimeUnit.SECONDS)
                .build();
    }

    public static void forget(Context context, String endpoint) {
        SharedPreferences store = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        synchronized (store) { store.edit().remove(endpoint).apply(); }
    }

    // One record per exact origin. A new certificate cannot inherit the old pairing.
    private String token() {
        synchronized (prefs) {
            String record = prefs.getString(origin, null);
            if (record == null) return null;
            String[] fields = record.split(":", 3);
            if (fields.length != 3 || !pin.equals(fields[0])) return null;
            if (!fields[1].matches("[0-9]{1,16}") || Long.parseLong(fields[1]) <= System.currentTimeMillis()
                    || !fields[2].matches("[A-Za-z0-9_-]{43}")) {
                prefs.edit().remove(origin).apply();
                return null;
            }
            return fields[2];
        }
    }

    // A late close notification must not delete a replacement pairing.
    private void discard(String sent) {
        synchronized (prefs) {
            if (sent != null && sent.equals(token())) prefs.edit().remove(origin).apply();
        }
    }

    private void save(Response response) throws IOException {
        for (Cookie c : Cookie.parseAll(response.request().url(), response.headers())) {
            if (COOKIE.equals(c.name()) && c.hostOnly() && c.httpOnly() && c.secure()
                    && "/".equals(c.path()) && c.matches(response.request().url())
                    && c.expiresAt() > System.currentTimeMillis() && c.value().matches("[A-Za-z0-9_-]{43}")) {
                synchronized (prefs) {
                    if (disposed) throw new IOException("连接已关闭。");
                    prefs.edit().putString(origin, pin + ":" + c.expiresAt() + ":" + c.value()).apply();
                }
                return;
            }
        }
        throw new IOException("电脑未返回有效的配对凭据。");
    }

    private Request.Builder gateway(String path, String token) {
        Request.Builder req = new Request.Builder().url(origin + path)
                .header("Origin", origin).header("User-Agent", "InterAI/Android");
        if (token != null) req.header("Cookie", COOKIE + "=" + token);
        return req;
    }

    boolean paired() { return token() != null; }

    /** A fixed, authenticated read used only by the native task monitor. */
    String taskState(String threadId, String turnId) throws Exception {
        String sent = token();
        if (sent == null || disposed) return "revoked";
        byte[] payload = new JSONObject().put("threadId", threadId).put("turnId", turnId)
                .toString().getBytes(StandardCharsets.UTF_8);
        Call call = client.newCall(gateway("/api/task", sent).post(RequestBody.create(JSON, payload)).build());
        call.timeout().timeout(10, TimeUnit.SECONDS);
        try (Response response = call.execute()) {
            // A delayed response cannot apply to a replacement pairing or a forgotten computer.
            if (!sent.equals(token()) || response.code() == 401 || response.code() == 403) return "revoked";
            if (response.code() == 404 || response.code() == 400) return "unsupported";
            if (!response.isSuccessful() || response.body() == null ||
                    response.body().source().request(4097)) throw new IOException("任务状态暂时不可用");
            return new JSONObject(response.body().string()).getString("state");
        }
    }

    /** Blocking. Call only on the worker thread. */
    public String request(String method, String code) throws Exception {
        if (disposed) throw new IOException("连接已关闭。");
        String sent = token();
        Request.Builder req;
        switch (method) {
            case "info":
                req = gateway("/api/info", sent);
                break;
            case "pair":
                if (code == null || !code.matches("[0-9]{8}")) throw new IllegalArgumentException("请输入 8 位配对码。");
                byte[] payload = new JSONObject().put("code", code).toString().getBytes(StandardCharsets.UTF_8);
                // This gateway requires an exact application/json header without a charset.
                req = gateway("/api/pair", sent).post(RequestBody.create(JSON, payload));
                break;
            case "logout":
                req = gateway("/api/logout", sent).post(RequestBody.create(JSON, new byte[] {'{', '}'}));
                break;
            default:
                throw new IllegalArgumentException("不支持此操作。");
        }
        Call call = client.newCall(req.build());
        call.timeout().timeout(15, TimeUnit.SECONDS);
        try (Response response = call.execute()) {
            if (response.body() == null || response.body().contentLength() > 16_384) {
                throw new IOException("电脑返回了无效响应。");
            }
            String raw = response.body().string();
            JSONObject result = new JSONObject(raw);
            if (!response.isSuccessful()) {
                if (result.has("error")) return raw;
                throw new IOException("连接请求失败，请重试。");
            }
            if ("pair".equals(method) && result.optBoolean("ok")) save(response);
            if ("logout".equals(method) || ("info".equals(method) && !result.optBoolean("paired"))) discard(sent);
            return raw;
        }
    }

    public synchronized void open(Listener listener) {
        if (disposed) throw new IllegalStateException("连接已关闭。");
        if (current != null) current.cancel();
        current = null;
        final String sent = token();
        if (sent == null) {
            listener.closed(4001);
            return;
        }
        current = client.newWebSocket(gateway("/ws", sent).build(), new WebSocketListener() {
            @Override public void onMessage(WebSocket socket, String text) {
                synchronized (Connection.this) {
                    if (current == socket) listener.message(text);
                }
            }
            private void finish(WebSocket socket, int code) {
                synchronized (Connection.this) {
                    if (current != socket) return;
                    current = null;
                    if (code == 4001) discard(sent);
                    listener.closed(code);
                }
            }
            @Override public void onClosing(WebSocket socket, int code, String reason) {
                socket.close(1000, null);
                finish(socket, code);
            }
            @Override public void onClosed(WebSocket socket, int code, String reason) {
                finish(socket, code);
            }
            @Override public void onFailure(WebSocket socket, Throwable error, Response response) {
                finish(socket, 1006);
            }
        });
    }

    public synchronized boolean send(String data) {
        return current != null && data != null && Utf8.size(data) <= MAX_SEND_BYTES
                && current.send(data);
    }

    @Override public synchronized void close() {
        if (disposed) return;
        disposed = true;
        WebSocket socket = current;
        current = null;
        if (socket != null) socket.cancel();
        client.dispatcher().cancelAll();
        client.connectionPool().evictAll();
        client.dispatcher().executorService().shutdown();
    }
}
