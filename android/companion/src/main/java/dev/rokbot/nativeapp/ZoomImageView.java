package dev.rokbot.nativeapp;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapRegionDecoder;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.LruCache;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.ViewParent;
import android.view.animation.DecelerateInterpolator;
import android.widget.OverScroller;

import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Zoomable image that never decodes more than the screen needs: a subsampled base layer cached in an
 * {@link LruCache} plus lazy {@link BitmapRegionDecoder} tiles at the sample size of the current zoom.
 * Zooming transforms the view via {@link Matrix} without rebuilding bitmaps or requesting layout, and
 * region-tile decodes pause while a pinch, zoom animation, fling, or page swipe is active.
 */
final class ZoomImageView extends View {
    private static final String TAG = "RokBotImageViewer";

    interface Listener {
        void onSingleTap();
        /** A horizontal fling at the edge of the image: -1 previous, +1 next. */
        void onPage(int direction);
    }

    /** A prepared image file: its path, raw size and EXIF rotation. */
    static final class Source {
        final String key;
        final String path;
        final int width;
        final int height;
        final int rotation;

        Source(String key, String path, int width, int height, int rotation) {
            this.key = key;
            this.path = path;
            this.width = width;
            this.height = height;
            this.rotation = rotation;
        }

        int orientedWidth() { return rotation % 180 == 0 ? width : height; }
        int orientedHeight() { return rotation % 180 == 0 ? height : width; }
    }

    private static final ExecutorService BASE_DECODER = Executors.newFixedThreadPool(2, r -> {
        Thread t = new Thread(r, "rokbot-image-base");
        t.setPriority(Thread.NORM_PRIORITY);
        return t;
    });
    private static final ExecutorService TILE_DECODER = Executors.newFixedThreadPool(2, r -> {
        Thread t = new Thread(r, "rokbot-image-tiles");
        t.setPriority(Thread.NORM_PRIORITY - 1);
        return t;
    });

    private static final LruCache<String, Bitmap> BASE_CACHE = new LruCache<String, Bitmap>(
            (int) Math.min(48L * 1024 * 1024, Runtime.getRuntime().maxMemory() / 8)) {
        @Override protected int sizeOf(String key, Bitmap value) { return value.getByteCount(); }
    };
    private static final LruCache<String, Bitmap> TILES = new LruCache<String, Bitmap>(
            (int) Math.min(64L * 1024 * 1024, Runtime.getRuntime().maxMemory() / 6)) {
        @Override protected int sizeOf(String key, Bitmap value) { return value.getByteCount(); }
    };
    private static final Set<String> PREFETCHING = ConcurrentHashMap.newKeySet();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final Matrix orient = new Matrix();
    private final Matrix drawMatrix = new Matrix();
    private final Matrix fullMatrix = new Matrix();
    private final Matrix inverse = new Matrix();
    private final RectF visibleRect = new RectF();
    private final RectF tileDstRect = new RectF();
    private final StringBuilder tileKeyBuf = new StringBuilder(64);
    private final ScaleGestureDetector scaleDetector;
    private final GestureDetector gestureDetector;
    private final OverScroller scroller;
    private final Set<String> pending = ConcurrentHashMap.newKeySet();
    private final Object decoderLock = new Object();
    private final AtomicInteger generation = new AtomicInteger();

    private Listener listener;
    private Source source;
    private BitmapRegionDecoder decoder;
    private boolean decoderOpening;
    private Bitmap base;
    private int baseSample = 1;
    private volatile float scale = 1f;
    private float minScale = 1f;
    private float maxScale = 4f;
    private float initialScale = 1f;
    private float transX;
    private float transY;
    private volatile float visLeft;
    private volatile float visTop;
    private volatile float visRight;
    private volatile float visBottom;
    private boolean laidOut;
    private int laidOutW;
    private int laidOutH;
    private boolean edgeAtDownLeft;
    private boolean edgeAtDownRight;
    private boolean scaling;
    private boolean zoomAnimating;
    private boolean flinging;
    private boolean pagingActive;
    private ValueAnimator zoomAnimator;

