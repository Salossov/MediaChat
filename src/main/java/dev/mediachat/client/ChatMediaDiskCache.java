package dev.mediachat.client;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/**
 * Bounded, origin- and session-isolated on-disk cache for encoded chat media bytes.
 *
 * <p>Stores compressed wire payloads (PNG/JPEG/MCAN) only — never decoded RGBA pixels.
 * Enforces HTTP {@code Cache-Control} semantics strictly: responses marked {@code no-store}
 * are never written to disk and purge any prior entry. Authenticated ({@code private} or
 * default) entries are partitioned by {@code SHA-256(origin)} and {@code SHA-256("auth:" + token)}
 * so private media never leaks across origins, logouts, or user changes.
 */
final class ChatMediaDiskCache {
    static final int FORMAT_VERSION = 1;
    static final long DEFAULT_MAX_DISK_BYTES = 512L * 1024 * 1024;
    static final int DEFAULT_MAX_ENTRIES = 512;
    static final int DEFAULT_MAX_ENTRY_BYTES = 10 * 1024 * 1024;
    static final long DEFAULT_MAX_TTL_MS = 7L * 24 * 60 * 60 * 1000;

    private static final int MAX_META_BYTES = 16 * 1024;
    private static final Pattern HEX32 = Pattern.compile("^[0-9a-f]{32}$");
    private static final Pattern AUTH_SCOPE_DIR = Pattern.compile("^auth-[0-9a-f]{32}$");
    private static final Pattern ENTRY_FILE = Pattern.compile("^([0-9a-f]{32})\\.(bin|meta)$");
    private static final Pattern IPV4 = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");
    private static final Base64.Encoder B64_ENC = Base64.getUrlEncoder().withoutPadding();
    private static final Base64.Decoder B64_DEC = Base64.getUrlDecoder();

    record CachePolicy(boolean noStore, boolean noCache, boolean isPrivate, boolean isPublic,
                       boolean mustRevalidate, boolean immutable, long maxAgeMs) {
        static CachePolicy parse(String header, boolean authenticated) {
            boolean noStore = false;
            boolean noCache = false;
            boolean isPrivate = false;
            boolean isPublic = false;
            boolean mustRevalidate = false;
            boolean immutable = false;
            long maxAgeMs = -1L;
            if (header != null && !header.isBlank()) {
                for (String rawPart : header.split(",")) {
                    String part = rawPart.trim();
                    if (part.isEmpty()) continue;
                    int eq = part.indexOf('=');
                    String name = (eq < 0 ? part : part.substring(0, eq)).trim().toLowerCase(Locale.ROOT);
                    String value = eq < 0 ? null : stripQuotes(part.substring(eq + 1).trim());
                    switch (name) {
                        case "no-store" -> noStore = true;
                        case "no-cache" -> noCache = true;
                        case "private" -> isPrivate = true;
                        case "public" -> isPublic = true;
                        case "must-revalidate" -> mustRevalidate = true;
                        case "immutable" -> immutable = true;
                        case "max-age" -> {
                            long parsed = parseMaxAgeSeconds(value);
                            if (parsed >= 0) {
                                maxAgeMs = Math.min(parsed * 1000L, DEFAULT_MAX_TTL_MS);
                            } else {
                                maxAgeMs = 0L;
                            }
                        }
                        default -> { }
                    }
                }
            }
            if (isPrivate || authenticated && !isPublic) {
                isPublic = false;
                isPrivate = true;
            }
            if (header == null || header.isBlank()) {
                // Fail-closed: missing Cache-Control on authenticated responses requires revalidation.
                if (authenticated) noCache = true;
            }
            if (maxAgeMs < 0L) maxAgeMs = 0L;
            return new CachePolicy(noStore, noCache, isPrivate, isPublic, mustRevalidate, immutable, maxAgeMs);
        }

        private static String stripQuotes(String value) {
            if (value.length() >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
                return value.substring(1, value.length() - 1);
            }
            return value;
        }

        private static long parseMaxAgeSeconds(String value) {
            if (value == null || value.isEmpty() || value.length() > 12) return -1L;
            long result = 0L;
            for (int i = 0; i < value.length(); i++) {
                char c = value.charAt(i);
                if (c < '0' || c > '9') return -1L;
                result = result * 10 + (c - '0');
            }
            return result;
        }
    }

    record ResponseHeaders(String etag, String lastModified, String cacheControl,
                           String contentType, String vary) {
    }

    enum LookupStatus { MISS, HIT_FRESH, REVALIDATE }

    record LookupResult(LookupStatus status, byte[] bytes, String etag, String lastModified,
                        String contentType, String vary, long freshUntilMs) {
        static final LookupResult MISS = new LookupResult(LookupStatus.MISS, null, null, null, null, null, 0L);
    }

    record Stats(int entries, long bytes, long hitsFresh, long hitsRevalidate, long misses,
                 long stores, long noStoreSkips, long oversizeSkips, long evictions,
                 long corruptPurges, long authPurges, long explicitRemoves) {
    }

