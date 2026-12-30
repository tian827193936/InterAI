package io.interai.mobile;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Collection;
import java.util.List;
import java.util.Locale;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.HttpUrl;

/** Per-gateway leaf pin. Never changes the system trust store or hostname verifier. */
final class ConnectionTls implements X509TrustManager {
    static final int CONNECT_MS = 8000;
    final HttpUrl url;
    final String pin;
    private String observed;

    ConnectionTls(String endpoint, String fingerprint) {
        url = HttpUrl.parse(endpoint);
        if (url == null || !url.isHttps() || !isPrivateIpv4(url.host())
                || !endpoint.equals("https://" + url.host() + ":" + url.port()) || url.port() == 443) {
            throw new IllegalArgumentException("请填写局域网或 Tailscale 的 InterAI HTTPS 地址和端口。");
        }
        pin = fingerprint.replace(":", "").toUpperCase(Locale.ROOT);
        if (!pin.isEmpty() && !pin.matches("[0-9A-F]{64}")) {
            throw new IllegalArgumentException("证书指纹格式错误。");
        }
    }

    private static boolean isPrivateIpv4(String host) {
        String[] parts = host.split("\\.", -1);
        if (parts.length != 4) return false;
        for (String part : parts) {
            if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return false;
        }
        int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
        return a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31)
                || (a == 100 && b >= 64 && b <= 127);
    }

    SSLSocketFactory factory() throws GeneralSecurityException {
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[] { this }, null);
        return context.getSocketFactory();
    }

    // A probe has no pin and must fail the TLS handshake before any HTTP request.
    static String probe(String endpoint) throws GeneralSecurityException, IOException {
        ConnectionTls tls = new ConnectionTls(endpoint, "");
        try (SSLSocket socket = (SSLSocket) tls.factory().createSocket()) {
            socket.setSoTimeout(CONNECT_MS);
            socket.connect(new InetSocketAddress(tls.url.host(), tls.url.port()), CONNECT_MS);
            try {
                socket.startHandshake();
            } catch (SSLException error) {
                if (tls.observed == null) throw error;
                return tls.observed;
            }
        }
        throw new SSLException("无法核对服务器证书。");
    }

    @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
            throws CertificateException {
        if (chain == null || chain.length != 1) throw new CertificateException("需要 InterAI 的自签名证书。");
        X509Certificate leaf = chain[0];
        leaf.checkValidity();
        Collection<List<?>> names = leaf.getSubjectAlternativeNames();
        boolean matchesIp = false;
        if (names != null) {
            for (List<?> entry : names) {
                if (entry.size() >= 2 && Integer.valueOf(7).equals(entry.get(0))
                        && url.host().equals(entry.get(1))) matchesIp = true;
            }
        }
        if (!matchesIp) throw new CertificateException("证书与电脑地址不符。");
        try {
            leaf.verify(leaf.getPublicKey());
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded());
            StringBuilder fingerprint = new StringBuilder(95);
            for (byte b : digest) {
                if (fingerprint.length() != 0) fingerprint.append(':');
                fingerprint.append(String.format(Locale.ROOT, "%02X", b & 255));
            }
            if (pin.isEmpty()) {
                observed = fingerprint.toString();
                throw new CertificateException("需要先核对并确认电脑证书。");
            }
            if (!pin.equals(fingerprint.toString().replace(":", ""))) {
                throw new CertificateException("电脑的证书已变化，请重新核对。");
            }
        } catch (CertificateException error) {
            throw error;
        } catch (GeneralSecurityException error) {
            throw new CertificateException("无法验证 InterAI 证书。", error);
        }
    }

    @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
            throws CertificateException {
        throw new CertificateException("不接受客户端证书。");
    }

    @Override public X509Certificate[] getAcceptedIssuers() {
        return new X509Certificate[0];
    }
}
