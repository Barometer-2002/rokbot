package dev.rokbot.nativeapp;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.Context;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.drawable.GradientDrawable;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * High-resolution chat image viewer. The official viewer (React Native route image-viewer, testIDs
 * image-viewer-cover / image-viewer-box) draws with expo-image, which decodes to the size of the view and zooms
 * the result at most about 4x: a 1100x10005 screenshot ends up 198 pixels wide and its text never becomes
 * readable. When that viewer shows an image clearly larger than the screen, a native {@link ZoomImageView}
 * covers it with the same image file at full resolution. Screen-sized images keep the official viewer.
 *
 * Nothing is inserted into the React tree: the cover is the top child of the activity's decor view. Closing it
 * sends Back to React Native, which closes the official viewer underneath; the "more" button hands the session back
 * to the official viewer and opens its own menu (Forward / Share / Save).
 */
final class ImageViewerTakeover {
    private static final String TAG = "RokBotImageViewer";
    private static final String TEST_ID_COVER = "image-viewer-cover";
    private static final String TEST_ID_BOX = "image-viewer-box";
    private static final String TEST_ID_PAGER = "image-viewer-home-clip";
    private static final String EXPO_IMAGE = "expo.modules.image.ExpoImageViewWrapper";
    private static final long MIN_SCAN_INTERVAL_MS = 120L;
    private static final long ACTIVE_OVERLAY_SCAN_INTERVAL_MS = 500L;
    private static final long TAP_IDENTITY_TTL_MS = 2500L;
    private static final long TAP_SETTLE_GRACE_MS = 320L;
    private static final long OPEN_SETTLE_GRACE_MS = 140L;
    private static final int MAX_CACHED_FILES = 16;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newFixedThreadPool(2, r -> new Thread(r, "rokbot-image-prepare"));
    private static final WeakHashMap<View, Boolean> HOOKED = new WeakHashMap<>();
    private static final WeakHashMap<Window, Boolean> HOOKED_WINDOWS = new WeakHashMap<>();
    /** Cached reflection Field lookups by class + field name. */
    private static final Map<Class<?>, Map<String, Field>> FIELD_CACHE = new ConcurrentHashMap<>();
    /** Prepared files per source key (the cache trim on the IO thread removes entries too). */
    private static final Map<String, ZoomImageView.Source> PREPARED = new ConcurrentHashMap<>();
    private static final Map<String, Boolean> FAILED = new ConcurrentHashMap<>();
    private static final Set<String> PREPARING_KEYS = ConcurrentHashMap.newKeySet();

    private static WeakReference<Activity> sActivity = new WeakReference<>(null);
    private static WeakReference<View> sSessionCover = new WeakReference<>(null);
    private static boolean sSessionHandedBack;
    private static long sSessionOpenedAt;
    private static Overlay sOverlay;
    private static CircleButton sBatchFab;
    private static String sLastBatchKey;
    private static boolean sScanScheduled;
    private static long sLastScanAt;
    private static int sTestIdKey = -1;

    private static boolean sTrackingTap;
    private static float sDownX;
    private static float sDownY;
    private static long sDownTime;
    private static String sLastTappedUri;
    private static long sLastTappedAt;
    private static boolean sTapConsumed;

    private static final Runnable SCAN = () -> {
        sScanScheduled = false;
        sLastScanAt = SystemClock.uptimeMillis();
        Activity act = sActivity.get();
        if (act != null) {
            try {
                scan(act);
            } catch (Throwable t) {
                Log.w(TAG, "scan failed: " + t);
            }
        }
    };

    private ImageViewerTakeover() {}

    static void onReactResumed(Activity activity) {
        if (activity == null || activity.getWindow() == null) return;
        sActivity = new WeakReference<>(activity);
        Window window = activity.getWindow();
        hookWindowTouch(activity, window);
        View decor = window.getDecorView();
        if (decor != null && !HOOKED.containsKey(decor)) {
            HOOKED.put(decor, Boolean.TRUE);
            ViewTreeObserver vto = decor.getViewTreeObserver();
            vto.addOnGlobalLayoutListener(() -> scheduleScan(0L));
            // Fabric mounts views without a layout pass; a drawn frame is the reliable signal.
            vto.addOnDrawListener(() -> scheduleScan(0L));
        }
        scheduleScan(0L);
    }

    static void onReactPaused(Activity activity) {
        MAIN.removeCallbacks(SCAN);
        sScanScheduled = false;
    }

    private static void scheduleScan(long delayMs) {
        if (sScanScheduled) return;
        sScanScheduled = true;
        long minInterval = sOverlay != null ? ACTIVE_OVERLAY_SCAN_INTERVAL_MS : MIN_SCAN_INTERVAL_MS;
        long since = SystemClock.uptimeMillis() - sLastScanAt;
        MAIN.postDelayed(SCAN, Math.max(delayMs, minInterval - since));
    }

    private static void hookWindowTouch(Activity activity, Window window) {
        if (window == null || HOOKED_WINDOWS.containsKey(window)) return;
        final Window.Callback orig = window.getCallback();
        if (orig == null) return;
        HOOKED_WINDOWS.put(window, Boolean.TRUE);
        try {
            Window.Callback proxy = (Window.Callback) Proxy.newProxyInstance(
                    Window.Callback.class.getClassLoader(),
                    new Class<?>[] { Window.Callback.class },
                    (p, method, args) -> {
                        if ("dispatchTouchEvent".equals(method.getName())
                                && args != null && args.length == 1 && args[0] instanceof MotionEvent) {
                            onWindowTouch(activity, (MotionEvent) args[0]);
                        }
                        try {
                            return method.invoke(orig, args);
                        } catch (InvocationTargetException e) {
                            throw e.getTargetException();
                        }
                    });
            window.setCallback(proxy);
        } catch (Throwable t) {
            Log.w(TAG, "hookWindowTouch failed: " + t);
        }
    }

