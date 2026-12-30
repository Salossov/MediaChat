package dev.mediachat.client;

import dev.mediachat.client.WaterMediaBridge.DecodedImage;
import org.bytedeco.ffmpeg.avcodec.AVCodec;
import org.bytedeco.ffmpeg.avcodec.AVCodecContext;
import org.bytedeco.ffmpeg.avcodec.AVCodecParameters;
import org.bytedeco.ffmpeg.avcodec.AVPacket;
import org.bytedeco.ffmpeg.avformat.AVFormatContext;
import org.bytedeco.ffmpeg.avformat.AVIOContext;
import org.bytedeco.ffmpeg.avformat.AVIOInterruptCB;
import org.bytedeco.ffmpeg.avformat.AVInputFormat;
import org.bytedeco.ffmpeg.avformat.AVStream;
import org.bytedeco.ffmpeg.avformat.Read_packet_Pointer_BytePointer_int;
import org.bytedeco.ffmpeg.avformat.Seek_Pointer_long_int;
import org.bytedeco.ffmpeg.avutil.AVDictionary;
import org.bytedeco.ffmpeg.avutil.AVDictionaryEntry;
import org.bytedeco.ffmpeg.avutil.AVFrame;
import org.bytedeco.ffmpeg.avutil.AVPixFmtDescriptor;
import org.bytedeco.ffmpeg.avutil.AVRational;
import org.bytedeco.ffmpeg.global.avcodec;
import org.bytedeco.ffmpeg.global.avformat;
import org.bytedeco.ffmpeg.global.avutil;
import org.bytedeco.ffmpeg.global.swscale;
import org.bytedeco.ffmpeg.swscale.SwsContext;
import org.bytedeco.javacpp.BytePointer;
import org.bytedeco.javacpp.DoublePointer;
import org.bytedeco.javacpp.IntPointer;
import org.bytedeco.javacpp.Pointer;
import org.bytedeco.javacpp.PointerPointer;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/**
 * Reflection-isolated adapter over WaterMedia 3.0.3's bundled FFmpeg 9.0.2 JavaCPP APIs
 * for decoding short, silent VP9 WebM derivatives from already-authorized in-memory bytes.
 *
 * <p>Security & resource properties:
 * <ul>
 *   <li>Uses a custom in-memory {@link AVIOContext} with {@code AVFMT_FLAG_CUSTOM_IO} and explicit
 *       {@code matroska,webm} demuxer — never receives URLs, bearer tokens, or credentials, never
 *       opens network protocols, and never writes temporary files to disk.</li>
 *   <li>Accepts only single-stream silent VP9 video WebM inputs (rejects audio/subtitle/extra streams).</li>
 *   <li>When container metadata declares {@code alpha_mode=1}, requires {@code libvpx-vp9} and verifies
 *       that decoded frames carry an alpha plane; otherwise returns {@code null} so the caller falls
 *       back to authenticated MCAN with alpha intact.</li>
 *   <li>Direct frame-by-frame decode to a bounded RGBA atlas reusing {@link AnimatedMedia}'s caps
 *       ({@code MAX_ATLAS_SIDE=2048}, {@code MAX_FRAMES=120}, {@code MAX_ATLAS_PIXELS=2_097_152}).
 *       All native FFmpeg contexts, callbacks, packets, frames, and swscale state are released in
 *       {@code finally} before {@code decode} returns (0 bytes of native decoder state retained).</li>
 * </ul>
 *
 * <p>Actual post-decode retention disclosure: the returned RGBA atlas is held by
 * {@link ChatImageCache} as one {@code DynamicTexture} ({@code NativeImage} off-heap + GL VRAM copy,
 * capped at 8 MiB per entry and 32 MiB total off-heap across {@code READY}); compressed WebM bytes
 * are held in {@link ChatMediaByteCache} (capped at 4 MiB/entry, 16 MiB total) and optionally in
 * origin/auth-isolated {@link ChatMediaDiskCache} when HTTP headers permit.
 */
