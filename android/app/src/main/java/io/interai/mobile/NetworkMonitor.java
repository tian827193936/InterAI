package io.interai.mobile;

import android.content.Context;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Handler;
import android.os.Looper;

import java.util.Objects;

/** Foreground-only network observations. No identifiers, addresses or SSIDs are exposed to JS. */
final class NetworkMonitor {
    static final String TAILSCALE = "com.tailscale.ipn";
    private final ConnectivityManager manager;
    private final PackageManager packages;
    private final Runnable notifyUi;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable update = this::refresh;
    private final ConnectivityManager.NetworkCallback routeChanges = new Changes();
    private final ConnectivityManager.NetworkCallback vpnChanges = new Changes();
    private boolean watchingRoute;
    private boolean watchingVpn;
    private boolean resumed;
    private Network previousRoute;
    private Network previousVpn;
    private volatile String status;

    NetworkMonitor(Context context, Runnable notifyUi) {
        manager = context.getSystemService(ConnectivityManager.class);
        packages = context.getPackageManager();
        this.notifyUi = notifyUi;
        refresh();
    }

    private final class Changes extends ConnectivityManager.NetworkCallback {
        // Android may report loss, a new route and changing VPN capabilities in quick succession.
        private void schedule() {
            if (!resumed) return;
            handler.removeCallbacks(update);
            handler.postDelayed(update, 550);
        }
        @Override public void onAvailable(Network network) { schedule(); }
        @Override public void onLost(Network network) { schedule(); }
        @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) { schedule(); }
        @Override public void onLinkPropertiesChanged(Network network, LinkProperties props) { schedule(); }
    }

    void resume() {
        if (resumed || manager == null) return;
        resumed = true;
        try {
            manager.registerDefaultNetworkCallback(routeChanges, handler);
            watchingRoute = true;
            // A split-tunnel VPN can be present alongside the system's default network.
            NetworkRequest vpn = new NetworkRequest.Builder()
                    .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                    .addTransportType(NetworkCapabilities.TRANSPORT_VPN).build();
            manager.registerNetworkCallback(vpn, vpnChanges, handler);
            watchingVpn = true;
        } catch (RuntimeException unavailable) {
            // Existing socket retries remain available on devices restricting network callbacks.
        }
        refresh();
    }

    void pause() {
        resumed = false;
        handler.removeCallbacks(update);
        if (watchingRoute) unregister(routeChanges);
        if (watchingVpn) unregister(vpnChanges);
        watchingRoute = watchingVpn = false;
    }

    private void unregister(ConnectivityManager.NetworkCallback callback) {
        try { manager.unregisterNetworkCallback(callback); }
        catch (RuntimeException ignored) { /* Already unregistered by Android. */ }
    }

    String status() { return status; }

    private static String transport(NetworkCapabilities caps) {
        if (caps == null) return "unknown";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "wifi";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return "mobile";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return "ethernet";
        return "other";
    }

    static boolean matchesTailAddress(byte[] bytes) {
        // Tailscale IPv4 and IPv6 address ranges. Another VPN can use the same address space.
        if (bytes.length == 4) return bytes[0] == 100 && (bytes[1] & 0xc0) == 0x40;
        return bytes.length == 16 && (bytes[0] & 255) == 0xfd && bytes[1] == 0x7a &&
                bytes[2] == 0x11 && bytes[3] == 0x5c && (bytes[4] & 255) == 0xa1 && (bytes[5] & 255) == 0xe0;
    }

    private boolean resemblesTailscale(Network network) {
        LinkProperties props = manager.getLinkProperties(network);
        if (props == null) return false;
        for (LinkAddress address : props.getLinkAddresses()) {
            if (matchesTailAddress(address.getAddress().getAddress())) return true;
        }
        return false;
    }

    @SuppressWarnings("deprecation")
    private String tailState(Network vpn) {
        try {
            if (!packages.getApplicationInfo(TAILSCALE, 0).enabled) return "missing";
        } catch (PackageManager.NameNotFoundException missing) { return "missing"; }
        if (vpn == null) return "off";
        return resemblesTailscale(vpn) ? "likely" : "unknown";
    }

    @SuppressWarnings("deprecation")
    private void refresh() {
        Network route = null;
        Network vpn = null;
        String type = "unknown";
        String tail = "unknown";
        try {
            if (manager != null) {
                route = manager.getActiveNetwork();
                NetworkCapabilities current = route == null ? null : manager.getNetworkCapabilities(route);
                type = route == null ? "offline" : transport(current);
                if (current != null && current.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                    vpn = route;
                } else {
                    // The snapshot includes VPNs that do not carry the default route.
                    for (Network candidate : manager.getAllNetworks()) {
                        NetworkCapabilities caps = manager.getNetworkCapabilities(candidate);
                        if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                            vpn = candidate;
                            break;
                        }
                    }
                }
                tail = tailState(vpn);
            }
        } catch (RuntimeException unavailable) { /* Report only the information available. */ }
        String next = "{\"type\":\"" + type + "\",\"vpn\":" + (vpn != null) +
                ",\"tailscale\":\"" + tail + "\"}";
        boolean changed = status != null && (!next.equals(status) || !Objects.equals(previousRoute, route)
                || !Objects.equals(previousVpn, vpn));
        previousRoute = route;
        previousVpn = vpn;
        status = next;
        if (changed && resumed) notifyUi.run();
    }
}
