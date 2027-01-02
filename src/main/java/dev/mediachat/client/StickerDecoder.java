package dev.mediachat.client;

/** Owned by one playback worker. A null frame marks the end of one loop. */
interface StickerDecoder extends AutoCloseable {
    record Frame(byte[] rgba, int width, int height, int delayMs) {}
    Frame next() throws Exception;
    @Override void close();
}