final class WaterMediaVideoDecoder {
    private static final int IO_BUFFER_SIZE = 32 * 1024;
    private static final int SEEK_SET = 0;
    private static final int SEEK_CUR = 1;
    private static final int SEEK_END = 2;
    private static final int DEFAULT_DELAY_MS = 100;
    private static final int MIN_DELAY_MS = 10;
    private static final int MAX_DELAY_MS = 65_535;
    private static final int MAX_READ_PACKETS = 512;
    private static final int MAX_CONCURRENT_DECODES = 2;
    private static final long PERMIT_WAIT_MS = 500L;
    private static final String DEMUXER_NAME = "matroska,webm";
    private static final String ALPHA_DECODER_NAME = "libvpx-vp9";
    private static final Semaphore DECODE_PERMITS = new Semaphore(MAX_CONCURRENT_DECODES);

    private WaterMediaVideoDecoder() {
    }

    /**
     * Entry point invoked via reflection by {@link WaterMediaBridge}.
     * Caller verifies {@code CodecsAPI.ffmpegLoaded()} before loading this class.
     */
    static DecodedImage decode(byte[] bytes, int maxAtlasSide, int maxFrameSide, int maxFrames,
                               long maxAtlasPixels, int maxSourceBytes, long maxDurationMs,
                               long maxDecodeTimeMs) {
        return decodeInternal(bytes, maxAtlasSide, maxFrameSide, maxFrames,
                maxAtlasPixels, maxSourceBytes, maxDurationMs, maxDecodeTimeMs);
    }

