package io.interai.mobile;

import java.util.Arrays;

/** UTF-16 units, matching the bundled UI's String.length and slice(). */
final class BridgeChunks {
    static final int SIZE = 64 * 1024;
    private static final int MAX_REQUEST = 80;
    private static final int MAX_EVENT = 512;
    private int requestId;
    private int count;
    private StringBuilder pending;

    // JS posts all parts of a request synchronously. Never mix two requests or keep a bad prefix.
    synchronized String append(int id, int index, int total, String part) {
        if (id <= 0 || total < 1 || total > MAX_REQUEST || index < 0 || index >= total ||
                part == null || part.isEmpty() || part.length() > SIZE ||
                (index < total - 1 && part.length() != SIZE)) {
            pending = null;
            return null;
        }
        if (index == 0) {
            requestId = id;
            count = total;
            pending = new StringBuilder(total * SIZE);
        }
        if (pending == null || id != requestId || total != count || pending.length() != index * SIZE) {
            pending = null;
            return null;
        }
        pending.append(part);
        if (index + 1 < total) return null;
        String result = pending.toString();
        pending = null;
        return result;
    }

    synchronized void clear() { pending = null; }

    // Each script is encoded independently by WebView, so never divide a surrogate pair.
    static int[] eventEnds(String json) {
        int[] ends = new int[MAX_EVENT];
        int count = 0;
        for (int offset = 0; offset < json.length();) {
            if (count == MAX_EVENT) return null;
            int end = Math.min(json.length(), offset + SIZE);
            if (end < json.length() && Character.isSurrogatePair(json.charAt(end - 1), json.charAt(end))) end--;
            ends[count++] = end;
            offset = end;
        }
        return Arrays.copyOf(ends, count);
    }
}
