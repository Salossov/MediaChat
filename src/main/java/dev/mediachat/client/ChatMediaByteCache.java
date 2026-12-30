package dev.mediachat.client;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Bounded in-memory LRU cache of compressed encoded image bytes (PNG/JPEG/MCAN)
 * for the active authenticated session. Holds no decoded RGBA pixels and never
 * writes to disk, so {@code Cache-Control: private, no-store} media avoids
 * redundant HTTP re-downloads when GPU textures are evicted during scrolling.
 */
final class ChatMediaByteCache {
    record Entry(byte[] bytes, boolean animatedRequested) {
    }

    record Stats(int entries, long bytes, long hits, long misses, long stores, long evictions, long oversizeSkips) {
    }

    private final int maxEntries;
    private final long maxBytes;
    private final int maxEntryBytes;
    private final LinkedHashMap<String, Entry> lru = new LinkedHashMap<>(64, 0.75f, true);
    private long totalBytes;
    private long hits;
    private long misses;
    private long stores;
    private long evictions;
    private long oversizeSkips;

    ChatMediaByteCache(int maxEntries, long maxBytes, int maxEntryBytes) {
        if (maxEntries <= 0 || maxBytes <= 0 || maxEntryBytes <= 0) {
            throw new IllegalArgumentException("Byte cache limits must be positive");
        }
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
        this.maxEntryBytes = maxEntryBytes;
    }

    synchronized Entry get(String key) {
        Entry entry = lru.get(key);
        if (entry != null) {
            hits++;
            return entry;
        }
        misses++;
        return null;
    }

    synchronized boolean put(String key, byte[] bytes, boolean animatedRequested) {
        if (key == null || bytes == null || bytes.length == 0) return false;
        if (bytes.length > maxEntryBytes || bytes.length > maxBytes) {
            oversizeSkips++;
            Entry removed = lru.remove(key);
            if (removed != null) totalBytes -= removed.bytes().length;
            return false;
        }
        Entry previous = lru.put(key, new Entry(bytes, animatedRequested));
        if (previous != null) totalBytes -= previous.bytes().length;
        totalBytes += bytes.length;
        stores++;
        evictIfNeeded();
        return true;
    }

    synchronized void remove(String key) {
        Entry removed = lru.remove(key);
        if (removed != null) totalBytes -= removed.bytes().length;
    }

    synchronized void clear() {
        lru.clear();
        totalBytes = 0L;
    }

    synchronized Stats stats() {
        return new Stats(lru.size(), totalBytes, hits, misses, stores, evictions, oversizeSkips);
    }

    private void evictIfNeeded() {
        Iterator<Map.Entry<String, Entry>> it = lru.entrySet().iterator();
        while ((lru.size() > maxEntries || totalBytes > maxBytes) && it.hasNext()) {
            Entry removed = it.next().getValue();
            it.remove();
            totalBytes -= removed.bytes().length;
            evictions++;
        }
    }
}