    static DecodedImage decodeInternal(byte[] bytes, int maxAtlasSide, int maxFrameSide, int maxFrames,
                                       long maxAtlasPixels, int maxSourceBytes, long maxDurationMs,
                                       long maxDecodeTimeMs) {
        if (bytes == null || bytes.length == 0 || bytes.length > maxSourceBytes) return null;
        if (maxAtlasSide <= 0 || maxFrameSide <= 0 || maxFrames < 2
                || maxAtlasPixels <= 0 || maxDurationMs <= 0 || maxDecodeTimeMs <= 0) {
            return null;
        }
        if (!WaterMediaBridge.isWebm(bytes)) return null;

        boolean acquired;
        try {
            acquired = DECODE_PERMITS.tryAcquire(PERMIT_WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return null;
        }
        if (!acquired) return null;

        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxDecodeTimeMs);
        ByteCursor cursor = new ByteCursor(bytes);

        Pointer rawIoBuf = null;
        AVIOContext avioCtx = null;
        Read_packet_Pointer_BytePointer_int readCb = null;
        Seek_Pointer_long_int seekCb = null;
        AVIOInterruptCB.Callback_Pointer interruptCb = null;
        AVIOInterruptCB interruptStruct = null;
        AVFormatContext formatCtx = null;
        AVCodecContext codecCtx = null;
        AVPacket packet = null;
        AVFrame frame = null;
        SwsContext swsCtx = null;
        BytePointer rgbaBuf = null;
        PointerPointer<BytePointer> rgbaPlanes = null;
        IntPointer rgbaLineSize = null;

        try {
            AVInputFormat inputFormat = avformat.av_find_input_format(DEMUXER_NAME);
            if (isNull(inputFormat)) return null;

            rawIoBuf = avutil.av_malloc(IO_BUFFER_SIZE);
            if (isNull(rawIoBuf)) return null;
            BytePointer ioBufPtr = new BytePointer(rawIoBuf);

            readCb = new Read_packet_Pointer_BytePointer_int() {
                @Override
                public int call(Pointer opaque, BytePointer buf, int bufSize) {
                    if (System.nanoTime() >= deadlineNanos || Thread.currentThread().isInterrupted()) {
                        return avutil.AVERROR_EXIT();
                    }
                    return cursor.read(buf, bufSize);
                }
            };
            seekCb = new Seek_Pointer_long_int() {
                @Override
                public long call(Pointer opaque, long offset, int whence) {
                    if (System.nanoTime() >= deadlineNanos || Thread.currentThread().isInterrupted()) {
                        return -1L;
                    }
                    return cursor.seek(offset, whence);
                }
            };
            interruptCb = new AVIOInterruptCB.Callback_Pointer() {
                @Override
                public int call(Pointer opaque) {
                    return (System.nanoTime() >= deadlineNanos || Thread.currentThread().isInterrupted()) ? 1 : 0;
                }
            };

            avioCtx = avformat.avio_alloc_context(ioBufPtr, IO_BUFFER_SIZE, 0, null, readCb, null, seekCb);
            if (isNull(avioCtx)) return null;
            // Ownership of rawIoBuf transferred to avioCtx->buffer.
            rawIoBuf = null;

            formatCtx = avformat.avformat_alloc_context();
            if (isNull(formatCtx)) return null;

            interruptStruct = new AVIOInterruptCB();
            interruptStruct.callback(interruptCb);
            interruptStruct.opaque(null);
            formatCtx.interrupt_callback(interruptStruct);
            formatCtx.pb(avioCtx);
            formatCtx.flags(formatCtx.flags() | AVFormatContext.AVFMT_FLAG_CUSTOM_IO);
            formatCtx.max_streams(1);
            formatCtx.max_analyze_duration(TimeUnit.MILLISECONDS.toMicros(Math.min(maxDecodeTimeMs, 2_000L)));

            AVDictionary openOpts = null;
            int openRes = avformat.avformat_open_input(formatCtx, (String) null, inputFormat, openOpts);
            if (openRes < 0) {
                // FFmpeg frees AVFormatContext automatically when avformat_open_input fails.
                formatCtx = null;
                return null;
            }
            if (isTimedOut(deadlineNanos)) return null;

            if (avformat.avformat_find_stream_info(formatCtx, (AVDictionary) null) < 0) {
                return null;
            }
            if (isTimedOut(deadlineNanos)) return null;

            // Strictly silent single-stream VP9 video only (no audio, subtitles, attachments, or extra streams).
            if (formatCtx.nb_streams() != 1) return null;
            AVStream stream = formatCtx.streams(0);
            if (isNull(stream)) return null;
            AVCodecParameters codecpar = stream.codecpar();
            if (isNull(codecpar)) return null;
            if (codecpar.codec_type() != avutil.AVMEDIA_TYPE_VIDEO) return null;
            if (codecpar.codec_id() != avcodec.AV_CODEC_ID_VP9) return null;

            int codedWidth = codecpar.width();
            int codedHeight = codecpar.height();
            if (codedWidth <= 0 || codedHeight <= 0
                    || codedWidth > maxFrameSide || codedHeight > maxFrameSide
                    || codedWidth > maxAtlasSide || codedHeight > maxAtlasSide) {
                return null;
            }
            if ((long) codedWidth * codedHeight > maxAtlasPixels) return null;

            long formatDurationUs = formatCtx.duration();
            if (formatDurationUs > 0L && formatDurationUs != avutil.AV_NOPTS_VALUE) {
                long formatDurationMs = formatDurationUs / 1_000L;
                if (formatDurationMs > maxDurationMs) return null;
            }

            AVRational timeBaseRat = stream.time_base();
            double timeBase = isValidRational(timeBaseRat) ? avutil.av_q2d(timeBaseRat) : 0.001;
            long streamDuration = stream.duration();
            if (streamDuration > 0L && streamDuration != avutil.AV_NOPTS_VALUE) {
                long streamDurationMs = Math.round(streamDuration * timeBase * 1000.0);
                if (streamDurationMs > maxDurationMs) return null;
            }

            long declaredFrames = stream.nb_frames();
            if (declaredFrames > maxFrames) return null;

            boolean declaredAlpha = hasAlphaModeTag(stream.metadata());
            AVCodec decoder = avcodec.avcodec_find_decoder_by_name(ALPHA_DECODER_NAME);
            if (isNull(decoder)) {
                if (declaredAlpha) {
                    // Do not silently drop alpha using native vp9 decoder.
                    return null;
                }
                decoder = avcodec.avcodec_find_decoder(avcodec.AV_CODEC_ID_VP9);
            }
            if (isNull(decoder)) return null;

            codecCtx = avcodec.avcodec_alloc_context3(decoder);
            if (isNull(codecCtx)) return null;
            if (avcodec.avcodec_parameters_to_context(codecCtx, codecpar) < 0) return null;
            // Single-threaded bounded software decode keeps native memory predictable.
            codecCtx.thread_count(1);
            codecCtx.thread_type(0);
            codecCtx.max_pixels((long) maxFrameSide * maxFrameSide);

            if (avcodec.avcodec_open2(codecCtx, decoder, (AVDictionary) null) < 0) return null;

            packet = avcodec.av_packet_alloc();
            frame = avutil.av_frame_alloc();
            if (isNull(packet) || isNull(frame)) return null;

            double defaultFpsDurationMs = estimateFrameDelayMs(stream.avg_frame_rate(), stream.r_frame_rate());
            int eagain = avutil.AVERROR_EAGAIN();
            int eof = avutil.AVERROR_EOF;

            int frameWidth = 0;
            int frameHeight = 0;
            int srcPixFmt = -1;
            int frameBytes = 0;
            int rowBytes = 0;
            boolean hasAlpha = false;
            List<byte[]> frames = new ArrayList<>();
            List<Long> ptsMsList = new ArrayList<>();
            List<Long> rawDurMsList = new ArrayList<>();
            int packetsRead = 0;
            boolean sawEofPacket = false;

            while (true) {
                if (isTimedOut(deadlineNanos)) return null;

                int sendStatus;
                if (!sawEofPacket) {
                    if (++packetsRead > MAX_READ_PACKETS) return null;
                    int readStatus = avformat.av_read_frame(formatCtx, packet);
                    if (readStatus == eof) {
                        sawEofPacket = true;
                        sendStatus = avcodec.avcodec_send_packet(codecCtx, null);
                    } else if (readStatus < 0) {
                        return null;
                    } else {
                        try {
                            if (packet.stream_index() != 0) continue;
                            sendStatus = avcodec.avcodec_send_packet(codecCtx, packet);
                        } finally {
                            avcodec.av_packet_unref(packet);
                        }
                    }
                    if (sendStatus < 0 && sendStatus != eof && sendStatus != eagain) {
                        return null;
                    }
                }

                while (true) {
                    if (isTimedOut(deadlineNanos)) return null;
                    int recvStatus = avcodec.avcodec_receive_frame(codecCtx, frame);
                    if (recvStatus == eagain) break;
                    if (recvStatus == eof) {
                        // All buffered frames drained.
                        return assembleAtlas(frames, ptsMsList, rawDurMsList, defaultFpsDurationMs,
                                frameWidth, frameHeight, hasAlpha, maxAtlasSide, maxFrames,
                                maxAtlasPixels, maxDurationMs);
                    }
                    if (recvStatus < 0) return null;
                    try {
                        int fw = frame.width();
                        int fh = frame.height();
                        int fmt = frame.format();
                        if (fw <= 0 || fh <= 0 || fw > maxFrameSide || fh > maxFrameSide) return null;
                        if (frameWidth == 0) {
                            frameWidth = fw;
                            frameHeight = fh;
                            srcPixFmt = fmt;
                            long fb = (long) frameWidth * frameHeight * 4L;
                            if (fb <= 0L || fb > Integer.MAX_VALUE) return null;
                            if ((long) frameWidth * frameHeight > maxAtlasPixels) return null;
                            frameBytes = (int) fb;
                            rowBytes = frameWidth * 4;

                            AVPixFmtDescriptor desc = avutil.av_pix_fmt_desc_get(srcPixFmt);
                            hasAlpha = !isNull(desc) && (desc.flags() & avutil.AV_PIX_FMT_FLAG_ALPHA) != 0;
                            if (declaredAlpha && !hasAlpha) {
                                // Alpha fidelity check failed: abort so caller uses MCAN fallback.
                                return null;
                            }

                            swsCtx = swscale.sws_getContext(
                                    frameWidth, frameHeight, srcPixFmt,
                                    frameWidth, frameHeight, avutil.AV_PIX_FMT_RGBA,
                                    swscale.SWS_BILINEAR, null, null, (DoublePointer) null);
                            if (isNull(swsCtx)) return null;

                            rgbaBuf = new BytePointer(frameBytes);
                            rgbaPlanes = new PointerPointer<>(4);
                            rgbaPlanes.put(0, rgbaBuf);
                            rgbaLineSize = new IntPointer(4);
                            rgbaLineSize.put(0, rowBytes);
                        } else if (fw != frameWidth || fh != frameHeight || fmt != srcPixFmt) {
                            // Reject mid-stream geometry/format changes.
                            return null;
                        }

                        int nextCount = frames.size() + 1;
                        if (nextCount > maxFrames) return null;
                        if (nextCount >= 2
                                && AnimatedMedia.chooseColumns(frameWidth, frameHeight, nextCount,
                                maxAtlasSide, maxAtlasPixels) == 0) {
                            return null;
                        }

                        int scaledH = swscale.sws_scale(
                                swsCtx,
                                frame.data(),
                                frame.linesize(),
                                0,
                                frameHeight,
                                rgbaPlanes,
                                rgbaLineSize);
                        if (scaledH != frameHeight) return null;

                        byte[] copy = new byte[frameBytes];
                        rgbaBuf.position(0);
                        rgbaBuf.get(copy, 0, frameBytes);
                        frames.add(copy);

                        long pts = frame.best_effort_timestamp();
                        if (pts == avutil.AV_NOPTS_VALUE) pts = frame.pts();
                        long ptsMs = (pts != avutil.AV_NOPTS_VALUE)
                                ? Math.round(pts * timeBase * 1000.0)
                                : -1L;
                        long dur = frame.duration();
                        long durMs = (dur > 0L) ? Math.round(dur * timeBase * 1000.0) : -1L;
                        ptsMsList.add(ptsMs);
                        rawDurMsList.add(durMs);

                        // Early abort on cumulative duration overflow when timestamps are monotonic.
                        if (ptsMsList.size() >= 2 && ptsMs >= 0L && ptsMsList.get(0) >= 0L) {
                            long spanMs = ptsMs - ptsMsList.get(0);
                            if (spanMs > maxDurationMs) return null;
                        }
                    } finally {
                        avutil.av_frame_unref(frame);
                    }
                }
            }
        } catch (RuntimeException | LinkageError ignored) {
            return null;
        } finally {
            // Strict teardown order: swscale -> frames/packets -> codec -> format -> avio -> callbacks.
            if (!isNull(swsCtx)) swscale.sws_freeContext(swsCtx);
            if (rgbaLineSize != null) rgbaLineSize.close();
            if (rgbaPlanes != null) rgbaPlanes.close();
            if (rgbaBuf != null) rgbaBuf.close();
            if (!isNull(frame)) avutil.av_frame_free(frame);
            if (!isNull(packet)) avcodec.av_packet_free(packet);
            if (!isNull(codecCtx)) avcodec.avcodec_free_context(codecCtx);
            if (!isNull(formatCtx)) {
                avformat.avformat_close_input(formatCtx);
            }
            if (!isNull(avioCtx)) {
                BytePointer buffer = avioCtx.buffer();
                if (!isNull(buffer)) {
                    avutil.av_free(buffer);
                    avioCtx.buffer(null);
                }
                avformat.avio_context_free(avioCtx);
            } else if (!isNull(rawIoBuf)) {
                avutil.av_free(rawIoBuf);
            }
            if (readCb != null) readCb.close();
            if (seekCb != null) seekCb.close();
            if (interruptCb != null) interruptCb.close();
            if (interruptStruct != null) interruptStruct.close();
            DECODE_PERMITS.release();
        }
    }

