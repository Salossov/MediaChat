ARG WEB_STAGE=web-build

FROM node:24-alpine AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM scratch AS web-prebuilt
COPY build/web/ /src/web/

FROM ${WEB_STAGE} AS web-assets

FROM alpine:3.24 AS avif-build
RUN apk add --no-cache build-base dav1d-dev libvpx-dev nasm pkgconf xz
WORKDIR /src
RUN wget -q https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz && \
    echo "d022bc5c703219fa686f9b9a1cba8679dedf4a17fb6cbe585405a036375531fbf98b94ed6695c7876979b06c4f50c86ac45e5df98eadc6d2d4303483e3c1f3bb  ffmpeg-8.1.4.tar.xz" | sha512sum -c - && \
    tar -xf ffmpeg-8.1.4.tar.xz --strip-components=1
RUN ./configure --prefix=/opt/avif --disable-everything --disable-autodetect --disable-network \
    --disable-doc --disable-debug --disable-ffplay --disable-static --enable-shared --enable-small \
    --enable-libdav1d --enable-libvpx --enable-decoder=libdav1d,vp9,vp8,h264,hevc,mpeg4,mjpeg --enable-parser=av1,vp9,vp8,h264,hevc,mpeg4video,mjpeg \
    --enable-demuxer=mov,matroska,avi --enable-protocol=pipe,file --enable-encoder=rawvideo,libvpx_vp9,mjpeg \
    --enable-muxer=rawvideo,webm,image2pipe --enable-bsf=vp9_superframe,vp9_superframe_split \
    --enable-filter=scale,format,null,buffer,buffersink,setpts,alphamerge && \
    make -j4 && make install-progs install-libs && cp COPYING.LGPLv2.1 /opt/avif/

FROM oven/bun:1-alpine AS deps
WORKDIR /app/backend
COPY backend/package.json backend/bun.lock ./
RUN bun install --production --frozen-lockfile && \
    rm -rf node_modules/typescript node_modules/bun-types node_modules/@types node_modules/undici-types \
        node_modules/@img/sharp-linux-* node_modules/@img/sharp-libvips-linux-*

FROM oven/bun:1-alpine AS runtime
RUN apk add --no-cache libdav1d libvpx ffmpeg
COPY --from=avif-build /opt/avif/ /usr/local/
ENV NODE_ENV=production \
    MEDIA_CHAT_HLS_FFMPEG=/usr/bin/ffmpeg \
    MEDIA_CHAT_HLS_FFPROBE=/usr/bin/ffprobe \
    MEDIA_CHAT_HLS_LIBRARY_PATH=/usr/lib \
    MEDIA_CHAT_DB_DRIVER=postgres \
    MEDIA_CHAT_DATA=/var/lib/mediachat \
    MEDIA_CHAT_PORT=3210 \
    MEDIA_CHAT_BIND=0.0.0.0
WORKDIR /app/backend
COPY --from=deps /app/backend/node_modules/ ./node_modules/
COPY backend/*.ts backend/schema.sql backend/package.json ./
COPY LICENSE /app/LICENSE
COPY desktop/updater-public.json /app/desktop/updater-public.json
COPY desktop/version.txt /app/desktop/version.txt
COPY --from=web-assets /src/web/index.html /app/web/index.html
COPY --from=web-assets /src/web/generated/ /app/web/generated/
COPY --from=web-assets /src/web/src/OFL.txt /app/web/src/OFL.txt
COPY build/MediaChat.exe /app/build/MediaChat.exe
COPY build/libs/mediachat.jar /app/build/libs/mediachat.jar
RUN mkdir -p /var/lib/mediachat && chown -R bun:bun /var/lib/mediachat
EXPOSE 3210
USER bun
CMD ["bun", "run", "index.ts"]

FROM postgres:19-alpine AS backup
RUN apk add --no-cache python3
ENV MEDIA_CHAT_RESTORE_OWNER=1000:1000
WORKDIR /opt/mediachat
COPY LICENSE ./
COPY ops/backup.py ./backup.py
ENTRYPOINT ["python3", "backup.py"]