    private static final class IndexEntry {
        final String id;
        final String originHash;
        final String scopeDir;
        final String origin;
        final String key;
        final String variant;
        final long payloadSize;
        final long metaSize;
        final String sha256;
        long storedAtMs;
        long lastAccessMs;
        long freshUntilMs;
        String etag;
        String lastModified;
        String contentType;
        String vary;
        boolean noCache;
        boolean mustRevalidate;
        boolean isPublic;
        long maxAgeMs;

        IndexEntry(String id, String originHash, String scopeDir, String origin, String key, String variant,
                   long payloadSize, long metaSize, String sha256, long storedAtMs, long lastAccessMs,
                   long freshUntilMs, String etag, String lastModified, String contentType, String vary,
                   boolean noCache, boolean mustRevalidate, boolean isPublic, long maxAgeMs) {
            this.id = id;
            this.originHash = originHash;
            this.scopeDir = scopeDir;
            this.origin = origin;
            this.key = key;
            this.variant = variant;
            this.payloadSize = payloadSize;
            this.metaSize = metaSize;
            this.sha256 = sha256;
            this.storedAtMs = storedAtMs;
            this.lastAccessMs = lastAccessMs;
            this.freshUntilMs = freshUntilMs;
            this.etag = etag;
            this.lastModified = lastModified;
            this.contentType = contentType;
            this.vary = vary;
            this.noCache = noCache;
            this.mustRevalidate = mustRevalidate;
            this.isPublic = isPublic;
            this.maxAgeMs = maxAgeMs;
        }

        long totalBytes() {
            return payloadSize + metaSize;
        }
    }

    private final Path root;
    private final long maxDiskBytes;
    private final int maxEntries;
    private final int maxEntryBytes;
    private final long maxTtlMs;

    private final Map<String, IndexEntry> index = new HashMap<>();
    private boolean initialized;
    private long totalBytes;

    private final AtomicLong hitsFresh = new AtomicLong();
    private final AtomicLong hitsRevalidate = new AtomicLong();
    private final AtomicLong misses = new AtomicLong();
    private final AtomicLong stores = new AtomicLong();
    private final AtomicLong noStoreSkips = new AtomicLong();
    private final AtomicLong oversizeSkips = new AtomicLong();
    private final AtomicLong evictions = new AtomicLong();
    private final AtomicLong corruptPurges = new AtomicLong();
    private final AtomicLong authPurges = new AtomicLong();
    private final AtomicLong explicitRemoves = new AtomicLong();

    ChatMediaDiskCache(Path root) {
        this(root, DEFAULT_MAX_DISK_BYTES, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRY_BYTES, DEFAULT_MAX_TTL_MS);
    }

    ChatMediaDiskCache(Path root, long maxDiskBytes, int maxEntries, int maxEntryBytes, long maxTtlMs) {
        if (root == null) throw new IllegalArgumentException("Cache root is required");
        if (maxDiskBytes <= 0 || maxEntries <= 0 || maxEntryBytes <= 0 || maxTtlMs <= 0) {
            throw new IllegalArgumentException("Cache limits must be positive");
        }
        this.root = root.toAbsolutePath().normalize();
        this.maxDiskBytes = maxDiskBytes;
        this.maxEntries = maxEntries;
        this.maxEntryBytes = maxEntryBytes;
        this.maxTtlMs = maxTtlMs;
    }