    ZoomImageView(Context context) {
        super(context);
        scroller = new OverScroller(context);
        scaleDetector = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override public boolean onScaleBegin(ScaleGestureDetector d) {
                scaling = true;
                ViewParent p = getParent();
                if (p != null) p.requestDisallowInterceptTouchEvent(true);
                return true;
            }

            @Override public boolean onScale(ScaleGestureDetector d) {
                zoomTo(scale * d.getScaleFactor(), d.getFocusX(), d.getFocusY());
                return true;
            }

            @Override public void onScaleEnd(ScaleGestureDetector d) {
                scaling = false;
                scheduleTileSettle();
            }
        });
        scaleDetector.setQuickScaleEnabled(true);
        gestureDetector = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onDown(MotionEvent e) {
                scroller.forceFinished(true);
                flinging = false;
                edgeAtDownLeft = !canPan(-1);
                edgeAtDownRight = !canPan(1);
                return true;
            }

            @Override public boolean onScroll(MotionEvent e1, MotionEvent e2, float dx, float dy) {
                if (scaleDetector.isInProgress() || scaling) return false;
                transX -= dx;
                transY -= dy;
                clamp();
                invalidate();
                return true;
            }

            @Override public boolean onFling(MotionEvent e1, MotionEvent e2, float vx, float vy) {
                if (scaleDetector.isInProgress() || scaling || e2.getPointerCount() > 1) return false;
                if (Math.abs(vx) > 1.5f * Math.abs(vy) && Math.abs(vx) > 450f * getResources().getDisplayMetrics().density) {
                    if (vx < 0 && edgeAtDownRight && listener != null) { listener.onPage(1); return true; }
                    if (vx > 0 && edgeAtDownLeft && listener != null) { listener.onPage(-1); return true; }
                }
                fling(vx, vy);
                return true;
            }

            @Override public boolean onSingleTapConfirmed(MotionEvent e) {
                if (listener != null) listener.onSingleTap();
                return true;
            }

            @Override public boolean onDoubleTap(MotionEvent e) {
                animateZoom(ImageViewerMath.doubleTapTarget(scale, initialScale, maxScale), e.getX(), e.getY());
                return true;
            }
        });
    }

    void setListener(Listener listener) { this.listener = listener; }

    Source getSource() { return source; }

    float getScale() { return scale; }

    float getInitialScale() { return initialScale; }

    boolean isScaling() { return scaling || scaleDetector.isInProgress(); }

    void setPagingActive(boolean active) {
        if (pagingActive == active) return;
        pagingActive = active;
        if (!active) scheduleTileSettle();
    }

    void resetZoom() {
        if (source == null || getWidth() <= 0 || getHeight() <= 0) return;
        if (zoomAnimator != null) zoomAnimator.cancel();
        scroller.forceFinished(true);
        flinging = false;
        resetLayout();
    }

    /** Pre-decodes the downsampled base bitmap into {@link #BASE_CACHE} on a background thread. */
    static void prefetchBase(final Source src, int viewW, int viewH) {
        if (src == null) return;
        final int w = Math.max(1, viewW);
        final int h = Math.max(1, viewH);
        final int sample = ImageViewerMath.displayBaseSampleSize(src.width, src.height, w, h, src.rotation);
        final String cacheKey = baseCacheKey(src.key, sample);
        Bitmap existing = BASE_CACHE.get(cacheKey);
        if (existing != null && !existing.isRecycled()) return;
        if (!PREFETCHING.add(cacheKey)) return;
        BASE_DECODER.execute(() -> {
            try {
                Bitmap b = decodeBaseBitmap(src.path, sample);
                if (b != null) BASE_CACHE.put(cacheKey, b);
            } finally {
                PREFETCHING.remove(cacheKey);
            }
        });
    }

    private static String baseCacheKey(String key, int sample) {
        return key + "@" + sample;
    }

    private static Bitmap decodeBaseBitmap(String path, int sample) {
        try {
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inSampleSize = sample;
            o.inPreferredConfig = Bitmap.Config.ARGB_8888;
            return BitmapFactory.decodeFile(path, o);
        } catch (Throwable t) {
            Log.w(TAG, "base decode failed: " + t);
            return null;
        }
    }

    /** Shows a prepared source; cached base bitmaps land immediately, misses decode off the UI thread. */
    void setSource(Source next) {
        release();
        source = next;
        laidOut = false;
        laidOutW = 0;
        laidOutH = 0;
        final int gen = generation.incrementAndGet();
        if (next == null) {
            invalidate();
            return;
        }
        if (getWidth() > 0 && getHeight() > 0) resetLayout();
        final int viewW = Math.max(1, getWidth() > 0 ? getWidth() : getResources().getDisplayMetrics().widthPixels);
        final int viewH = Math.max(1, getHeight() > 0 ? getHeight() : getResources().getDisplayMetrics().heightPixels);
        final int sample = ImageViewerMath.displayBaseSampleSize(next.width, next.height, viewW, viewH, next.rotation);
        final String cacheKey = baseCacheKey(next.key, sample);
        final Bitmap cached = BASE_CACHE.get(cacheKey);
        if (cached != null && !cached.isRecycled()) {
            base = cached;
            baseSample = sample;
            if (listener instanceof LoadListener) ((LoadListener) listener).onLoaded(true);
            invalidate();
            return;
        }
        BASE_DECODER.execute(() -> {
            if (gen != generation.get()) return;
            final Bitmap fb = decodeBaseBitmap(next.path, sample);
            if (fb != null) BASE_CACHE.put(cacheKey, fb);
            main.post(() -> {
                if (gen != generation.get()) return;
                base = fb;
                baseSample = sample;
                if (listener instanceof LoadListener) ((LoadListener) listener).onLoaded(fb != null);
                invalidate();
            });
        });
        invalidate();
    }

    interface LoadListener extends Listener {
        void onLoaded(boolean ok);
    }

    boolean isLoaded() { return base != null && !base.isRecycled(); }

    void release() {
        generation.incrementAndGet();
        if (zoomAnimator != null) zoomAnimator.cancel();
        scroller.forceFinished(true);
        flinging = false;
        scaling = false;
        zoomAnimating = false;
        pending.clear();
        final BitmapRegionDecoder old;
        synchronized (decoderLock) {
            old = decoder;
            decoder = null;
            decoderOpening = false;
        }
        if (old != null) TILE_DECODER.execute(old::recycle);
        base = null;
    }

    @Override protected void onDetachedFromWindow() {
        super.onDetachedFromWindow();
        release();
        source = null;
    }

    @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        if (source != null && w > 0 && h > 0 && (!laidOut || w != laidOutW || h != laidOutH)) {
            resetLayout();
        }
    }

    private void resetLayout() {
        int ow = source.orientedWidth(), oh = source.orientedHeight();
        int vw = getWidth(), vh = getHeight();
        initialScale = ImageViewerMath.initialScale(ow, oh, vw, vh);
        minScale = ImageViewerMath.minScale(ow, oh, vw, vh);
        maxScale = ImageViewerMath.maxScale(ow, oh, vw, vh);
        scale = initialScale;
        transX = (vw - ow * scale) / 2f;
        transY = 0f;
        clamp();
        orient.reset();
        switch (source.rotation) {
            case 90: orient.setRotate(90); orient.postTranslate(source.height, 0); break;
            case 180: orient.setRotate(180); orient.postTranslate(source.width, source.height); break;
            case 270: orient.setRotate(270); orient.postTranslate(0, source.width); break;
            default: break;
        }
        laidOut = true;
        laidOutW = vw;
        laidOutH = vh;
        invalidate();
    }

    private void clamp() {
        if (source == null) return;
        transX = ImageViewerMath.clampOffset(transX, source.orientedWidth() * scale, getWidth());
        transY = ImageViewerMath.clampOffset(transY, source.orientedHeight() * scale, getHeight());
    }

    /** Whether the image can still pan in that horizontal direction (-1 towards its left edge, +1 towards its right). */
    boolean canPan(int direction) {
        if (source == null) return false;
        float content = source.orientedWidth() * scale;
        if (content <= getWidth() + 1f) return false;
        return direction < 0 ? transX < -0.5f : transX > getWidth() - content + 0.5f;
    }

    private boolean isInteracting() {
        return scaling || zoomAnimating || flinging || !scroller.isFinished() || pagingActive;
    }

    private void scheduleTileSettle() {
        if (!isInteracting()) postInvalidateOnAnimation();
    }

    private void zoomTo(float target, float fx, float fy) {
        if (source == null) return;
        float next = Math.max(minScale, Math.min(maxScale, target));
        float ratio = next / scale;
        transX = fx - (fx - transX) * ratio;
        transY = fy - (fy - transY) * ratio;
        scale = next;
        clamp();
        invalidate();
    }

    private void animateZoom(float target, float fx, float fy) {
        if (zoomAnimator != null) zoomAnimator.cancel();
        final float from = scale;
        zoomAnimating = true;
        zoomAnimator = ValueAnimator.ofFloat(0f, 1f);
        zoomAnimator.setDuration(220);
        zoomAnimator.setInterpolator(new DecelerateInterpolator());
        zoomAnimator.addUpdateListener(a -> zoomTo(from + (target - from) * (float) a.getAnimatedValue(), fx, fy));
        zoomAnimator.addListener(new AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(Animator animation) {
                zoomAnimating = false;
                scheduleTileSettle();
            }

            @Override public void onAnimationCancel(Animator animation) {
                zoomAnimating = false;
            }
        });
        zoomAnimator.start();
    }

    private void fling(float vx, float vy) {
        if (source == null) return;
        int contentW = Math.round(source.orientedWidth() * scale), contentH = Math.round(source.orientedHeight() * scale);
        int minX = Math.min(0, getWidth() - contentW), minY = Math.min(0, getHeight() - contentH);
        flinging = true;
        scroller.fling(Math.round(transX), Math.round(transY), Math.round(vx), Math.round(vy), minX, 0, minY, 0);
        postInvalidateOnAnimation();
    }

    @Override public void computeScroll() {
        if (scroller.computeScrollOffset()) {
            transX = scroller.getCurrX();
            transY = scroller.getCurrY();
            clamp();
            postInvalidateOnAnimation();
        } else if (flinging) {
            flinging = false;
            scheduleTileSettle();
        }
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        if (event.getPointerCount() > 1) {
            ViewParent p = getParent();
            if (p != null) p.requestDisallowInterceptTouchEvent(true);
        }
        boolean handled = scaleDetector.onTouchEvent(event);
        handled |= gestureDetector.onTouchEvent(event);
        return handled || super.onTouchEvent(event);
    }

    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        if (source == null || !laidOut || base == null || base.isRecycled()) return;

        int bw = base.getWidth(), bh = base.getHeight();
        if (bw <= 0 || bh <= 0) return;

        fullMatrix.set(orient);
        fullMatrix.postScale(scale, scale);
        fullMatrix.postTranslate(transX, transY);

        drawMatrix.setScale(source.width / (float) bw, source.height / (float) bh);
        drawMatrix.postConcat(fullMatrix);
        canvas.drawBitmap(base, drawMatrix, paint);

        int sample = ImageViewerMath.sampleSize(scale);
        if (sample >= baseSample) return;

        if (!fullMatrix.invert(inverse)) return;
        visibleRect.set(0, 0, getWidth(), getHeight());
        inverse.mapRect(visibleRect);
        visLeft = visibleRect.left;
        visTop = visibleRect.top;
        visRight = visibleRect.right;
        visBottom = visibleRect.bottom;

        boolean hasDec = hasDecoder();
        boolean interacting = isInteracting();
        if (!hasDec && !interacting) {
            ensureDecoderAsync(source, generation.get());
            return;
        }
        if (!hasDec) return;

        List<int[]> tiles = ImageViewerMath.tiles(visibleRect.left, visibleRect.top, visibleRect.right, visibleRect.bottom,
                source.width, source.height, sample);
        if (tiles.isEmpty()) return;

        canvas.save();
        canvas.concat(fullMatrix);
        for (int i = 0; i < tiles.size(); i++) {
            int[] t = tiles.get(i);
            tileKeyBuf.setLength(0);
            tileKeyBuf.append(source.key).append('/').append(sample).append('/').append(t[0]).append('/').append(t[1]);
            String key = tileKeyBuf.toString();
            Bitmap tile = TILES.get(key);
            if (tile != null && !tile.isRecycled()) {
                tileDstRect.set(t[2], t[3], t[4], t[5]);
                canvas.drawBitmap(tile, null, tileDstRect, paint);
            } else if (!interacting) {
                requestTile(key, sample, new Rect(t[2], t[3], t[4], t[5]));
            }
        }
        canvas.restore();
    }

    private boolean hasDecoder() {
        synchronized (decoderLock) { return decoder != null && !decoder.isRecycled(); }
    }

    private void ensureDecoderAsync(final Source next, final int gen) {
        synchronized (decoderLock) {
            if (decoder != null || decoderOpening) return;
            decoderOpening = true;
        }
        TILE_DECODER.execute(() -> {
            BitmapRegionDecoder d = null;
            if (gen == generation.get()) {
                try {
                    d = BitmapRegionDecoder.newInstance(next.path, false);
                } catch (Throwable unsupported) {
                    d = null; // GIF and other formats: base layer only.
                }
            }
            final BitmapRegionDecoder fd = d;
            main.post(() -> {
                synchronized (decoderLock) {
                    decoderOpening = false;
                    if (gen != generation.get() || source != next) {
                        if (fd != null) TILE_DECODER.execute(fd::recycle);
                        return;
                    }
                    decoder = fd;
                }
                if (fd != null) invalidate();
            });
        });
    }

    private void requestTile(final String key, final int sample, final Rect region) {
        if (!pending.add(key)) return;
        final int gen = generation.get();
        TILE_DECODER.execute(() -> {
            Bitmap bitmap = null;
            if (gen == generation.get() && stillWanted(sample, region)) {
                synchronized (decoderLock) {
                    if (decoder != null && !decoder.isRecycled()) {
                        try {
                            BitmapFactory.Options o = new BitmapFactory.Options();
                            o.inSampleSize = sample;
                            o.inPreferredConfig = Bitmap.Config.ARGB_8888;
                            bitmap = decoder.decodeRegion(region, o);
                        } catch (Throwable t) {
                            Log.w(TAG, "tile decode failed: " + t);
                        }
                    }
                }
            }
            final Bitmap result = bitmap;
            main.post(() -> {
                pending.remove(key);
                if (result == null) return;
                if (gen != generation.get()) {
                    result.recycle();
                    return;
                }
                TILES.put(key, result);
                invalidate();
            });
        });
    }

    /** Skip tiles whose zoom level or visible viewport changed before decode started. */
    private boolean stillWanted(int sample, Rect region) {
        if (ImageViewerMath.sampleSize(scale) != sample) return false;
        return region.right >= visLeft && region.left <= visRight
                && region.bottom >= visTop && region.top <= visBottom;
    }
}
