package dev.mediachat.client;

import org.bytedeco.ffmpeg.avcodec.AVCodecContext;
import org.bytedeco.ffmpeg.avcodec.AVPacket;
import org.bytedeco.ffmpeg.avutil.AVDictionary;
import org.bytedeco.ffmpeg.avutil.AVFrame;
import org.bytedeco.ffmpeg.global.avcodec;
import org.bytedeco.ffmpeg.global.avutil;
import org.bytedeco.ffmpeg.global.swscale;
import org.bytedeco.ffmpeg.swscale.SwsContext;
import org.bytedeco.javacpp.BytePointer;
import org.bytedeco.javacpp.DoublePointer;
import org.bytedeco.javacpp.IntPointer;
import org.bytedeco.javacpp.Pointer;
import org.bytedeco.javacpp.PointerPointer;

import java.io.IOException;

/** Supplies checked in-memory AV1 samples directly to FFmpeg without opening a native input. */
final class WaterStickerAvifDecoder extends WaterStickerDecoder {
    private static final int MAX_STEPS_PER_FRAME = 16;

    private byte[] bytes;
    private final WaterStickerAvifInput input;
    private AVCodecContext codec;
    private AVPacket packet;
    private AVFrame decoded;
    private SwsContext scaler;
    private BytePointer rgba;
    private PointerPointer<BytePointer> rgbaPlanes;
    private IntPointer strides;
    private int stride;
    private int format = -1;
    private int matrix;
    private int range;
    private int submitted;
    private boolean draining;
    private boolean hasSequence;

    private WaterStickerAvifDecoder(byte[] bytes, WaterStickerAvifInput input) {
        super(input.delays().length);
        this.bytes = bytes;
        this.input = input;
    }

    static StickerDecoder openAvif(byte[] bytes, long deadline) throws IOException {
        WaterStickerAvifInput input = WaterStickerAvifInput.inspect(bytes);
        if (input == null) return null;
        checkTime(deadline);
        var decoder = avcodec.avcodec_find_decoder_by_name("libdav1d");
        boolean dav1d = !missing(decoder);
        if (!dav1d) decoder = avcodec.avcodec_find_decoder_by_name("libaom-av1");
        if (missing(decoder)) return null;

        WaterStickerAvifDecoder sticker = new WaterStickerAvifDecoder(bytes, input);
        boolean ready = false;
        try {
            sticker.hasSequence = WaterStickerAv1Headers.check(input.config(), 4, input.config().length - 4, false);
            sticker.codec = avcodec.avcodec_alloc_context3(decoder);
            require(!missing(sticker.codec));
            sticker.codec.width(input.width()).height(input.height()).thread_count(1).thread_type(0)
                    .max_pixels((long) MAX_SIDE * MAX_SIDE).err_recognition(avcodec.AV_EF_EXPLODE);
            int configSize = input.config().length;
            Pointer config = avutil.av_mallocz(configSize + avcodec.AV_INPUT_BUFFER_PADDING_SIZE);
            require(!missing(config));
            BytePointer configBytes = new BytePointer(config);
            sticker.codec.extradata(configBytes).extradata_size(configSize);
            configBytes.put(input.config(), 0, configSize);
            if (dav1d) require(avutil.av_opt_set_int(sticker.codec.priv_data(), "max_frame_delay", 1, 0) >= 0);
            require(avcodec.avcodec_open2(sticker.codec, decoder, (AVDictionary) null) >= 0);
            sticker.packet = avcodec.av_packet_alloc();
            sticker.decoded = avutil.av_frame_alloc();
            require(!missing(sticker.packet) && !missing(sticker.decoded));
            checkTime(deadline);
            ready = true;
            return sticker;
        } finally {
            if (!ready) sticker.close();
        }
    }

    @Override
    Frame readFrame(int index, long deadline) throws IOException {
        int again = avutil.AVERROR_EAGAIN();
        for (int step = 0; step < MAX_STEPS_PER_FRAME; step++) {
            checkTime(deadline);
            int status = avcodec.avcodec_receive_frame(codec, decoded);
            if (status >= 0) {
                try {
                    checkTime(deadline);
                    return copyFrame(index);
                } finally {
                    avutil.av_frame_unref(decoded);
                }
            }
            if (status == avutil.AVERROR_EOF && draining) return null;
            require(status == again && !draining);
            if (submitted == input.sizes().length) {
                require(avcodec.avcodec_send_packet(codec, null) >= 0);
                draining = true;
            } else {
                sendSample();
            }
        }
        throw new IOException("AVIF sticker decoder exceeded its per-frame packet budget");
    }

