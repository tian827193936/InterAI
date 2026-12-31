package io.interai.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One user-initiated selection at a time. No paths, URI grants or original metadata reach JS. */
final class ImagePicker {
    static final int REQUEST = 42;
    private static final int MAX_COUNT = 4;
    private static final int MAX_SOURCE = 20 * 1024 * 1024;
    private static final int MAX_EDGE = 2048;
    private static final int MAX_JPEG = 768 * 1024;
    private static final int CHUNK = 96 * 1024;
    private final Activity activity;
    private final WebView web;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile boolean disposed;
    private long requestId;
    private int limit;

    ImagePicker(Activity activity, WebView web) {
        this.activity = activity;
        this.web = web;
    }

    void open(long id, int remaining) {
        if (limit != 0 || remaining <= 0) {
            reply(id, "[]", limit != 0 ? "请等待上次选图完成。" : "每条消息最多添加 4 张图片。");
            return;
        }
        requestId = id;
        limit = Math.min(remaining, MAX_COUNT);
        if (Build.VERSION.SDK_INT >= 33) {
            Intent picker = new Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*");
            if (limit > 1) {
                picker.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, limit);
                if (Build.VERSION.SDK_INT >= 35) picker.putExtra(MediaStore.EXTRA_PICK_IMAGES_IN_ORDER, true);
            }
            try {
                activity.startActivityForResult(picker, REQUEST);
                return;
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                // Some Android builds only include the system document picker.
            }
        }
        Intent documents = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("image/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, limit > 1);
        try {
            activity.startActivityForResult(documents, REQUEST);
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            limit = 0;
            reply(id, "[]", "无法打开系统图片选择器。");
        }
    }

    void result(int code, Intent data) {
        if (limit == 0) return;
        if (code != Activity.RESULT_OK || data == null) {
            limit = 0;
            reply(requestId, "[]", "");
            return;
        }
        ClipData clip = data.getClipData();
        int count = clip == null ? 1 : clip.getItemCount();
        List<Uri> selection = new ArrayList<>();
        for (int i = 0; i < Math.min(count, limit); i++) {
            selection.add(clip == null ? data.getData() : clip.getItemAt(i).getUri());
        }
        String warning = count > limit ? "已选取前 " + limit + " 张图片。" : "";
        worker.execute(() -> prepare(selection, warning));
    }

    private void prepare(List<Uri> selection, String warning) {
        List<String> images = new ArrayList<>();
        for (Uri uri : selection) {
            if (disposed) return;
            try {
                images.add(encode(decode(uri)));
            } catch (IOException | RuntimeException invalid) {
                warning = "部分图片无法读取或过大，请选择 20 MB、8000 万像素以内的图片。";
            } catch (OutOfMemoryError lowMemory) {
                warning = "手机可用内存不足，请减少图片数量或选择较小的图片。";
                break;
            }
        }
        String error = warning;
        web.post(() -> {
            if (disposed) return;
            // Keep each WebView call small. The chunks contain only JPEG base64 generated here.
            web.evaluateJavascript("window.__interAIStagedImages=[]", null);
            for (String image : images) {
                web.evaluateJavascript("window.__interAIStagedImages.push('data:image/jpeg;base64,')", null);
                for (int i = 0; i < image.length(); i += CHUNK) {
                    String part = image.substring(i, Math.min(i + CHUNK, image.length()));
                    web.evaluateJavascript("window.__interAIStagedImages[window.__interAIStagedImages.length-1]+='"
                            + part + "';void 0", null);
                }
            }
            limit = 0;
            reply(requestId, "window.__interAIStagedImages", error);
        });
    }

    private void reply(long id, String images, String error) {
        web.evaluateJavascript("(images=>{delete window.__interAIStagedImages;window.__interAIImages?.("
                + id + ",images," + JSONObject.quote(error) + ")})(" + images + ")", null);
    }