    private static DecodedImage assembleAtlas(List<byte[]> frames, List<Long> ptsMsList,
                                              List<Long> rawDurMsList, double defaultFpsDurationMs,
                                              int frameWidth, int frameHeight, boolean hasAlpha,
                                              int maxAtlasSide, int maxFrames,
                                              long maxAtlasPixels, long maxDurationMs) {
        int frameCount = frames.size();
        // Require >= 2 frames for an animated WebM derivative; otherwise fall back to MCAN/static.
        if (frameCount < 2 || frameCount > maxFrames || frameWidth <= 0 || frameHeight <= 0) {
            return null;
        }
        int[] durationsMs = computeDurationsMs(ptsMsList, rawDurMsList, defaultFpsDurationMs);
        long totalDurationMs = 0L;
        for (int delay : durationsMs) {
            totalDurationMs += delay;
            if (totalDurationMs > maxDurationMs) return null;
        }

        int columns = AnimatedMedia.chooseColumns(frameWidth, frameHeight, frameCount, maxAtlasSide, maxAtlasPixels);
        if (columns == 0) return null;
        int rows = (frameCount + columns - 1) / columns;
        int atlasWidth = columns * frameWidth;
        int atlasHeight = rows * frameHeight;
        long atlasBytesLong = (long) atlasWidth * atlasHeight * 4L;
        if (atlasBytesLong <= 0L || atlasBytesLong > Integer.MAX_VALUE) return null;

        byte[] atlas = new byte[(int) atlasBytesLong];
        int rowBytes = frameWidth * 4;
        for (int index = 0; index < frameCount; index++) {
            byte[] src = frames.get(index);
            int destX = (index % columns) * frameWidth;
            int destY = (index / columns) * frameHeight;
            for (int y = 0; y < frameHeight; y++) {
                System.arraycopy(src, y * rowBytes, atlas, ((destY + y) * atlasWidth + destX) * 4, rowBytes);
            }
        }
        String label = hasAlpha ? "WEBM/VP9+alpha" : "WEBM/VP9";
        return new DecodedImage(label, atlasWidth, atlasHeight, frameWidth, frameHeight,
                columns, durationsMs, atlas);
    }