    private void sendSample() throws IOException {
        int offset = input.offsets()[submitted];
        int size = input.sizes()[submitted];
        hasSequence = WaterStickerAv1Headers.check(bytes, offset, size, hasSequence);
        require(avcodec.av_new_packet(packet, size) >= 0);
        try {
            packet.data().put(bytes, offset, size);
            packet.pts(submitted).dts(submitted).duration(1L);
            require(avcodec.avcodec_send_packet(codec, packet) >= 0);
            submitted++;
        } finally {
            avcodec.av_packet_unref(packet);
        }
    }

    private Frame copyFrame(int index) throws IOException {
        int width = input.width();
        int height = input.height();
        require(index < input.delays().length && decoded.pts() == index
                && decoded.width() == width && decoded.height() == height && decoded.decode_error_flags() == 0);
        int nextMatrix = decoded.colorspace();
        if (nextMatrix == avutil.AVCOL_SPC_UNSPECIFIED) nextMatrix = input.matrix();
        int nextRange = decoded.color_range();
        if (nextRange == avutil.AVCOL_RANGE_UNSPECIFIED) nextRange = input.range();
        int transfer = decoded.color_trc();
        if (transfer == avutil.AVCOL_TRC_UNSPECIFIED) transfer = input.transfer();
        require(transfer != avutil.AVCOL_TRC_SMPTE2084 && transfer != avutil.AVCOL_TRC_ARIB_STD_B67);
        if (format < 0) {
            format = decoded.format();
            matrix = nextMatrix;
            range = nextRange;
            openScaler(width, height);
        } else {
            require(decoded.format() == format && nextMatrix == matrix && nextRange == range);
        }

        require(swscale.sws_scale(scaler, decoded.data(), decoded.linesize(), 0, height, rgbaPlanes, strides) == height);
        int rowBytes = width * 4;
        byte[] pixels = new byte[rowBytes * height];
        if (rowBytes == stride) {
            rgba.position(0).get(pixels, 0, pixels.length);
        } else {
            for (int row = 0; row < height; row++) rgba.position((long) row * stride).get(pixels, row * rowBytes, rowBytes);
            rgba.position(0);
        }
        return new Frame(pixels, width, height, input.delays()[index]);
    }

    private void openScaler(int width, int height) throws IOException {
        var descriptor = avutil.av_pix_fmt_desc_get(format);
        require(!missing(descriptor) && (descriptor.flags() & avutil.AV_PIX_FMT_FLAG_ALPHA) == 0);
        int coefficients = switch (matrix) {
            case avutil.AVCOL_SPC_RGB, avutil.AVCOL_SPC_UNSPECIFIED -> swscale.SWS_CS_DEFAULT;
            case avutil.AVCOL_SPC_BT709 -> swscale.SWS_CS_ITU709;
            case avutil.AVCOL_SPC_FCC -> swscale.SWS_CS_FCC;
            case avutil.AVCOL_SPC_BT470BG, avutil.AVCOL_SPC_SMPTE170M -> swscale.SWS_CS_ITU601;
            case avutil.AVCOL_SPC_SMPTE240M -> swscale.SWS_CS_SMPTE240M;
            case avutil.AVCOL_SPC_BT2020_NCL -> swscale.SWS_CS_BT2020;
            default -> throw new IOException("Unsupported AVIF color matrix");
        };
        scaler = swscale.sws_getContext(width, height, format, width, height, avutil.AV_PIX_FMT_RGBA,
                swscale.SWS_BILINEAR, null, null, (DoublePointer) null);
        require(!missing(scaler));
        IntPointer table = swscale.sws_getCoefficients(coefficients);
        require(swscale.sws_setColorspaceDetails(scaler, table, range == avutil.AVCOL_RANGE_JPEG ? 1 : 0,
                table, 1, 0, 1 << 16, 1 << 16) >= 0);
        stride = (width * 4 + 31) & ~31;
        rgba = new BytePointer((long) stride * height + 64);
        rgbaPlanes = new PointerPointer<>(4);
        rgbaPlanes.put(0, rgba).put(1, null).put(2, null).put(3, null);
        strides = new IntPointer(4);
        strides.put(0, stride).put(1, 0).put(2, 0).put(3, 0);
    }

    @Override
    void release() {
        bytes = null;
        if (!missing(scaler)) swscale.sws_freeContext(scaler);
        if (strides != null) strides.close();
        if (rgbaPlanes != null) rgbaPlanes.close();
        if (rgba != null) rgba.close();
        if (!missing(decoded)) avutil.av_frame_free(decoded);
        if (!missing(packet)) avcodec.av_packet_free(packet);
        if (!missing(codec)) avcodec.avcodec_free_context(codec);
    }

    private static boolean missing(Pointer pointer) {
        return pointer == null || pointer.isNull();
    }

    private static void require(boolean valid) throws IOException {
        if (!valid) throw new IOException("Invalid or unsupported AVIF sticker frame");
    }
}
