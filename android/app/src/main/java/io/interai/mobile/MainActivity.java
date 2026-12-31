package io.interai.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

public final class MainActivity extends Activity {
    private static final String HOME = "https://app.interai.local/";
    private WebView web;
    private PhoneBridge bridge;

    @Override @SuppressLint("SetJavaScriptEnabled")
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.WHITE);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (controller != null) controller.setSystemBarsAppearance(light, light);
        }
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }
        web.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccess(false);
        settings.setBlockNetworkLoads(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return asset(req);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (HOME.equals(uri.toString())) return false;
                // External links must leave the WebView that holds the native bridge.
                if (req.isForMainFrame() && req.hasGesture() &&
                        ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
                    } catch (ActivityNotFoundException missing) {
                        Toast.makeText(MainActivity.this, "未找到浏览器", Toast.LENGTH_SHORT).show();
                    }
                }
                return true;
            }
        });
        bridge = new PhoneBridge(this, web);
        bridge.receiveNotification(getIntent());
        web.addJavascriptInterface(bridge, "InterAI");
        web.loadUrl(HOME);
    }

    private WebResourceResponse asset(WebResourceRequest req) {
        String url = req.getUrl().toString();
        String path = url.startsWith(HOME) ? url.substring(HOME.length()) : "invalid";
        if (path.isEmpty()) path = "index.html";
        if ("GET".equals(req.getMethod()) && (path.equals("index.html") || path.equals("mark.svg")
                || path.matches("assets/[A-Za-z0-9_-]+[.](js|css|svg|png)"))) {
            String mime = path.endsWith(".html") ? "text/html" : path.endsWith(".js") ? "text/javascript"
                    : path.endsWith(".css") ? "text/css" : path.endsWith(".svg") ? "image/svg+xml" : "image/png";
            try {
                InputStream data = getAssets().open(path);
                Map<String, String> headers = new HashMap<>();
                headers.put("Content-Security-Policy", "default-src 'none'; script-src 'self'; " +
                        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'");
                headers.put("Cache-Control", "no-store");
                headers.put("X-Content-Type-Options", "nosniff");
                return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, data);
            } catch (IOException missing) { /* Fall through to a local 404. */ }
        }
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null,
                new ByteArrayInputStream(new byte[0]));
    }

    private void goBack() {
        if (web == null) return;
        web.evaluateJavascript("Boolean(window.__interAIBack && window.__interAIBack())", result -> {
            if (!"true".equals(result) && !isDestroyed()) moveTaskToBack(true);
        });
    }
    @Override public void onBackPressed() { goBack(); }
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == ImagePicker.REQUEST && bridge != null) bridge.imageResult(resultCode, data);
    }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (bridge != null && bridge.receiveNotification(intent)) {
            web.evaluateJavascript("window.__interAINotification?.()", null);
        }
    }
    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(requestCode, permissions, grants);
        if (requestCode == TaskNotifications.PERMISSION && bridge != null) bridge.refreshNotifications();
    }
    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        if (bridge != null) {
            bridge.resumeNetwork();
            bridge.refreshNotifications();
        }
    }
    @Override protected void onPause() {
        if (bridge != null) bridge.pauseNetwork();
        if (web != null) web.onPause();
        super.onPause();
    }
    @Override protected void onDestroy() {
        if (bridge != null) bridge.close();
        if (web != null) {
            web.removeJavascriptInterface("InterAI");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