    private static int[] computeDurationsMs(List<Long> ptsMsList, List<Long> rawDurMsList,
                                              double defaultFpsDurationMs) {
        int n = ptsMsList.size();
        int[] out = new int[n];
        int fallback = normalizeDelayMs(Math.round(defaultFpsDurationMs > 0.0 ? defaultFpsDurationMs : DEFAULT_DELAY_MS));
        for (int i = 0; i < n; i++) {
            long delay = -1L;
            if (i + 1 < n) {
                long cur = ptsMsList.get(i);
                long next = ptsMsList.get(i + 1);
                if (cur >= 0L && next > cur) {
                    delay = next - cur;
                }
            }
            if (delay <= 0L) {
                long rawDur = rawDurMsList.get(i);
                if (rawDur > 0L) delay = rawDur;
            }
            if (delay <= 0L) {
                delay = (i > 0) ? out[i - 1] : fallback;
            }
            out[i] = normalizeDelayMs(delay);
        }
        return out;
    }

    private static int normalizeDelayMs(long rawDelayMs) {
        if (rawDelayMs <= 0L) return DEFAULT_DELAY_MS;
        if (rawDelayMs < MIN_DELAY_MS) return MIN_DELAY_MS;
        if (rawDelayMs > MAX_DELAY_MS) return MAX_DELAY_MS;
        return (int) rawDelayMs;
    }