    /**
     * Validates and canonicalizes an API origin URI.
     * Allows {@code https} origins, or {@code http} strictly for literal loopback IPs.
     */
    static String normalizeOrigin(URI uri) {
        if (uri == null || uri.getHost() == null || uri.getRawUserInfo() != null
                || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("Invalid media cache origin");
        }
        String rawPath = uri.getRawPath();
        if (rawPath != null && !rawPath.isEmpty() && !rawPath.matches("/+")) {
            throw new IllegalArgumentException("Media cache origin must not include a path");
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        if ("https".equals(scheme)) {
            // Allowed
        } else if ("http".equals(scheme) && isLiteralLoopbackHost(host)) {
            // Allowed for local loopback only
        } else {
            throw new IllegalArgumentException("Insecure media origin rejected: requires HTTPS or loopback IP");
        }
        int port = uri.getPort();
        boolean defaultPort = port == -1
                || ("https".equals(scheme) && port == 443)
                || ("http".equals(scheme) && port == 80);
        String authority = defaultPort ? host : host + ":" + port;
        return scheme + "://" + authority;
    }

    static boolean isSafeRelativeMediaPath(String relativePath) {
        if (relativePath == null || relativePath.isEmpty() || relativePath.length() > 1024) return false;
        if (relativePath.startsWith("//") || relativePath.indexOf('\\') >= 0
                || relativePath.indexOf('\r') >= 0 || relativePath.indexOf('\n') >= 0
                || relativePath.indexOf('#') >= 0 || relativePath.indexOf('\0') >= 0) {
            return false;
        }
        String pathOnly = relativePath;
        int q = pathOnly.indexOf('?');
        if (q >= 0) pathOnly = pathOnly.substring(0, q);
        if (pathOnly.contains("/../") || pathOnly.endsWith("/..") || pathOnly.contains("/./")) {
            return false;
        }
        if (pathOnly.startsWith("/api/chat/media/") || pathOnly.startsWith("/api/chat/pack-items/")) {
            return true;
        }
        if (pathOnly.startsWith("/api/looks/")) {
            String rest = pathOnly.substring("/api/looks/".length());
            int slash = rest.indexOf('/');
            if (slash > 0 && rest.indexOf('/', slash + 1) < 0) {
                String tail = rest.substring(slash + 1);
                return "avatar".equals(tail) || "skin".equals(tail);
            }
        }
        return false;
    }

    synchronized void initializeAndSweepStaleAuth(String activeOrigin, String activeToken) {
        ensureInitializedLocked();
        String keepOriginHash = null;
        String keepScopeDir = null;
        if (activeOrigin != null && activeToken != null && !activeToken.isBlank()) {
            try {
                keepOriginHash = hash32(normalizeOrigin(URI.create(activeOrigin)));
                keepScopeDir = authScopeDir(activeToken);
            } catch (IllegalArgumentException ignored) {
                keepOriginHash = null;
                keepScopeDir = null;
            }
        }
        List<String> toRemove = new ArrayList<>();
        for (IndexEntry entry : index.values()) {
            if (entry.scopeDir.startsWith("auth-")
                    && !(entry.originHash.equals(keepOriginHash) && entry.scopeDir.equals(keepScopeDir))) {
                toRemove.add(entry.id);
            }
        }
        for (String id : toRemove) {
            IndexEntry removed = index.remove(id);
            if (removed != null) {
                totalBytes -= removed.totalBytes();
                deleteEntryFiles(removed.originHash, removed.scopeDir, removed.id);
                authPurges.incrementAndGet();
            }
        }
        sweepEmptyOrStaleAuthDirs(keepOriginHash, keepScopeDir);
    }

    synchronized LookupResult lookup(String rawOrigin, String token, String key, String variant, long nowMs) {
        String origin = safeOrigin(rawOrigin);
        if (origin == null || key == null || key.isEmpty()) {
            misses.incrementAndGet();
            return LookupResult.MISS;
        }
        String safeVariant = variant == null ? "" : variant;
        ensureInitializedLocked();

        String originHash = hash32(origin);
        // Check authenticated scope first when a token is active; only check public scope as fallback.
        if (token != null && !token.isBlank()) {
            String scope = authScopeDir(token);
            String id = entryId(originHash, origin, scope, safeVariant, key);
            LookupResult found = lookupEntryLocked(id, origin, scope, key, safeVariant, nowMs);
            if (found != null) return found;
        }
        String publicId = entryId(originHash, origin, "public", safeVariant, key);
        LookupResult pub = lookupEntryLocked(publicId, origin, "public", key, safeVariant, nowMs);
        if (pub != null) return pub;

        misses.incrementAndGet();
        return LookupResult.MISS;
    }

    synchronized boolean store(String rawOrigin, String token, String key, String variant,
                               byte[] bytes, ResponseHeaders headers, long nowMs) {
        String origin = safeOrigin(rawOrigin);
        if (origin == null || key == null || key.isEmpty() || bytes == null || bytes.length == 0) {
            return false;
        }
        String safeVariant = variant == null ? "" : variant;
        boolean authenticated = token != null && !token.isBlank();
        CachePolicy policy = CachePolicy.parse(headers == null ? null : headers.cacheControl(), authenticated);
        ensureInitializedLocked();

        if (policy.noStore()) {
            noStoreSkips.incrementAndGet();
            removeLocked(origin, token, key, safeVariant);
            return false;
        }
        String etag = sanitizeHeader(headers == null ? null : headers.etag(), 256);
        String lastModified = sanitizeHeader(headers == null ? null : headers.lastModified(), 128);
        boolean hasValidator = etag != null || lastModified != null;
        if (!hasValidator && (policy.noCache() || policy.maxAgeMs() <= 0L)) {
            // Without a validator or positive freshness window, storing on disk cannot help.
            noStoreSkips.incrementAndGet();
            removeLocked(origin, token, key, safeVariant);
            return false;
        }
        if (authenticated && !policy.isPublic()) {
            // Do not persist authenticated responses unless they belong to a clearly isolated auth scope.
            if (token == null || token.isBlank()) return false;
        }
        if (!authenticated && !policy.isPublic()) {
            // Unauthenticated non-public responses are not persisted.
            return false;
        }
        if (bytes.length > maxEntryBytes || bytes.length > maxDiskBytes) {
            oversizeSkips.incrementAndGet();
            removeLocked(origin, token, key, safeVariant);
            return false;
        }

        String originHash = hash32(origin);
        String scope = policy.isPublic() ? "public" : authScopeDir(token);
        String id = entryId(originHash, origin, scope, safeVariant, key);
        String sha256 = sha256Hex(bytes);
        long freshUntilMs = (policy.noCache() || policy.maxAgeMs() <= 0L)
                ? 0L
                : safeAdd(nowMs, policy.maxAgeMs());
        String contentType = sanitizeHeader(headers == null ? null : headers.contentType(), 128);
        String vary = sanitizeHeader(headers == null ? null : headers.vary(), 128);

        byte[] metaBytes = encodeMeta(origin, scope, key, safeVariant, bytes.length, sha256,
                nowMs, nowMs, freshUntilMs, etag, lastModified, contentType, vary, policy);
        if (metaBytes.length > MAX_META_BYTES) {
            oversizeSkips.incrementAndGet();
            return false;
        }
        long incomingTotal = (long) bytes.length + metaBytes.length;
        if (incomingTotal > maxDiskBytes) {
            oversizeSkips.incrementAndGet();
            return false;
        }

        // Replace prior entry accounting cleanly.
        IndexEntry existing = index.get(id);
        long existingBytes = existing != null ? existing.totalBytes() : 0L;
        // Ensure we don't keep duplicate entries in public + auth scopes for the same key.
        String otherScope = policy.isPublic() && authenticated ? authScopeDir(token) : "public";
        if (!otherScope.equals(scope)) {
            removeByIdLocked(entryId(originHash, origin, otherScope, safeVariant, key), false);
        }

        evictExpiredLocked(nowMs);
        evictForSpaceLocked(incomingTotal - existingBytes, existing != null ? 0 : 1, id);

        Path scopePath = scopeDirectory(originHash, scope);
        try {
            if (!Files.exists(scopePath, LinkOption.NOFOLLOW_LINKS)) {
                Files.createDirectories(scopePath);
            }
            if (Files.isSymbolicLink(scopePath) || Files.isSymbolicLink(originDirectory(originHash))) {
                return false;
            }
            writeAtomic(scopePath.resolve(id + ".bin"), bytes);
            writeAtomic(scopePath.resolve(id + ".meta"), metaBytes);
        } catch (IOException error) {
            deleteEntryFiles(originHash, scope, id);
            return false;
        }

        if (existing != null) totalBytes -= existing.totalBytes();
        IndexEntry entry = new IndexEntry(id, originHash, scope, origin, key, safeVariant,
                bytes.length, metaBytes.length, sha256, nowMs, nowMs, freshUntilMs,
                etag, lastModified, contentType, vary,
                policy.noCache(), policy.mustRevalidate(), policy.isPublic(), policy.maxAgeMs());
        index.put(id, entry);
        totalBytes += entry.totalBytes();
        stores.incrementAndGet();
        return true;
    }

    /**
     * Updates cached metadata after an HTTP {@code 304 Not Modified} response.
     * Returns {@code true} if the disk entry remains stored; {@code false} if the server sent
     * {@code no-store} or the entry no longer exists (in which case it is purged).
     */
    synchronized boolean recordNotModified(String rawOrigin, String token, String key, String variant,
                                           ResponseHeaders headers, long nowMs) {
        String origin = safeOrigin(rawOrigin);
        if (origin == null || key == null || key.isEmpty()) return false;
        String safeVariant = variant == null ? "" : variant;
        ensureInitializedLocked();

        IndexEntry entry = findEntryLocked(origin, token, key, safeVariant);
        if (entry == null) return false;

        boolean authenticated = !entry.isPublic;
        String cc = headers == null ? null : headers.cacheControl();
        if (cc != null && !cc.isBlank()) {
            CachePolicy policy = CachePolicy.parse(cc, authenticated);
            if (policy.noStore()) {
                noStoreSkips.incrementAndGet();
                removeByIdLocked(entry.id, true);
                return false;
            }
            entry.noCache = policy.noCache();
            entry.mustRevalidate = policy.mustRevalidate();
            entry.maxAgeMs = policy.maxAgeMs();
            entry.freshUntilMs = (policy.noCache() || policy.maxAgeMs() <= 0L)
                    ? 0L
                    : safeAdd(nowMs, policy.maxAgeMs());
        } else if (!entry.noCache && entry.maxAgeMs > 0L) {
            entry.freshUntilMs = safeAdd(nowMs, entry.maxAgeMs);
        }
        String newEtag = sanitizeHeader(headers == null ? null : headers.etag(), 256);
        String newLastMod = sanitizeHeader(headers == null ? null : headers.lastModified(), 128);
        String newVary = sanitizeHeader(headers == null ? null : headers.vary(), 128);
        if (newEtag != null) entry.etag = newEtag;
        if (newLastMod != null) entry.lastModified = newLastMod;
        if (newVary != null) entry.vary = newVary;
        entry.lastAccessMs = nowMs;

        CachePolicy persisted = new CachePolicy(false, entry.noCache, !entry.isPublic, entry.isPublic,
                entry.mustRevalidate, false, entry.maxAgeMs);
        byte[] metaBytes = encodeMeta(entry.origin, entry.scopeDir, entry.key, entry.variant,
                entry.payloadSize, entry.sha256, entry.storedAtMs, entry.lastAccessMs, entry.freshUntilMs,
                entry.etag, entry.lastModified, entry.contentType, entry.vary, persisted);
        if (metaBytes.length > MAX_META_BYTES) {
            removeByIdLocked(entry.id, false);
            return false;
        }
        Path scopePath = scopeDirectory(entry.originHash, entry.scopeDir);
        try {
            if (Files.isSymbolicLink(scopePath)) {
                removeByIdLocked(entry.id, false);
                return false;
            }
            writeAtomic(scopePath.resolve(entry.id + ".meta"), metaBytes);
        } catch (IOException error) {
            removeByIdLocked(entry.id, false);
            return false;
        }
        long oldMeta = entry.metaSize;
        totalBytes += (metaBytes.length - oldMeta);
        IndexEntry updated = new IndexEntry(entry.id, entry.originHash, entry.scopeDir, entry.origin,
                entry.key, entry.variant, entry.payloadSize, metaBytes.length, entry.sha256,
                entry.storedAtMs, entry.lastAccessMs, entry.freshUntilMs,
                entry.etag, entry.lastModified, entry.contentType, entry.vary,
                entry.noCache, entry.mustRevalidate, entry.isPublic, entry.maxAgeMs);
        index.put(entry.id, updated);
        return true;
    }

    synchronized void remove(String rawOrigin, String token, String key, String variant) {
        String origin = safeOrigin(rawOrigin);
        if (origin == null || key == null || key.isEmpty()) return;
        ensureInitializedLocked();
        removeLocked(origin, token, key, variant == null ? "" : variant);
    }

    synchronized void clearAuthScope(String rawOrigin, String token) {
        String origin = safeOrigin(rawOrigin);
        if (origin == null || token == null || token.isBlank()) return;
        ensureInitializedLocked();
        String originHash = hash32(origin);
        String scope = authScopeDir(token);
        List<String> toRemove = new ArrayList<>();
        for (IndexEntry entry : index.values()) {
            if (entry.originHash.equals(originHash) && entry.scopeDir.equals(scope)) {
                toRemove.add(entry.id);
            }
        }
        for (String id : toRemove) {
            IndexEntry removed = index.remove(id);
            if (removed != null) {
                totalBytes -= removed.totalBytes();
                deleteEntryFiles(removed.originHash, removed.scopeDir, removed.id);
                authPurges.incrementAndGet();
            }
        }
        deleteDirectoryIfClean(scopeDirectory(originHash, scope), true);
        deleteDirectoryIfClean(originDirectory(originHash), false);
    }

    synchronized void clearAllAuthScopes() {
        ensureInitializedLocked();
        List<String> toRemove = new ArrayList<>();
        for (IndexEntry entry : index.values()) {
            if (entry.scopeDir.startsWith("auth-")) toRemove.add(entry.id);
        }
        for (String id : toRemove) {
            IndexEntry removed = index.remove(id);
            if (removed != null) {
                totalBytes -= removed.totalBytes();
                deleteEntryFiles(removed.originHash, removed.scopeDir, removed.id);
                authPurges.incrementAndGet();
            }
        }
        sweepEmptyOrStaleAuthDirs(null, null);
    }

    synchronized Stats stats() {
        return new Stats(
                index.size(),
                totalBytes,
                hitsFresh.get(),
                hitsRevalidate.get(),
                misses.get(),
                stores.get(),
                noStoreSkips.get(),
                oversizeSkips.get(),
                evictions.get(),
                corruptPurges.get(),
                authPurges.get(),
                explicitRemoves.get()
        );
    }

    private LookupResult lookupEntryLocked(String id, String origin, String scope,
                                           String key, String variant, long nowMs) {
        IndexEntry entry = index.get(id);
        if (entry == null) return null;
        if (!entry.origin.equals(origin) || !entry.scopeDir.equals(scope)
                || !entry.key.equals(key) || !entry.variant.equals(variant)) {
            corruptPurges.incrementAndGet();
            removeByIdLocked(id, false);
            return null;
        }
        if (nowMs - entry.storedAtMs > maxTtlMs || entry.payloadSize > maxEntryBytes) {
            evictions.incrementAndGet();
            removeByIdLocked(id, false);
            return null;
        }
        Path bin = scopeDirectory(entry.originHash, entry.scopeDir).resolve(entry.id + ".bin");
        if (Files.isSymbolicLink(bin) || !Files.isRegularFile(bin, LinkOption.NOFOLLOW_LINKS)) {
            corruptPurges.incrementAndGet();
            removeByIdLocked(id, false);
            return null;
        }
        byte[] bytes;
        try {
            long size = Files.size(bin);
            if (size != entry.payloadSize || size <= 0 || size > maxEntryBytes) {
                corruptPurges.incrementAndGet();
                removeByIdLocked(id, false);
                return null;
            }
            bytes = Files.readAllBytes(bin);
        } catch (IOException error) {
            corruptPurges.incrementAndGet();
            removeByIdLocked(id, false);
            return null;
        }
        if (bytes.length != entry.payloadSize || !sha256Hex(bytes).equals(entry.sha256)) {
            corruptPurges.incrementAndGet();
            removeByIdLocked(id, false);
            return null;
        }
        entry.lastAccessMs = nowMs;
        boolean fresh = !entry.noCache && entry.freshUntilMs > nowMs;
        if (fresh) {
            hitsFresh.incrementAndGet();
            return new LookupResult(LookupStatus.HIT_FRESH, bytes, entry.etag, entry.lastModified,
                    entry.contentType, entry.vary, entry.freshUntilMs);
        }
        if (entry.etag != null || entry.lastModified != null) {
            hitsRevalidate.incrementAndGet();
            return new LookupResult(LookupStatus.REVALIDATE, bytes, entry.etag, entry.lastModified,
                    entry.contentType, entry.vary, entry.freshUntilMs);
        }
        // Stale without validator cannot be revalidated safely.
        removeByIdLocked(id, false);
        return null;
    }

    private IndexEntry findEntryLocked(String origin, String token, String key, String variant) {
        String originHash = hash32(origin);
        if (token != null && !token.isBlank()) {
            String scope = authScopeDir(token);
            IndexEntry auth = index.get(entryId(originHash, origin, scope, variant, key));
            if (auth != null) return auth;
        }
        return index.get(entryId(originHash, origin, "public", variant, key));
    }

    private void removeLocked(String origin, String token, String key, String variant) {
        String originHash = hash32(origin);
        if (token != null && !token.isBlank()) {
            String scope = authScopeDir(token);
            removeByIdLocked(entryId(originHash, origin, scope, variant, key), true);
        }
        removeByIdLocked(entryId(originHash, origin, "public", variant, key), true);
    }

    private void removeByIdLocked(String id, boolean explicit) {
        IndexEntry removed = index.remove(id);
        if (removed != null) {
            totalBytes -= removed.totalBytes();
            deleteEntryFiles(removed.originHash, removed.scopeDir, removed.id);
            if (explicit) explicitRemoves.incrementAndGet();
        }
    }

    private void evictExpiredLocked(long nowMs) {
        Iterator<Map.Entry<String, IndexEntry>> it = index.entrySet().iterator();
        while (it.hasNext()) {
            IndexEntry entry = it.next().getValue();
            if (nowMs - entry.storedAtMs > maxTtlMs) {
                it.remove();
                totalBytes -= entry.totalBytes();
                deleteEntryFiles(entry.originHash, entry.scopeDir, entry.id);
                evictions.incrementAndGet();
            }
        }
    }

    private void evictForSpaceLocked(long additionalBytes, int additionalEntries, String preserveId) {
        if (totalBytes + additionalBytes <= maxDiskBytes && index.size() + additionalEntries <= maxEntries) {
            return;
        }
        List<IndexEntry> candidates = new ArrayList<>(index.values());
        candidates.sort(Comparator.comparingLong(e -> e.lastAccessMs));
        for (IndexEntry candidate : candidates) {
            if (totalBytes + additionalBytes <= maxDiskBytes && index.size() + additionalEntries <= maxEntries) {
                break;
            }
            if (candidate.id.equals(preserveId)) continue;
            if (index.remove(candidate.id) != null) {
                totalBytes -= candidate.totalBytes();
                deleteEntryFiles(candidate.originHash, candidate.scopeDir, candidate.id);
                evictions.incrementAndGet();
            }
        }
    }

    private void ensureInitializedLocked() {
        if (initialized) return;
        initialized = true;
        index.clear();
        totalBytes = 0L;
        if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(root)) {
            return;
        }
        long nowMs = System.currentTimeMillis();
        try (DirectoryStream<Path> origins = Files.newDirectoryStream(root)) {
            for (Path originDir : origins) {
                String originName = originDir.getFileName().toString();
                if (!HEX32.matcher(originName).matches()
                        || Files.isSymbolicLink(originDir)
                        || !Files.isDirectory(originDir, LinkOption.NOFOLLOW_LINKS)) {
                    continue;
                }
                scanOriginDir(originDir, originName, nowMs);
            }
        } catch (IOException ignored) {
        }
        evictExpiredLocked(nowMs);
        evictForSpaceLocked(0L, 0, null);
    }