    private static void onWindowTouch(Activity act, MotionEvent ev) {
        if (sOverlay != null) {
            sTrackingTap = false;
            return;
        }
        View openCover = sSessionCover.get();
        if (openCover != null && openCover.isShown()) {
            sTrackingTap = false;
            return;
        }
        int action = ev.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            sDownX = ev.getRawX();
            sDownY = ev.getRawY();
            sDownTime = ev.getEventTime();
            sTrackingTap = true;
        } else if (action == MotionEvent.ACTION_POINTER_DOWN || action == MotionEvent.ACTION_CANCEL) {
            sTrackingTap = false;
        } else if (action == MotionEvent.ACTION_MOVE && sTrackingTap) {
            int slop = ViewConfiguration.get(act).getScaledTouchSlop();
            if (Math.hypot(ev.getRawX() - sDownX, ev.getRawY() - sDownY) > slop) {
                sTrackingTap = false;
            }
        } else if (action == MotionEvent.ACTION_UP && sTrackingTap) {
            sTrackingTap = false;
            if (ev.getEventTime() - sDownTime < 600L) {
                View decor = act.getWindow() != null ? act.getWindow().getDecorView() : null;
                View hit = decor == null ? null : findExpoImageAt(decor, ev.getRawX(), ev.getRawY());
                String uri = hit == null ? null : sourceUri(hit);
                if (uri != null && !uri.isEmpty()) {
                    sLastTappedUri = uri;
                    sLastTappedAt = SystemClock.uptimeMillis();
                    sTapConsumed = false;
                }
            }
        }
    }

    private static View findExpoImageAt(View v, float rawX, float rawY) {
        if (v == null || !v.isShown() || v.getAlpha() <= 0f || v.getWidth() <= 0 || v.getHeight() <= 0) return null;
        int[] loc = new int[2];
        v.getLocationOnScreen(loc);
        boolean inside = rawX >= loc[0] && rawX < loc[0] + v.getWidth()
                && rawY >= loc[1] && rawY < loc[1] + v.getHeight();
        if (!inside) {
            if (!(v instanceof ViewGroup) || ((ViewGroup) v).getClipChildren()) return null;
        }
        if (v instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) v;
            for (int i = g.getChildCount() - 1; i >= 0; i--) {
                View hit = findExpoImageAt(g.getChildAt(i), rawX, rawY);
                if (hit != null) return hit;
            }
        }
        if (inside && EXPO_IMAGE.equals(v.getClass().getName())) return v;
        return null;
    }

    // ---- React tree -------------------------------------------------------------------------------------------

    private static void scan(Activity act) {
        View root = act.getWindow().getDecorView();
        if (sOverlay != null && (sOverlay.activity != act || !sOverlay.isAttachedToWindow())) {
            // The activity was recreated under the cover (configuration change): start over.
            sOverlay.pager.releaseAll();
            sOverlay = null;
        }
        if (sOverlay != null) {
            View cachedCover = sSessionCover.get();
            if (cachedCover != null && cachedCover.isAttachedToWindow() && cachedCover.isShown()) {
                return;
            }
        }
        View cover = findByTestId(act, root, TEST_ID_COVER);
        boolean open = cover != null && cover.isShown();
        if (!open) {
            if (sOverlay != null) dismissOverlay(false);
            dismissBatchFab();
            sSessionCover = new WeakReference<>(null);
            sSessionHandedBack = false;
            sLastBatchKey = null;
            return;
        }
        if (sSessionCover.get() != cover) {
            sSessionCover = new WeakReference<>(cover);
            sSessionHandedBack = false;
            sSessionOpenedAt = SystemClock.uptimeMillis();
            sTapConsumed = false;
            sLastBatchKey = null;
        }
        View viewer = cover.getParent() instanceof View ? (View) cover.getParent() : null;
        List<GalleryItem> galleryItems = collectGallery(act, viewer);
        if (sOverlay == null) {
            if (galleryItems.size() >= 2) {
                List<String> openGallery = urisOf(galleryItems);
                ensureBatchFab(act, (ViewGroup) root, openGallery);
            } else {
                dismissBatchFab();
                sLastBatchKey = null;
            }
        } else {
            dismissBatchFab();
        }
        if (sOverlay != null || sSessionHandedBack) return;

        View scope = viewer != null ? viewer : root;
        BoxCandidate current = currentImageCandidate(act, scope);
        String boxUri = current != null ? current.uri : null;
        List<String> gallery = urisOf(galleryItems);
        float[] centerDists = centerDistancesOf(galleryItems);

        long now = SystemClock.uptimeMillis();
        long sinceOpen = now - sSessionOpenedAt;
        String tapped = (!sTapConsumed && sLastTappedUri != null && (now - sLastTappedAt) <= TAP_IDENTITY_TTL_MS)
                ? sLastTappedUri : null;

        String targetUri;
        if (tapped != null) {
            if (boxUri != null && ImageViewerMath.sameIdentity(boxUri, tapped)) {
                targetUri = tapped;
            } else if (!gallery.isEmpty() && ImageViewerMath.resolveTargetIndex(gallery, -1, tapped, centerDists) >= 0) {
                targetUri = tapped;
            } else if (sinceOpen < TAP_SETTLE_GRACE_MS) {
                scheduleScan(60L);
                return;
            } else {
                targetUri = boxUri;
            }
        } else {
            if (boxUri == null) return;
            if (sinceOpen < OPEN_SETTLE_GRACE_MS || Math.abs(current.centerDx) > root.getWidth() * 0.2f) {
                scheduleScan(60L);
                return;
            }
            targetUri = boxUri;
        }
        if (targetUri == null) return;

        String key = ImageViewerMath.sourceKey(targetUri);
        if (FAILED.containsKey(key)) {
            sTapConsumed = true;
            return;
        }
        ZoomImageView.Source prepared = PREPARED.get(key);
        if (prepared == null) {
            if (!PREPARING_KEYS.add(key)) return;
            final Context app = act.getApplicationContext();
            IO.execute(() -> {
                ZoomImageView.Source src = prepare(app, targetUri, key);
                MAIN.post(() -> {
                    PREPARING_KEYS.remove(key);
                    if (src == null) FAILED.put(key, Boolean.TRUE);
                    else PREPARED.put(key, src);
                    scheduleScan(0L);
                });
            });
            return;
        }
        int screenW = root.getWidth(), screenH = root.getHeight();
        if (!ImageViewerMath.needsTakeover(prepared.orientedWidth(), prepared.orientedHeight(), screenW, screenH)) {
            sTapConsumed = true;
            return;
        }

        int index = gallery.isEmpty() ? -1 : ImageViewerMath.resolveTargetIndex(gallery, -1, targetUri, centerDists);
        if (index < 0 || !ImageViewerMath.sameIdentity(gallery.get(index), targetUri)) {
            gallery = new ArrayList<>(Arrays.asList(targetUri));
            index = 0;
        }
        sTapConsumed = true;
        Log.i(TAG, "take over " + prepared.width + "x" + prepared.height + " (" + (index + 1) + "/" + gallery.size() + ") "
                + (SystemClock.uptimeMillis() - sSessionOpenedAt) + "ms after the viewer opened");
        showOverlay(act, (ViewGroup) root, gallery, index, prepared);
    }

    private static final class BoxCandidate {
        final View image;
        final String uri;
        final float centerDx;

        BoxCandidate(View image, String uri, float centerDx) {
            this.image = image;
            this.uri = uri;
            this.centerDx = centerDx;
        }
    }

    private static final class GalleryItem {
        final View clickable;
        final String uri;
        final float stripX;
        final float centerDist;

        GalleryItem(View clickable, String uri, float stripX, float centerDist) {
            this.clickable = clickable;
            this.uri = uri;
            this.stripX = stripX;
            this.centerDist = centerDist;
        }
    }

    /** The page of the official pager that is on screen: the visible image-viewer-box nearest the horizontal center. */
    private static BoxCandidate currentImageCandidate(Activity act, View scope) {
        List<View> boxes = new ArrayList<>();
        collectByTestId(act, scope, TEST_ID_BOX, boxes);
        BoxCandidate best = null;
        float bestDistance = Float.MAX_VALUE;
        int[] loc = new int[2];
        int rootW = Math.max(1, scope.getRootView().getWidth());
        float cx = rootW / 2f;
        for (View box : boxes) {
            if (!box.isShown() || box.getWidth() <= 0 || box.getHeight() <= 0) continue;
            box.getLocationInWindow(loc);
            if (loc[0] + box.getWidth() <= 0 || loc[0] >= rootW) continue;
            View image = firstOfClass(box, EXPO_IMAGE);
            if (image == null) continue;
            String uri = sourceUri(image);
            if (uri == null || uri.isEmpty()) continue;
            float dx = (loc[0] + box.getWidth() / 2f) - cx;
            float absDx = Math.abs(dx);
            if (best == null || absDx < bestDistance) {
                bestDistance = absDx;
                best = new BoxCandidate(image, uri, dx);
            }
        }
        return best;
    }

    private static View currentImage(Activity act, View scope) {
        BoxCandidate c = currentImageCandidate(act, scope);
        return c != null ? c.image : null;
    }

    /** Single-pass collection of strip thumbnails, preserving true visual order (left + translationX). */
    private static List<GalleryItem> collectGallery(Activity act, View viewer) {
        List<GalleryItem> items = new ArrayList<>();
        if (viewer == null) return items;
        View pager = findByTestId(act, viewer, TEST_ID_PAGER);
        List<View> thumbs = new ArrayList<>();
        collectExpoImages(viewer, pager, thumbs);
        if (thumbs.size() < 2) return items;
        int[] loc = new int[2];
        float mid = viewer.getRootView().getWidth() / 2f;
        for (View t : thumbs) {
            if (t.getWidth() <= 0 || t.getHeight() <= 0) continue;
            String uri = sourceUri(t);
            if (uri == null || uri.isEmpty()) return Collections.emptyList();
            View clickable = t;
            while (clickable != null && !clickable.isClickable() && clickable != viewer) {
                clickable = clickable.getParent() instanceof View ? (View) clickable.getParent() : null;
            }
            View targetBtn = clickable != null && clickable != viewer ? clickable : t;
            targetBtn.getLocationInWindow(loc);
            float centerDist = Math.abs(loc[0] + targetBtn.getWidth() / 2f - mid);
            items.add(new GalleryItem(targetBtn, uri, stripOffset(t), centerDist));
        }
        items.sort((a, b) -> Float.compare(a.stripX, b.stripX));
        return items;
    }

    private static List<String> urisOf(List<GalleryItem> items) {
        List<String> out = new ArrayList<>(items.size());
        for (int i = 0; i < items.size(); i++) out.add(items.get(i).uri);
        return out;
    }

    private static float[] centerDistancesOf(List<GalleryItem> items) {
        float[] dists = new float[items.size()];
        for (int i = 0; i < items.size(); i++) dists[i] = items.get(i).centerDist;
        return dists;
    }

    /** Horizontal position inside the scrolling strip (left + translationX, independent of strip scroll). */
    private static float stripOffset(View v) {
        float x = 0f;
        View cur = v;
        while (cur != null) {
            x += cur.getLeft() + cur.getTranslationX();
            if (!(cur.getParent() instanceof View)) break;
            View parent = (View) cur.getParent();
            if (parent.getClass().getName().contains("HorizontalScrollView")) break;
            cur = parent;
        }
        return x;
    }

    private static void collectExpoImages(View v, View skip, List<View> out) {
        if (v == null || v == skip) return;
        if (EXPO_IMAGE.equals(v.getClass().getName())) {
            if (v.isShown() && v.getWidth() > 0 && v.getHeight() > 0) out.add(v);
            return;
        }
        if (v instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) v;
            for (int i = 0; i < g.getChildCount(); i++) collectExpoImages(g.getChildAt(i), skip, out);
        }
    }

    /** Clickable views in the top fifth of the official viewer (its close and more buttons). */
    private static List<View> topButtons(Activity act, View viewer) {
        List<View> out = new ArrayList<>();
        if (viewer == null) return out;
        View pager = findByTestId(act, viewer, TEST_ID_PAGER);
        collectTopClickables(viewer, pager, viewer.getRootView().getHeight() / 5, out);
        return out;
    }

    private static void collectTopClickables(View v, View skip, int maxY, List<View> out) {
        if (v == null || v == skip || !v.isShown()) return;
        if (v.isClickable() && v.getWidth() > 0) {
            int[] loc = new int[2];
            v.getLocationInWindow(loc);
            if (loc[1] + v.getHeight() <= maxY) {
                out.add(v);
                return;
            }
        }
        if (v instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) v;
            for (int i = 0; i < g.getChildCount(); i++) collectTopClickables(g.getChildAt(i), skip, maxY, out);
        }
    }

    private static View firstOfClass(View v, String className) {
        if (v == null) return null;
        if (className.equals(v.getClass().getName())) return v;
        if (v instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) v;
            for (int i = 0; i < g.getChildCount(); i++) {
                View hit = firstOfClass(g.getChildAt(i), className);
                if (hit != null) return hit;
            }
        }
        return null;
    }

    private static View findByTestId(Context ctx, View v, String id) {
        if (v == null) return null;
        if (id.equals(testIdOf(ctx, v))) return v;
        if (v instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) v;
            for (int i = 0; i < g.getChildCount(); i++) {
                View hit = findByTestId(ctx, g.getChildAt(i), id);
                if (hit != null) return hit;
            }
        }
        return null;
    }

    private static void collectByTestId(Context ctx, View v, String id, List<View> out) {
        if (v == null) return;
        if (id.equals(testIdOf(ctx, v))) out.add(v);
        if (v instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) v;
            for (int i = 0; i < g.getChildCount(); i++) collectByTestId(ctx, g.getChildAt(i), id, out);
        }
    }

    /** React Native keeps testID in the view tag R.id.react_test_id of the official package. */
    private static String testIdOf(Context ctx, View v) {
        if (sTestIdKey == -1) {
            int key = 0;
            for (String pkg : new String[] { ctx.getPackageName(), "ai.x.grok.bot", "co.anysphere.sand" }) {
                try {
                    key = ctx.getResources().getIdentifier("react_test_id", "id", pkg);
                } catch (Throwable ignored) {}
                if (key != 0) break;
            }
            sTestIdKey = key;
        }
        if (sTestIdKey == 0) return null;
        Object tag = v.getTag(sTestIdKey);
        return tag instanceof String ? (String) tag : null;
    }

    /** The largest source URI of an expo-image view (its `sources` list of SourceMap records). */
    static String sourceUri(View expoImage) {
        try {
            Object list = field(expoImage.getClass(), "sources").get(expoImage);
            if (!(list instanceof List)) return null;
            String best = null;
            double bestPixels = -1;
            for (Object item : (List<?>) list) {
                if (item == null) continue;
                Object uri = field(item.getClass(), "uri").get(item);
                if (!(uri instanceof String) || ((String) uri).isEmpty()) continue;
                double px = 0;
                try {
                    px = ((Number) field(item.getClass(), "width").get(item)).doubleValue()
                            * ((Number) field(item.getClass(), "height").get(item)).doubleValue();
                } catch (Throwable ignored) {}
                if (best == null || px > bestPixels) { best = (String) uri; bestPixels = px; }
            }
            return best;
        } catch (Throwable t) {
            return null;
        }
    }

    private static Field field(Class<?> cls, String name) throws NoSuchFieldException {
        Map<String, Field> perClass = FIELD_CACHE.get(cls);
        if (perClass == null) {
            perClass = new ConcurrentHashMap<>();
            Map<String, Field> existing = FIELD_CACHE.putIfAbsent(cls, perClass);
            if (existing != null) perClass = existing;
        }
        Field cached = perClass.get(name);
        if (cached != null) return cached;
        for (Class<?> c = cls; c != null && c != Object.class; c = c.getSuperclass()) {
            try {
                Field f = c.getDeclaredField(name);
                f.setAccessible(true);
                perClass.put(name, f);
                return f;
            } catch (NoSuchFieldException ignored) {}
        }
        throw new NoSuchFieldException(name);
    }

    // ---- Image files ------------------------------------------------------------------------------------------

    /** Writes the image behind a data:/file:/content: URI to a cache file and reads its size. Off the main thread. */
    static ZoomImageView.Source prepare(Context app, String uri, String key) {
        try {
            File file;
            int payload = ImageViewerMath.base64PayloadStart(uri);
            if (payload >= 0) {
                File dir = new File(app.getCacheDir(), "rokbot-image-viewer");
                if (!dir.isDirectory() && !dir.mkdirs()) return null;
                file = new File(dir, key + ".img");
                if (!file.isFile() || file.length() == 0) {
                    File tmp = new File(dir, key + ".part");
                    try (OutputStream out = new FileOutputStream(tmp)) {
                        ImageViewerMath.decodeBase64(uri, payload, out);
                    }
                    if (!tmp.renameTo(file)) return null;
                    trimCache(dir);
                }
            } else if (uri.startsWith("file://") || uri.startsWith("/")) {
                file = new File(uri.startsWith("/") ? uri : Uri.parse(uri).getPath());
            } else if (uri.startsWith("content://")) {
                File dir = new File(app.getCacheDir(), "rokbot-image-viewer");
                if (!dir.isDirectory() && !dir.mkdirs()) return null;
                file = new File(dir, key + ".img");
                if (!file.isFile() || file.length() == 0) {
                    try (InputStream in = app.getContentResolver().openInputStream(Uri.parse(uri));
                         OutputStream out = new FileOutputStream(file)) {
                        if (in == null) return null;
                        byte[] buf = new byte[64 * 1024];
                        for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                    }
                    trimCache(dir);
                }
            } else {
                return null; // Remote URLs: leave them to the official viewer.
            }
            if (!file.isFile()) return null;
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(file.getAbsolutePath(), o);
            if (o.outWidth <= 0 || o.outHeight <= 0) return null;
            if ("image/gif".equals(o.outMimeType)) return null; // Keep animation in the official viewer.
            int rotation = 0;
            try {
                rotation = ImageViewerMath.rotationOf(new ExifInterface(file.getAbsolutePath())
                        .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL));
            } catch (Throwable ignored) {}
            return new ZoomImageView.Source(key, file.getAbsolutePath(), o.outWidth, o.outHeight, rotation);
        } catch (Throwable t) {
            Log.w(TAG, "prepare failed: " + t);
            return null;
        }
    }

    private static void trimCache(File dir) {
        File[] files = dir.listFiles((d, name) -> name.endsWith(".img"));
        if (files == null || files.length <= MAX_CACHED_FILES) return;
        Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        for (int i = MAX_CACHED_FILES; i < files.length; i++) {
            String key = files[i].getName().replace(".img", "");
            PREPARED.remove(key);
            //noinspection ResultOfMethodCallIgnored
            files[i].delete();
        }
    }

    // ---- Overlay ----------------------------------------------------------------------------------------------

    private static void ensureBatchFab(Activity act, ViewGroup decor, List<String> gallery) {
        String batchKey = gallery.size() + ":" + gallery.get(0) + ":" + gallery.get(gallery.size() - 1);
        if (sBatchFab != null && sBatchFab.getParent() == decor) {
            if (!batchKey.equals(sLastBatchKey)) {
                sLastBatchKey = batchKey;
                final List<String> copy = new ArrayList<>(gallery);
                sBatchFab.setOnClickListener(v -> BatchImageSaver.showPicker(act, copy));
            }
            return;
        }
        dismissBatchFab();
        sLastBatchKey = batchKey;
        CircleButton fab = new CircleButton(act, CircleButton.BATCH_DOWNLOAD);
        fab.setContentDescription(Localize.t(act, "批量保存到相册", "Batch save to gallery"));
        final List<String> copy = new ArrayList<>(gallery);
        fab.setOnClickListener(v -> BatchImageSaver.showPicker(act, copy));
        int size = Math.round(44 * act.getResources().getDisplayMetrics().density);
        int margin = Math.round(18 * act.getResources().getDisplayMetrics().density);
        int top = Overlay.topInset(act) + Math.round(12 * act.getResources().getDisplayMetrics().density);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(size, size, Gravity.END | Gravity.TOP);
        lp.rightMargin = margin + size + Math.round(10 * act.getResources().getDisplayMetrics().density);
        lp.topMargin = top;
        sBatchFab = fab;
        decor.addView(fab, lp);
    }

    private static void dismissBatchFab() {
        CircleButton fab = sBatchFab;
        sBatchFab = null;
        sLastBatchKey = null;
        if (fab != null) removeFromParent(fab);
    }

    private static void showOverlay(Activity act, ViewGroup decor, List<String> gallery, int index, ZoomImageView.Source first) {
        dismissBatchFab();
        Overlay overlay = new Overlay(act, gallery, index);
        sOverlay = overlay;
        decor.addView(overlay, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        overlay.setAlpha(0f);
        overlay.animate().alpha(1f).setDuration(140).start();
        overlay.requestFocus();
        overlay.bindInitial(index, first);
    }

    private static void dismissOverlay(boolean animate) {
        final Overlay overlay = sOverlay;
        sOverlay = null;
        if (overlay == null) return;
        overlay.pager.releaseAll();
        if (!animate) {
            removeFromParent(overlay);
            return;
        }
        overlay.animate().alpha(0f).setDuration(120).withEndAction(() -> removeFromParent(overlay)).start();
    }

    private static void removeFromParent(View v) {
        if (v.getParent() instanceof ViewGroup) ((ViewGroup) v.getParent()).removeView(v);
    }

    /** Close: drop the cover and let React Native close its viewer as on Back. */
    private static void close(Activity act) {
        sSessionHandedBack = true;
        dismissOverlay(true);
        try {
            act.onBackPressed();
        } catch (Throwable t) {
            Log.w(TAG, "back failed: " + t);
        }
    }

    /**
     * More: give this viewing session back to the official viewer, on the same image, and open its own menu
     * (Forward / Share / Save need React Native).
     */
    private static void handBack(Activity act, int index, String currentUri) {
        sSessionHandedBack = true;
        dismissOverlay(false);
        View cover = sSessionCover.get();
        final View viewer = cover != null && cover.getParent() instanceof View ? (View) cover.getParent() : null;
        if (viewer == null) return;
        Runnable openMenu = () -> {
            List<View> buttons = topButtons(act, viewer);
            View more = null;
            int bestX = -1;
            int[] loc = new int[2];
            for (View b : buttons) {
                b.getLocationInWindow(loc);
                if (loc[0] > bestX) { bestX = loc[0]; more = b; }
            }
            Log.i(TAG, "hand back: " + buttons.size() + " top buttons, more at x=" + bestX);
            if (more != null && buttons.size() >= 2) tap(act, more);
        };
        Runnable selectAndOpen = () -> {
            List<GalleryItem> items = collectGallery(act, viewer);
            List<String> uris = urisOf(items);
            int targetIdx = ImageViewerMath.resolveTargetIndex(uris, index, currentUri, centerDistancesOf(items));
            if (targetIdx >= 0 && items.size() > 1) {
                final String target = uris.get(targetIdx);
                View now = currentImage(act, viewer);
                if (now != null && ImageViewerMath.sameIdentity(target, sourceUri(now))) {
                    openMenu.run();
                    return;
                }
                tap(act, items.get(targetIdx).clickable);
                // Open the menu once the official pager shows that image (its menu acts on the current one).
                final long deadline = SystemClock.uptimeMillis() + 2000;
                MAIN.postDelayed(new Runnable() {
                    @Override public void run() {
                        View cur = currentImage(act, viewer);
                        if ((cur != null && ImageViewerMath.sameIdentity(target, sourceUri(cur)))
                                || SystemClock.uptimeMillis() > deadline) {
                            MAIN.postDelayed(openMenu, 250);
                        } else {
                            MAIN.postDelayed(this, 100);
                        }
                    }
                }, 150);
            } else {
                openMenu.run();
            }
        };
        if (topButtons(act, viewer).size() >= 2) {
            selectAndOpen.run();
        } else {
            // Its controls are hidden: a tap on the image shows them again.
            View root = act.getWindow().getDecorView();
            tapAt(act, root.getWidth() / 2f, root.getHeight() / 2f);
            MAIN.postDelayed(selectAndOpen, 350);
        }
    }

    private static void tap(Activity act, View v) {
        int[] loc = new int[2];
        v.getLocationInWindow(loc);
        tapAt(act, loc[0] + v.getWidth() / 2f, loc[1] + v.getHeight() / 2f);
    }

    /** A synthetic tap delivered straight to the React content view (window coordinates). */
    private static void tapAt(Activity act, float x, float y) {
        View content = act.findViewById(android.R.id.content);
        if (content == null) return;
        int[] loc = new int[2];
        content.getLocationInWindow(loc);
        float lx = x - loc[0], ly = y - loc[1];
        long now = SystemClock.uptimeMillis();
        MotionEvent down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, lx, ly, 0);
        MotionEvent up = MotionEvent.obtain(now, now + 60, MotionEvent.ACTION_UP, lx, ly, 0);
        down.setSource(android.view.InputDevice.SOURCE_TOUCHSCREEN);
        up.setSource(android.view.InputDevice.SOURCE_TOUCHSCREEN);
        content.dispatchTouchEvent(down);
        MAIN.postDelayed(() -> {
            content.dispatchTouchEvent(up);
            down.recycle();
            up.recycle();
        }, 60);
    }

    /** Reusable 3-slot horizontal image pager: zero view reconstruction across swipes and neighbor prefetching. */
    private static final class ImagePagerView extends FrameLayout {
        final Overlay owner;
        final List<String> gallery;
        final ZoomImageView[] slots = new ZoomImageView[3];
        final int[] slotIndices = new int[] { -1, -1, -1 };
        final String[] slotUris = new String[3];
        final int touchSlop;
        final int minFlingVel;

        int currentIndex;
        float dragOffsetPx;
        boolean dragging;
        boolean animating;
        ValueAnimator settleAnimator;
        VelocityTracker velocityTracker;
        int activePointerId = MotionEvent.INVALID_POINTER_ID;
        float downX;
        float downY;
        float lastX;

        ImagePagerView(Overlay owner, List<String> gallery, int initialIndex) {
            super(owner.getContext());
            this.owner = owner;
            this.gallery = gallery;
            this.currentIndex = ImageViewerMath.clampPageIndex(initialIndex, gallery.size());
            ViewConfiguration vc = ViewConfiguration.get(owner.getContext());
            this.touchSlop = vc.getScaledTouchSlop();
            this.minFlingVel = vc.getScaledMinimumFlingVelocity();

            for (int k = 0; k < 3; k++) {
                final ZoomImageView v = new ZoomImageView(owner.getContext());
                v.setListener(new ZoomImageView.LoadListener() {
                    @Override public void onLoaded(boolean ok) {
                        if (v == slots[1]) owner.onLoaded(ok);
                    }

                    @Override public void onSingleTap() {
                        if (v == slots[1]) owner.onSingleTap();
                    }

                    @Override public void onPage(int direction) {
                        if (v == slots[1]) animateToDelta(direction);
                    }
                });
                slots[k] = v;
                addView(v, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
            }
        }

        void bindInitial(int index, ZoomImageView.Source first) {
            currentIndex = ImageViewerMath.clampPageIndex(index, gallery.size());
            dragOffsetPx = 0f;
            bindSlot(1, currentIndex, first);
            bindSlot(0, currentIndex - 1, null);
            bindSlot(2, currentIndex + 1, null);
            applyTranslations();
            prefetchNeighbors(currentIndex);
        }

        void releaseAll() {
            if (settleAnimator != null) settleAnimator.cancel();
            recycleVelocityTracker();
            for (ZoomImageView s : slots) s.release();
        }

        @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            super.onSizeChanged(w, h, oldw, oldh);
            applyTranslations();
        }

        private int slotOf(ZoomImageView view) {
            for (int k = 0; k < 3; k++) {
                if (slots[k] == view) return k;
            }
            return -1;
        }

        private void applyTranslations() {
            int w = getWidth();
            if (w <= 0) w = getResources().getDisplayMetrics().widthPixels;
            float t0 = dragOffsetPx - w;
            float t1 = dragOffsetPx;
            float t2 = dragOffsetPx + w;
            slots[0].setTranslationX(t0);
            slots[1].setTranslationX(t1);
            slots[2].setTranslationX(t2);
            slots[0].setVisibility(slotIndices[0] >= 0 && t0 + w > 0.5f ? VISIBLE : INVISIBLE);
            slots[1].setVisibility(slotIndices[1] >= 0 ? VISIBLE : INVISIBLE);
            slots[2].setVisibility(slotIndices[2] >= 0 && t2 < w - 0.5f ? VISIBLE : INVISIBLE);
        }

        private void setAllPagingActive(boolean active) {
            for (ZoomImageView s : slots) s.setPagingActive(active);
        }

        private void bindSlot(int slotPos, int targetIdx, ZoomImageView.Source prePrepared) {
            final ZoomImageView targetView = slots[slotPos];
            if (targetIdx < 0 || targetIdx >= gallery.size()) {
                slotIndices[slotPos] = -1;
                slotUris[slotPos] = null;
                targetView.setSource(null);
                targetView.setVisibility(INVISIBLE);
                return;
            }
            final String uri = gallery.get(targetIdx);
            if (slotIndices[slotPos] == targetIdx
                    && ImageViewerMath.sameIdentity(uri, slotUris[slotPos])
                    && targetView.getSource() != null) {
                targetView.setVisibility(VISIBLE);
                if (slotPos == 1 && targetView.isLoaded()) owner.onLoaded(true);
                return;
            }
            slotIndices[slotPos] = targetIdx;
            slotUris[slotPos] = uri;
            applyTranslations();

            if (prePrepared != null) {
                targetView.setSource(prePrepared);
                if (slotPos == 1 && !targetView.isLoaded()) owner.onLoadStarted();
                return;
            }
            final String key = ImageViewerMath.sourceKey(uri);
            ZoomImageView.Source known = PREPARED.get(key);
            if (known != null) {
                targetView.setSource(known);
                if (slotPos == 1 && !targetView.isLoaded()) owner.onLoadStarted();
                return;
            }
            targetView.setSource(null);
            if (slotPos == 1) owner.onLoadStarted();
            if (FAILED.containsKey(key)) {
                if (slotPos == 1) owner.onLoaded(false);
                return;
            }
            final Context app = owner.activity.getApplicationContext();
            IO.execute(() -> {
                ZoomImageView.Source src = prepare(app, uri, key);
                MAIN.post(() -> {
                    if (src != null) PREPARED.put(key, src);
                    else FAILED.put(key, Boolean.TRUE);
                    int curSlot = slotOf(targetView);
                    if (sOverlay != owner || curSlot < 0 || slotIndices[curSlot] != targetIdx
                            || !ImageViewerMath.sameIdentity(slotUris[curSlot], uri)) {
                        return;
                    }
                    if (src == null) {
                        if (curSlot == 1) owner.onLoaded(false);
                    } else {
                        targetView.setSource(src);
                    }
                });
            });
        }

        private void prefetchNeighbors(int centerIndex) {
            final int viewW = Math.max(1, getWidth() > 0 ? getWidth() : getResources().getDisplayMetrics().widthPixels);
            final int viewH = Math.max(1, getHeight() > 0 ? getHeight() : getResources().getDisplayMetrics().heightPixels);
            final Context app = owner.activity.getApplicationContext();
            for (int offset : new int[] { -1, 1, -2, 2 }) {
                int idx = centerIndex + offset;
                if (idx < 0 || idx >= gallery.size()) continue;
                final String uri = gallery.get(idx);
                final String key = ImageViewerMath.sourceKey(uri);
                ZoomImageView.Source known = PREPARED.get(key);
                if (known != null) {
                    if (Math.abs(offset) == 1) ZoomImageView.prefetchBase(known, viewW, viewH);
                    continue;
                }
                if (FAILED.containsKey(key) || !PREPARING_KEYS.add(key)) continue;
                final boolean decodeBase = Math.abs(offset) == 1;
                IO.execute(() -> {
                    ZoomImageView.Source src = prepare(app, uri, key);
                    PREPARING_KEYS.remove(key);
                    if (src != null) {
                        PREPARED.put(key, src);
                        if (decodeBase) ZoomImageView.prefetchBase(src, viewW, viewH);
                    } else {
                        FAILED.put(key, Boolean.TRUE);
                    }
                });
            }
        }

        void animateToDelta(int direction) {
            if (animating || dragging) return;
            int next = currentIndex + direction;
            if (next < 0 || next >= gallery.size()) return;
            finishDragWithAnimation(direction);
        }

        @Override public boolean onInterceptTouchEvent(MotionEvent ev) {
            if (gallery.size() <= 1) return false;
            if (animating) return true;
            if (ev.getPointerCount() > 1 || slots[1].isScaling()) {
                if (dragging) finishDragWithAnimation(0);
                return false;
            }
            switch (ev.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    activePointerId = ev.getPointerId(0);
                    downX = lastX = ev.getX();
                    downY = ev.getY();
                    dragging = false;
                    recycleVelocityTracker();
                    velocityTracker = VelocityTracker.obtain();
                    velocityTracker.addMovement(ev);
                    break;
                case MotionEvent.ACTION_MOVE: {
                    if (activePointerId == MotionEvent.INVALID_POINTER_ID) break;
                    int pIdx = ev.findPointerIndex(activePointerId);
                    if (pIdx < 0) break;
                    if (velocityTracker != null) velocityTracker.addMovement(ev);
                    float x = ev.getX(pIdx), y = ev.getY(pIdx);
                    float dx = x - downX, dy = y - downY;
                    if (Math.abs(dx) > touchSlop && Math.abs(dx) > Math.abs(dy) * 1.25f) {
                        int panDir = dx < 0 ? 1 : -1;
                        if (!slots[1].canPan(panDir)) {
                            dragging = true;
                            lastX = x;
                            setAllPagingActive(true);
                            return true;
                        }
                    }
                    break;
                }
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    dragging = false;
                    activePointerId = MotionEvent.INVALID_POINTER_ID;
                    recycleVelocityTracker();
                    break;
                default:
                    break;
            }
            return dragging;
        }

        @Override public boolean onTouchEvent(MotionEvent ev) {
            if (gallery.size() <= 1) return super.onTouchEvent(ev);
            if (velocityTracker == null) velocityTracker = VelocityTracker.obtain();
            velocityTracker.addMovement(ev);

            if (ev.getPointerCount() > 1 || slots[1].isScaling()) {
                if (dragging) finishDragWithAnimation(0);
                return false;
            }
            switch (ev.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    if (animating && settleAnimator != null) settleAnimator.cancel();
                    activePointerId = ev.getPointerId(0);
                    downX = lastX = ev.getX();
                    downY = ev.getY();
                    return true;
                case MotionEvent.ACTION_MOVE: {
                    if (activePointerId == MotionEvent.INVALID_POINTER_ID) activePointerId = ev.getPointerId(0);
                    int pIdx = ev.findPointerIndex(activePointerId);
                    if (pIdx < 0) break;
                    float x = ev.getX(pIdx);
                    if (!dragging) {
                        float dx = x - downX, dy = ev.getY(pIdx) - downY;
                        if (Math.abs(dx) > touchSlop && Math.abs(dx) > Math.abs(dy) * 1.25f) {
                            int panDir = dx < 0 ? 1 : -1;
                            if (!slots[1].canPan(panDir)) {
                                dragging = true;
                                lastX = x;
                                setAllPagingActive(true);
                            }
                        }
                    }
                    if (dragging) {
                        float step = x - lastX;
                        lastX = x;
                        float next = dragOffsetPx + step;
                        if ((currentIndex == 0 && next > 0f) || (currentIndex == gallery.size() - 1 && next < 0f)) {
                            next = dragOffsetPx + step * 0.25f;
                        }
                        dragOffsetPx = next;
                        applyTranslations();
                    }
                    return true;
                }
                case MotionEvent.ACTION_UP: {
                    if (dragging) {
                        velocityTracker.computeCurrentVelocity(1000);
                        float vx = activePointerId == MotionEvent.INVALID_POINTER_ID
                                ? 0f : velocityTracker.getXVelocity(activePointerId);
                        int w = Math.max(1, getWidth());
                        int delta = 0;
                        if (dragOffsetPx < 0f && currentIndex < gallery.size() - 1
                                && ImageViewerMath.isSwipeCommit(dragOffsetPx, vx, w, minFlingVel, touchSlop)) {
                            delta = 1;
                        } else if (dragOffsetPx > 0f && currentIndex > 0
                                && ImageViewerMath.isSwipeCommit(dragOffsetPx, vx, w, minFlingVel, touchSlop)) {
                            delta = -1;
                        }
                        finishDragWithAnimation(delta);
                    }
                    activePointerId = MotionEvent.INVALID_POINTER_ID;
                    return true;
                }
                case MotionEvent.ACTION_CANCEL:
                    if (dragging) finishDragWithAnimation(0);
                    activePointerId = MotionEvent.INVALID_POINTER_ID;
                    return true;
                default:
                    break;
            }
            return super.onTouchEvent(ev);
        }

        private void finishDragWithAnimation(final int delta) {
            dragging = false;
            recycleVelocityTracker();
            if (settleAnimator != null) settleAnimator.cancel();
            int w = Math.max(1, getWidth() > 0 ? getWidth() : getResources().getDisplayMetrics().widthPixels);
            float targetOffset = delta == 0 ? 0f : (-delta * (float) w);
            animating = true;
            setAllPagingActive(true);
            settleAnimator = ValueAnimator.ofFloat(dragOffsetPx, targetOffset);
            settleAnimator.setDuration(180);
            settleAnimator.setInterpolator(new DecelerateInterpolator());
            settleAnimator.addUpdateListener(a -> {
                dragOffsetPx = (float) a.getAnimatedValue();
                applyTranslations();
            });
            settleAnimator.addListener(new AnimatorListenerAdapter() {
                private boolean cancelled;

                @Override public void onAnimationCancel(Animator animation) {
                    cancelled = true;
                    animating = false;
                    setAllPagingActive(false);
                }

                @Override public void onAnimationEnd(Animator animation) {
                    if (cancelled) return;
                    animating = false;
                    setAllPagingActive(false);
                    if (delta != 0) {
                        commitPageRotation(delta);
                    } else {
                        dragOffsetPx = 0f;
                        applyTranslations();
                    }
                }
            });
            settleAnimator.start();
        }

        private void commitPageRotation(int delta) {
            int nextIndex = currentIndex + delta;
            if (nextIndex < 0 || nextIndex >= gallery.size()) {
                dragOffsetPx = 0f;
                applyTranslations();
                return;
            }
            ZoomImageView oldPrev = slots[0];
            ZoomImageView oldCurr = slots[1];
            ZoomImageView oldNext = slots[2];
            oldCurr.resetZoom();

            if (delta > 0) {
                slots[0] = oldCurr; slotIndices[0] = slotIndices[1]; slotUris[0] = slotUris[1];
                slots[1] = oldNext; slotIndices[1] = slotIndices[2]; slotUris[1] = slotUris[2];
                slots[2] = oldPrev; slotIndices[2] = -1; slotUris[2] = null;
                currentIndex = nextIndex;
                dragOffsetPx = 0f;
                applyTranslations();
                bindSlot(2, currentIndex + 1, null);
            } else {
                slots[2] = oldCurr; slotIndices[2] = slotIndices[1]; slotUris[2] = slotUris[1];
                slots[1] = oldPrev; slotIndices[1] = slotIndices[0]; slotUris[1] = slotUris[0];
                slots[0] = oldNext; slotIndices[0] = -1; slotUris[0] = null;
                currentIndex = nextIndex;
                dragOffsetPx = 0f;
                applyTranslations();
                bindSlot(0, currentIndex - 1, null);
            }
            if (slots[1].isLoaded()) owner.onLoaded(true);
            else owner.onLoadStarted();
            owner.onPageChanged(currentIndex);
            prefetchNeighbors(currentIndex);
        }

        private void recycleVelocityTracker() {
            if (velocityTracker != null) {
                velocityTracker.recycle();
                velocityTracker = null;
            }
        }
    }

    /** Full-screen black cover: the reusable pager and a close / counter / more bar like the official one. */
    private static final class Overlay extends FrameLayout {
        final Activity activity;
        final List<String> gallery;
        final ImagePagerView pager;
        final View chrome;
        final TextView counter;
        final ProgressBar spinner;
        final TextView error;
        int index;
        boolean chromeShown = true;

        Overlay(Activity act, List<String> gallery, int index) {
            super(act);
            this.activity = act;
            this.gallery = gallery;
            this.index = index;
            setBackgroundColor(Color.BLACK);
            setClickable(true);
            setFocusable(true);
            setFocusableInTouchMode(true);
            setTag("rokbot-image-viewer");

            pager = new ImagePagerView(this, gallery, index);
            addView(pager, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

            spinner = new ProgressBar(act);
            spinner.setIndeterminate(true);
            addView(spinner, new LayoutParams(dp(40), dp(40), Gravity.CENTER));

            error = new TextView(act);
            error.setTextColor(0xCCFFFFFF);
            error.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            error.setText(Localize.t(act, "图片无法加载", "Couldn't load this image"));
            error.setVisibility(GONE);
            addView(error, new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER));

            FrameLayout bar = new FrameLayout(act);
            int top = topInset(act) + dp(12);
            CircleButton close = new CircleButton(act, CircleButton.CLOSE);
            close.setContentDescription(Localize.t(act, "关闭", "Close"));
            close.setOnClickListener(v -> close(activity));
            LayoutParams cl = new LayoutParams(dp(44), dp(44), Gravity.START | Gravity.TOP);
            cl.leftMargin = dp(18);
            cl.topMargin = top;
            bar.addView(close, cl);

            CircleButton more = new CircleButton(act, CircleButton.MORE);
            more.setContentDescription(Localize.t(act, "更多", "More"));
            more.setOnClickListener(v -> handBack(activity, this.index, currentUri()));
            LayoutParams ml = new LayoutParams(dp(44), dp(44), Gravity.END | Gravity.TOP);
            ml.rightMargin = dp(18);
            ml.topMargin = top;
            bar.addView(more, ml);

            if (gallery.size() >= 1) {
                CircleButton batch = new CircleButton(act, CircleButton.BATCH_DOWNLOAD);
                batch.setContentDescription(Localize.t(act, "批量保存到相册", "Batch save to gallery"));
                batch.setOnClickListener(v -> BatchImageSaver.showPicker(activity, gallery));
                LayoutParams bl = new LayoutParams(dp(44), dp(44), Gravity.END | Gravity.TOP);
                bl.rightMargin = dp(18 + 44 + 10);
                bl.topMargin = top;
                bar.addView(batch, bl);
            }

            counter = new TextView(act);
            counter.setTextColor(Color.WHITE);
            counter.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            counter.setGravity(Gravity.CENTER);
            GradientDrawable pill = new GradientDrawable();
            pill.setColor(0x993A3A3C);
            pill.setCornerRadius(dp(16));
            counter.setBackground(pill);
            counter.setPadding(dp(12), dp(4), dp(12), dp(4));
            LayoutParams tl = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL | Gravity.TOP);
            tl.topMargin = top + dp(10);
            bar.addView(counter, tl);
            chrome = bar;
            addView(bar, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
            bar.setClickable(false);
        }

        String currentUri() {
            return (index >= 0 && index < gallery.size()) ? gallery.get(index) : null;
        }

        void bindInitial(int i, ZoomImageView.Source prepared) {
            onPageChanged(i);
            onLoadStarted();
            pager.bindInitial(i, prepared);
        }

        void onPageChanged(int i) {
            index = i;
            counter.setText((i + 1) + " / " + gallery.size());
            counter.setVisibility(gallery.size() > 1 ? VISIBLE : GONE);
        }

        void onLoadStarted() {
            error.setVisibility(GONE);
            spinner.setVisibility(VISIBLE);
        }

        void onLoaded(boolean ok) {
            spinner.setVisibility(GONE);
            error.setVisibility(ok ? GONE : VISIBLE);
        }

        void onSingleTap() {
            chromeShown = !chromeShown;
            chrome.animate().alpha(chromeShown ? 1f : 0f).setDuration(150).start();
            for (int i = 0; i < ((ViewGroup) chrome).getChildCount(); i++) ((ViewGroup) chrome).getChildAt(i).setEnabled(chromeShown);
        }

        @Override public boolean dispatchKeyEvent(KeyEvent event) {
            if (event.getKeyCode() == KeyEvent.KEYCODE_BACK) {
                if (event.getAction() == KeyEvent.ACTION_UP) close(activity);
                return true;
            }
            return super.dispatchKeyEvent(event);
        }

        private int dp(float v) {
            return Math.round(v * getResources().getDisplayMetrics().density);
        }

        private static int topInset(Activity act) {
            try {
                WindowInsets insets = act.getWindow().getDecorView().getRootWindowInsets();
                if (insets != null) return insets.getSystemWindowInsetTop();
            } catch (Throwable ignored) {}
            return 0;
        }
    }

    /** The official viewer's round dark buttons, drawn (no resources needed). */
    private static final class CircleButton extends View {
        static final int CLOSE = 0;
        static final int MORE = 1;
        static final int BATCH_DOWNLOAD = 2;
        private final int kind;
        private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);

        CircleButton(Context ctx, int kind) {
            super(ctx);
            this.kind = kind;
            fill.setColor(0xE63A3A3C);
            stroke.setColor(Color.WHITE);
            stroke.setStrokeCap(Paint.Cap.ROUND);
            stroke.setStrokeJoin(Paint.Join.ROUND);
            stroke.setStrokeWidth(2.2f * ctx.getResources().getDisplayMetrics().density);
            setClickable(true);
            setFocusable(true);
        }

        @Override protected void onDraw(Canvas c) {
            float w = getWidth(), h = getHeight(), r = Math.min(w, h) / 2f, cx = w / 2f, cy = h / 2f;
            c.drawCircle(cx, cy, r, fill);
            if (kind == CLOSE) {
                stroke.setStyle(Paint.Style.STROKE);
                float a = r * 0.36f;
                c.drawLine(cx - a, cy - a, cx + a, cy + a, stroke);
                c.drawLine(cx + a, cy - a, cx - a, cy + a, stroke);
            } else if (kind == BATCH_DOWNLOAD) {
                stroke.setStyle(Paint.Style.STROKE);
                float arrowTop = cy - r * 0.42f;
                float arrowMid = cy + r * 0.14f;
                float head = r * 0.24f;
                c.drawLine(cx, arrowTop, cx, arrowMid, stroke);
                c.drawLine(cx - head, arrowMid - head, cx, arrowMid, stroke);
                c.drawLine(cx + head, arrowMid - head, cx, arrowMid, stroke);
                float trayY = cy + r * 0.4f;
                c.drawLine(cx - r * 0.38f, trayY, cx + r * 0.38f, trayY, stroke);
            } else {
                float dot = r * 0.09f, gap = r * 0.34f;
                stroke.setStyle(Paint.Style.FILL);
                for (int i = -1; i <= 1; i++) c.drawCircle(cx + i * gap, cy, dot, stroke);
            }
        }

        @Override public void setPressed(boolean pressed) {
            super.setPressed(pressed);
            setAlpha(pressed ? 0.7f : 1f);
        }
    }
}