    private static boolean hasAlphaModeTag(AVDictionary metadata) {
        if (isNull(metadata)) return false;
        AVDictionaryEntry entry = avutil.av_dict_get(metadata, "alpha_mode", null, 0);
        if (isNull(entry)) return false;
        BytePointer value = entry.value();
        if (isNull(value)) return false;
        String text = value.getString();
        return text != null && "1".equals(text.trim());
    }

    private static double estimateFrameDelayMs(AVRational avg, AVRational nominal) {
        if (isValidRational(avg)) {
            double fps = avutil.av_q2d(avg);
            if (fps >= 0.5 && fps <= 120.0) return 1000.0 / fps;
        }
        if (isValidRational(nominal)) {
            double fps = avutil.av_q2d(nominal);
            if (fps >= 0.5 && fps <= 120.0) return 1000.0 / fps;
        }
        return DEFAULT_DELAY_MS;
    }

    private static boolean isValidRational(AVRational r) {
        return !isNull(r) && r.num() > 0 && r.den() > 0;
    }

    private static boolean isTimedOut(long deadlineNanos) {
        return System.nanoTime() >= deadlineNanos || Thread.currentThread().isInterrupted();
    }

    private static boolean isNull(Pointer p) {
        return p == null || p.isNull();
    }

    private static final class ByteCursor {
        private final byte[] data;
        private int pos;

        ByteCursor(byte[] data) {
            this.data = data;
        }

        int read(BytePointer dst, int requested) {
            if (requested <= 0 || dst == null || dst.isNull()) return 0;
            if (pos >= data.length) return avutil.AVERROR_EOF;
            int count = Math.min(requested, data.length - pos);
            dst.position(0);
            dst.put(data, pos, count);
            pos += count;
            return count;
        }

        long seek(long offset, int whence) {
            if ((whence & avformat.AVSEEK_SIZE) != 0) {
                return data.length;
            }
            int mode = whence & ~avformat.AVSEEK_FORCE;
            long target = switch (mode) {
                case SEEK_SET -> offset;
                case SEEK_CUR -> (long) pos + offset;
                case SEEK_END -> (long) data.length + offset;
                default -> -1L;
            };
            if (target < 0L || target > data.length) return -1L;
            pos = (int) target;
            return target;
        }
    }
}