    private void scanOriginDir(Path originDir, String originHash, long nowMs) {
        try (DirectoryStream<Path> scopes = Files.newDirectoryStream(originDir)) {
            for (Path scopeDir : scopes) {
                String scopeName = scopeDir.getFileName().toString();
                if ((!"public".equals(scopeName) && !AUTH_SCOPE_DIR.matcher(scopeName).matches())
                        || Files.isSymbolicLink(scopeDir)
                        || !Files.isDirectory(scopeDir, LinkOption.NOFOLLOW_LINKS)) {
                    continue;
                }
                scanScopeDir(scopeDir, originHash, scopeName, nowMs);
            }
        } catch (IOException ignored) {
        }
    }

    private void scanScopeDir(Path scopeDir, String originHash, String scopeName, long nowMs) {
        Map<String, Path> bins = new HashMap<>();
        Map<String, Path> metas = new HashMap<>();
        List<Path> temps = new ArrayList<>();
        try (DirectoryStream<Path> files = Files.newDirectoryStream(scopeDir)) {
            for (Path file : files) {
                String name = file.getFileName().toString();
                if (Files.isSymbolicLink(file) || !Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
                    continue;
                }
                if (name.contains(".tmp-")) {
                    temps.add(file);
                    continue;
                }
                var matcher = ENTRY_FILE.matcher(name);
                if (!matcher.matches()) continue;
                String id = matcher.group(1);
                if ("bin".equals(matcher.group(2))) bins.put(id, file);
                else metas.put(id, file);
            }
        } catch (IOException ignored) {
            return;
        }
        for (Path tmp : temps) deleteQuiet(tmp);
        for (Map.Entry<String, Path> bin : bins.entrySet()) {
            if (!metas.containsKey(bin.getKey())) {
                deleteQuiet(bin.getValue());
            }
        }
        for (Map.Entry<String, Path> meta : metas.entrySet()) {
            String id = meta.getKey();
            Path bin = bins.get(id);
            if (bin == null) {
                deleteQuiet(meta.getValue());
                corruptPurges.incrementAndGet();
                continue;
            }
            IndexEntry parsed = readMeta(meta.getValue(), bin, id, originHash, scopeName, nowMs);
            if (parsed == null) {
                deleteQuiet(meta.getValue());
                deleteQuiet(bin);
                corruptPurges.incrementAndGet();
                continue;
            }
            index.put(id, parsed);
            totalBytes += parsed.totalBytes();
        }
    }

