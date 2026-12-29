package dev.mediachat.client;

import dev.mediachat.client.WaterMediaBridge.Playback;
import dev.mediachat.client.WaterMediaBridge.PlaybackState;
import net.minecraft.client.Minecraft;
import org.watermedia.api.player.MRL;
import org.watermedia.api.player.MediaPlayer;
import org.watermedia.api.player.PlayerAPI;
import org.watermedia.api.player.SFXEngine;
import org.watermedia.api.util.MediaType;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class WaterMediaPlayback implements Playback {
    private static final ExecutorService RELEASE_POOL = Executors.newSingleThreadExecutor(task -> {
        Thread thread = new Thread(task, "MediaChat-WaterMediaRelease");
        thread.setDaemon(true);
        return thread;
    });

    private final Minecraft minecraft;
    private final Thread renderThread;
    private MRL mrl;
    private MediaPlayer player;
    private boolean retried;
    private boolean closed;
    private boolean muted;
    private boolean isImage;
    private boolean failed;
    private String statusText = "Загрузка медиа...";

    private WaterMediaPlayback(Minecraft minecraft, Thread renderThread, MRL mrl) {
        this.minecraft = minecraft;
        this.renderThread = renderThread;
        this.mrl = mrl;
    }

    static Playback open(String normalizedWaterUri) {
        Minecraft minecraft = Minecraft.getInstance();
        Thread renderThread = Thread.currentThread();
        if (minecraft == null || !minecraft.isSameThread()) {
            return failedState("Открытие медиа возможно только в потоке рендера");
        }
        try {
            MRL mrl = PlayerAPI.mrl(normalizedWaterUri);
            if (mrl.status().regenerable()) {
                mrl = mrl.reload();
            }
            WaterMediaPlayback playback = new WaterMediaPlayback(minecraft, renderThread, mrl);
            playback.tick();
            return playback;
        } catch (IllegalStateException | IllegalArgumentException | LinkageError failure) {
            return failedState(describe("WaterMedia не готов", failure));
        }
    }

    private static Playback failedState(String message) {
        PlaybackState state = new PlaybackState(
                message, true, false, false, false, 0L, 0, 0, 0L, 0L, false);
        return new Playback() {
            @Override public void tick() {}
            @Override public void togglePlay() {}
            @Override public void toggleMute() {}
            @Override public void stop() {}
            @Override public PlaybackState state() { return state; }
            @Override public void close() {}
        };
    }

    @Override
    public void tick() {
        if (closed) return;
        if (player != null) {
            updatePlayerStatus(player);
            return;
        }
        MRL current = mrl;
        if (current == null) return;
        MRL.Status status = current.status();
        switch (status) {
            case FETCHING -> {
                statusText = "Загрузка ссылки...";
                failed = false;
            }
            case LOADED -> startPlayer(current);
            case ERROR, BLOCKED, EXPIRED, FORGOTTEN -> {
                if (!retried && status.regenerable() && current.exception() == null) {
                    retried = true;
                    mrl = current.reload();
                    statusText = "Повторная загрузка...";
                    failed = false;
                } else {
                    mrl = null;
                    failed = true;
                    statusText = describe("Не удалось загрузить медиа", current.exception());
                }
            }
        }
    }

    private void startPlayer(MRL readyMrl) {
        MRL.Source source = readyMrl.source(0);
        if (source == null) {
            mrl = null;
            failed = true;
            statusText = "Источник медиа не найден";
            return;
        }
        isImage = source.type() == MediaType.IMAGE;
        MediaPlayer created = PlayerAPI.player(
                readyMrl,
                () -> PlayerAPI.glEngine(renderThread, minecraft),
                WaterMediaPlayback::createAudioEngine);
        if (created == null) {
            mrl = null;
            failed = true;
            statusText = "Не удалось создать плеер";
            return;
        }
        if (closed) {
            releaseAsync(created);
            return;
        }
        player = created;
        mrl = null;
        created.mute(muted);
        created.volume(muted ? 0 : 100);
        if (isImage) created.repeat(true);
        if (!created.start()) {
            failed = true;
            statusText = describe("Не удалось начать воспроизведение", created.exception());
        } else {
            updatePlayerStatus(created);
        }
    }

    private static SFXEngine createAudioEngine() {
        try {
            return PlayerAPI.jsEngine();
        } catch (LinkageError | RuntimeException ignored) {
            return null;
        }
    }

    private void updatePlayerStatus(MediaPlayer active) {
        MediaPlayer.Status status = active.status();
        switch (status) {
            case WAITING, LOADING -> {
                failed = false;
                statusText = "Подготовка...";
            }
            case BUFFERING -> {
                failed = false;
                statusText = "Буферизация...";
            }
            case PLAYING -> {
                failed = false;
                statusText = isImage ? "Изображение" : "Воспроизведение";
            }
            case PAUSED -> {
                failed = false;
                statusText = isImage ? "Изображение" : "Пауза";
            }
            case STOPPED -> {
                failed = false;
                statusText = "Остановлено";
            }
            case ENDED -> {
                failed = false;
                statusText = "Завершено";
            }
            case ERROR -> {
                failed = true;
                statusText = describe("Ошибка воспроизведения", active.exception());
            }
        }
    }

    @Override
    public void togglePlay() {
        MediaPlayer active = player;
        if (closed || active == null || active.error()) return;
        active.togglePlay();
        updatePlayerStatus(active);
    }

    @Override
    public void toggleMute() {
        muted = !muted;
        MediaPlayer active = player;
        if (active != null && !closed) {
            active.mute(muted);
            active.volume(muted ? 0 : 100);
        }
    }

    @Override
    public void stop() {
        MediaPlayer active = player;
        player = null;
        mrl = null;
        if (active != null) {
            releaseAsync(active);
        }
        failed = false;
        statusText = "Остановлено";
    }

    @Override
    public void close() {
        if (closed) return;
        closed = true;
        MediaPlayer active = player;
        player = null;
        mrl = null;
        if (active != null) {
            releaseAsync(active);
        }
    }

    @Override
    public PlaybackState state() {
        MediaPlayer active = player;
        if (active == null || closed) {
            return new PlaybackState(statusText, failed, false, false, muted, 0L, 0, 0, 0L, 0L, isImage);
        }
        long texture = (active.ended() || active.stopped() || active.error()) ? 0L : active.texture();
        return new PlaybackState(
                statusText,
                failed || active.error(),
                true,
                active.paused(),
                muted,
                texture,
                Math.max(0, active.width()),
                Math.max(0, active.height()),
                Math.max(0L, active.time()),
                Math.max(0L, active.duration()),
                isImage);
    }

    private static void releaseAsync(MediaPlayer target) {
        try {
            target.stop();
        } catch (RuntimeException | LinkageError ignored) {
        }
        RELEASE_POOL.execute(() -> {
            try {
                target.release();
            } catch (RuntimeException | LinkageError ignored) {
            }
        });
    }

    private static String describe(String prefix, Throwable error) {
        if (error == null || error.getMessage() == null || error.getMessage().isBlank()) {
            return prefix;
        }
        String detail = error.getMessage().replace('\n', ' ').replace('\r', ' ').strip();
        if (detail.length() > 80) detail = detail.substring(0, 77) + "...";
        return prefix + ": " + detail;
    }
}
