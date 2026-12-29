FROM node:24-alpine AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM oven/bun:1-alpine AS runtime
RUN apk add --no-cache ffmpeg
ENV NODE_ENV=production \
    MEDIA_CHAT_DB_DRIVER=postgres \
    MEDIA_CHAT_DATA=/var/lib/mediachat \
    MEDIA_CHAT_PORT=3210 \
    MEDIA_CHAT_BIND=0.0.0.0
WORKDIR /app/backend
COPY backend/package.json backend/bun.lock ./
RUN bun install --production --frozen-lockfile
COPY backend/ ./
COPY desktop/updater-public.json /app/desktop/updater-public.json
COPY --from=web-build /src/web/index.html /app/web/index.html
COPY --from=web-build /src/web/generated/ /app/web/generated/
COPY --from=web-build /src/web/src/OFL.txt /app/web/src/OFL.txt
COPY build/MediaChat.exe /app/build/MediaChat.exe
COPY build/libs/mediachat-0.1.0-preview.jar /app/build/libs/mediachat-0.1.0-preview.jar
RUN mkdir -p /var/lib/mediachat && chown -R bun:bun /var/lib/mediachat
EXPOSE 3210
VOLUME ["/var/lib/mediachat"]
USER bun
CMD ["bun", "run", "index.ts"]

FROM postgres:19-alpine AS backup
RUN apk add --no-cache python3
ENV MEDIA_CHAT_RESTORE_OWNER=1000:1000
WORKDIR /opt/mediachat
COPY ops/backup.py ./backup.py
ENTRYPOINT ["python3", "backup.py"]