    private IndexEntry readMeta(Path metaPath, Path binPath, String id,
                                String originHash, String scopeName, long nowMs) {
        try {
            long metaSize = Files.size(metaPath);
            long binSize = Files.size(binPath);
            if (metaSize <= 0 || metaSize > MAX_META_BYTES || binSize <= 0 || binSize > maxEntryBytes) {
                return null;
            }
            String text = Files.readString(metaPath, StandardCharsets.UTF_8);
            Map<String, String> fields = new HashMap<>();
            for (String line : text.split("\n")) {
                if (line.isEmpty()) continue;
                int eq = line.indexOf('=');
                if (eq <= 0) return null;
                fields.put(line.substring(0, eq), line.substring(eq + 1));
            }
            if (!String.valueOf(FORMAT_VERSION).equals(fields.get("v"))) return null;
            String origin = safeOrigin(decode(fields.get("origin")));
            String scope = fields.get("scope");
            String key = decode(fields.get("key"));
            String variant = decode(fields.get("variant"));
            String sha256 = fields.get("sha256");
            if (origin == null || !originHash.equals(hash32(origin)) || !scopeName.equals(scope)
                    || key == null || key.isEmpty() || variant == null
                    || sha256 == null || sha256.length() != 64) {
                return null;
            }
            if (!id.equals(entryId(originHash, origin, scopeName, variant, key))) return null;
            long declaredSize = Long.parseLong(fields.get("size"));
            if (declaredSize != binSize) return null;
            long storedAt = Long.parseLong(fields.get("storedAt"));
            long lastAccess = Long.parseLong(fields.get("lastAccess"));
            long freshUntil = Long.parseLong(fields.get("freshUntil"));
            long maxAge = Long.parseLong(fields.get("maxAgeMs"));
            if (storedAt <= 0 || storedAt > nowMs + 60_000L || nowMs - storedAt > maxTtlMs) return null;
            boolean noCache = "1".equals(fields.get("noCache"));
            boolean mustRevalidate = "1".equals(fields.get("mustRevalidate"));
            boolean isPublic = "1".equals(fields.get("isPublic"));
            if (isPublic && !"public".equals(scopeName)) return null;
            if (!isPublic && !scopeName.startsWith("auth-")) return null;
            return new IndexEntry(id, originHash, scopeName, origin, key, variant,
                    binSize, metaSize, sha256, storedAt, lastAccess, freshUntil,
                    emptyToNull(decode(fields.get("etag"))),
                    emptyToNull(decode(fields.get("lastModified"))),
                    emptyToNull(decode(fields.get("contentType"))),
                    emptyToNull(decode(fields.get("vary"))),
                    noCache, mustRevalidate, isPublic, Math.max(0L, maxAge));
        } catch (IOException | RuntimeException error) {
            return null;
        }
    }