    private Bitmap decode(Uri uri) throws IOException {
        if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) throw new IOException();
        ContentResolver resolver = activity.getContentResolver();
        String mime = resolver.getType(uri);
        if (mime == null || !mime.startsWith("image/")) throw new IOException();
        // Providers may stream files without reporting a size. Limit the actual bytes read, too.
        byte[] bytes;
        int length = 0;
        try (AssetFileDescriptor fd = resolver.openAssetFileDescriptor(uri, "r")) {
            if (fd == null || fd.getLength() > MAX_SOURCE) throw new IOException();
            bytes = new byte[fd.getLength() > 0 ? (int) fd.getLength() : MAX_SOURCE];
            try (InputStream in = fd.createInputStream()) {
                while (length < bytes.length) {
                    int n = in.read(bytes, length, bytes.length - length);
                    if (n < 0) break;
                    if (n == 0 || disposed) throw new IOException();
                    length += n;
                }
                if (in.read() != -1) throw new IOException();
            }
        }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, length, options);
        int w = options.outWidth, h = options.outHeight;
        if (w <= 0 || h <= 0 || (long) w * h > 80_000_000L || Math.max(w, h) > 32768) throw new IOException();
        int orientation = ExifInterface.ORIENTATION_NORMAL;
        try {
            orientation = new ExifInterface(new ByteArrayInputStream(bytes, 0, length))
                    .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        } catch (IOException ignored) { /* Formats without EXIF are still usable. */ }
        options.inJustDecodeBounds = false;
        options.inSampleSize = 1;
        while (Math.max(w, h) / options.inSampleSize >= 2 * MAX_EDGE ||
                (long) w * h / options.inSampleSize / options.inSampleSize > 6_000_000L) {
            options.inSampleSize *= 2;
        }
        Bitmap source = BitmapFactory.decodeByteArray(bytes, 0, length, options);
        if (source == null) throw new IOException();
        try {
            return orient(source, orientation);
        } finally {
            source.recycle();
        }
    }

    private static Bitmap orient(Bitmap source, int orientation) {
        int w = source.getWidth(), h = source.getHeight();
        Matrix matrix = new Matrix();
        matrix.setTranslate(-w / 2f, -h / 2f);
        switch (orientation) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: matrix.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL: matrix.postScale(1, -1); break;
            case ExifInterface.ORIENTATION_ROTATE_180: matrix.postRotate(180); break;
            case ExifInterface.ORIENTATION_ROTATE_90: matrix.postRotate(90); break;
            case ExifInterface.ORIENTATION_ROTATE_270: matrix.postRotate(270); break;
            case ExifInterface.ORIENTATION_TRANSPOSE: matrix.postRotate(90); matrix.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_TRANSVERSE: matrix.postRotate(270); matrix.postScale(-1, 1); break;
        }
        float scale = Math.min(1f, (float) MAX_EDGE / Math.max(w, h));
        boolean swap = orientation >= ExifInterface.ORIENTATION_TRANSPOSE &&
                orientation <= ExifInterface.ORIENTATION_ROTATE_270;
        int width = Math.max(1, Math.round((swap ? h : w) * scale));
        int height = Math.max(1, Math.round((swap ? w : h) * scale));
        matrix.postScale(scale, scale);
        matrix.postTranslate(width / 2f, height / 2f);
        Bitmap result = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(result);
        canvas.drawColor(Color.WHITE);
        canvas.drawBitmap(source, matrix, new Paint(Paint.FILTER_BITMAP_FLAG));
        return result;
    }

    private static String encode(Bitmap bitmap) throws IOException {
        try {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            while (true) {
                for (int quality : new int[]{90, 80, 68}) {
                    buffer.reset();
                    if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, buffer)) throw new IOException();
                    if (buffer.size() <= MAX_JPEG) return Base64.encodeToString(buffer.toByteArray(), Base64.NO_WRAP);
                }
                if (Math.max(bitmap.getWidth(), bitmap.getHeight()) <= 640) throw new IOException();
                Bitmap smaller = Bitmap.createScaledBitmap(bitmap, Math.max(1, bitmap.getWidth() * 3 / 4),
                        Math.max(1, bitmap.getHeight() * 3 / 4), true);
                bitmap.recycle();
                bitmap = smaller;
            }
        } finally {
            bitmap.recycle();
        }
    }

    void close() {
        disposed = true;
        worker.shutdownNow();
    }
}