    private byte[] encodeMeta(String origin, String scope, String key, String variant,
                              long size, String sha256, long storedAtMs, long lastAccessMs,
                              long freshUntilMs, String etag, String lastModified,
                              String contentType, String vary, CachePolicy policy) {
        StringBuilder sb = new StringBuilder(256);
        sb.append("v=").append(FORMAT_VERSION).append('\n');
        sb.append("origin=").append(encode(origin)).append('\n');
        sb.append("scope=").append(scope).append('\n');
        sb.append("key=").append(encode(key)).append('\n');
        sb.append("variant=").append(encode(variant)).append('\n');
        sb.append("size=").append(size).append('\n');
        sb.append("sha256=").append(sha256).append('\n');
        sb.append("storedAt=").append(storedAtMs).append('\n');
        sb.append("lastAccess=").append(lastAccessMs).append('\n');
        sb.append("freshUntil=").append(freshUntilMs).append('\n');
        sb.append("etag=").append(encode(etag)).append('\n');
        sb.append("lastModified=").append(encode(lastModified)).append('\n');
        sb.append("contentType=").append(encode(contentType)).append('\n');
        sb.append("vary=").append(encode(vary)).append('\n');
        sb.append("noCache=").append(policy.noCache() ? '1' : '0').append('\n');
        sb.append("mustRevalidate=").append(policy.mustRevalidate() ? '1' : '0').append('\n');
        sb.append("isPublic=").append(policy.isPublic() ? '1' : '0').append('\n');
        sb.append("maxAgeMs=").append(policy.maxAgeMs()).append('\n');
        return sb.toString().getBytes(StandardCharsets.UTF_8);
    }

    private void sweepEmptyOrStaleAuthDirs(String keepOriginHash, String keepScopeDir) {
        if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(root)) return;
        try (DirectoryStream<Path> origins = Files.newDirectoryStream(root)) {
            for (Path originDir : origins) {
                String originName = originDir.getFileName().toString();
                if (!HEX32.matcher(originName).matches()
                        || Files.isSymbolicLink(originDir)
                        || !Files.isDirectory(originDir, LinkOption.NOFOLLOW_LINKS)) {
                    continue;
                }
                try (DirectoryStream<Path> scopes = Files.newDirectoryStream(originDir)) {
                    for (Path scopeDir : scopes) {
                        String scopeName = scopeDir.getFileName().toString();
                        if (AUTH_SCOPE_DIR.matcher(scopeName).matches()
                                && !(originName.equals(keepOriginHash) && scopeName.equals(keepScopeDir))) {
                            deleteDirectoryIfClean(scopeDir, true);
                        }
                    }
                } catch (IOException ignored) {
                }
                deleteDirectoryIfClean(originDir, false);
            }
        } catch (IOException ignored) {
        }
    }

    private void deleteEntryFiles(String originHash, String scopeDir, String id) {
        Path dir = scopeDirectory(originHash, scopeDir);
        deleteQuiet(dir.resolve(id + ".meta"));
        deleteQuiet(dir.resolve(id + ".bin"));
    }

    private void deleteDirectoryIfClean(Path dir, boolean deleteFiles) {
        if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(dir)) return;
        try {
            if (deleteFiles) {
                try (DirectoryStream<Path> stream = Files.newDirectoryStream(dir)) {
                    for (Path child : stream) {
                        if (!Files.isSymbolicLink(child) && Files.isRegularFile(child, LinkOption.NOFOLLOW_LINKS)) {
                            deleteQuiet(child);
                        }
                    }
                }
            }
            Files.deleteIfExists(dir);
        } catch (IOException ignored) {
        }
    }

    private Path originDirectory(String originHash) {
        return root.resolve(originHash);
    }

    private Path scopeDirectory(String originHash, String scopeDir) {
        return originDirectory(originHash).resolve(scopeDir);
    }

    private static void writeAtomic(Path target, byte[] bytes) throws IOException {
        Path tmp = target.resolveSibling(target.getFileName().toString() + ".tmp-" + UUID.randomUUID());
        try {
            Files.write(tmp, bytes);
            try {
                Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException ignored) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            deleteQuiet(tmp);
        }
    }

    private static void deleteQuiet(Path path) {
        try {
            if (Files.exists(path, LinkOption.NOFOLLOW_LINKS) && !Files.isSymbolicLink(path)) {
                Files.deleteIfExists(path);
            }
        } catch (IOException ignored) {
        }
    }

    private static String safeOrigin(String rawOrigin) {
        if (rawOrigin == null || rawOrigin.isBlank()) return null;
        try {
            return normalizeOrigin(URI.create(rawOrigin));
        } catch (IllegalArgumentException error) {
            return null;
        }
    }

    private static boolean isLiteralLoopbackHost(String host) {
        if (host.equals("::1") || host.equals("[::1]") || host.equals("0:0:0:0:0:0:0:1")
                || host.equals("[0:0:0:0:0:0:0:1]")) {
            return true;
        }
        var m = IPV4.matcher(host);
        if (!m.matches()) return false;
        int first = Integer.parseInt(m.group(1));
        for (int i = 1; i <= 4; i++) {
            if (Integer.parseInt(m.group(i)) > 255) return false;
        }
        return first == 127;
    }

    private static String authScopeDir(String token) {
        return "auth-" + hash32("auth:" + token);
    }

    private static String entryId(String originHash, String origin, String scope, String variant, String key) {
        return hash32(originHash + '\0' + origin + '\0' + scope + '\0' + variant + '\0' + key);
    }

    static String hash32(String input) {
        return sha256Hex(input.getBytes(StandardCharsets.UTF_8)).substring(0, 32);
    }

    static String sha256Hex(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(md.digest(data));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException("SHA-256 unavailable", error);
        }
    }

    private static String encode(String value) {
        if (value == null || value.isEmpty()) return "";
        return B64_ENC.encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    private static String decode(String encoded) {
        if (encoded == null) return null;
        if (encoded.isEmpty()) return "";
        return new String(B64_DEC.decode(encoded), StandardCharsets.UTF_8);
    }

    private static String emptyToNull(String value) {
        return (value == null || value.isEmpty()) ? null : value;
    }

    private static String sanitizeHeader(String value, int maxLen) {
        if (value == null) return null;
        String trimmed = value.trim();
        if (trimmed.isEmpty() || trimmed.length() > maxLen) return null;
        if (trimmed.indexOf('\r') >= 0 || trimmed.indexOf('\n') >= 0 || trimmed.indexOf('\0') >= 0) {
            return null;
        }
        return trimmed;
    }

    private static long safeAdd(long a, long b) {
        long sum = a + b;
        return sum < a ? Long.MAX_VALUE : sum;
    }

    static byte[] copyBounded(java.io.InputStream in, int maxBytes) throws IOException {
        byte[] buffer = new byte[8192];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > maxBytes) throw new IOException("Изображение слишком большое");
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }
}
