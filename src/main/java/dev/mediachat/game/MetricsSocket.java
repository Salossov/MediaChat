package dev.mediachat.game;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;

public final class MetricsSocket implements AutoCloseable {
    private static final int MAX_REPLY_CHARS = 256;
    private final String bearer;
    private Connection connection;
    private boolean closed;

    public MetricsSocket(String bearer) {
        this.bearer = bearer;
    }

    public synchronized CompletableFuture<Integer> send(JsonObject sample) {
        if (closed || (connection != null && connection.reply != null)) {
            return CompletableFuture.failedFuture(new IOException("Metrics socket is busy or closed"));
        }
        if (connection == null) connection = new Connection();
        Connection current = connection;
        var reply = new CompletableFuture<Integer>();
        current.reply = reply;
        String payload = sample.toString();
        reply.orTimeout(10, TimeUnit.SECONDS).whenComplete((status, error) -> {
            synchronized (MetricsSocket.this) {
                if (current.reply == reply) current.reply = null;
                if (error != null) closeConnection(current, error);
            }
        });
        if (current.socket != null) {
            send(current, payload);
        } else {
            GameApi.openMetricsSocket(bearer, current).whenComplete((socket, error) -> {
                synchronized (MetricsSocket.this) {
                    if (connection != current) {
                        if (socket != null) socket.abort();
                    } else if (error != null) {
                        closeConnection(current, error);
                    } else {
                        current.socket = socket;
                        send(current, payload);
                    }
                }
            });
        }
        return reply;
    }

    private void send(Connection current, String payload) {
        try {
            current.socket.sendText(payload, true).whenComplete((socket, error) -> {
                if (error != null) current.onError(socket, error);
            });
        } catch (RuntimeException error) {
            closeConnection(current, error);
        }
    }

    private void closeConnection(Connection current, Throwable error) {
        if (connection != current) return;
        connection = null;
        if (current.socket != null) current.socket.abort();
        if (current.reply != null) current.reply.completeExceptionally(error);
    }

    @Override
    public synchronized void close() {
        closed = true;
        if (connection != null) closeConnection(connection, new IOException("Metrics socket was closed"));
    }

    private static int replyStatus(String raw) {
        var result = JsonParser.parseString(raw).getAsJsonObject();
        var ok = result.getAsJsonPrimitive("ok");
        if (ok != null && ok.isBoolean()) {
            if (ok.getAsBoolean()) return 200;
            var status = result.getAsJsonPrimitive("status");
            if (status != null && status.isNumber()) {
                int code = status.getAsBigDecimal().intValueExact();
                if (code >= 400 && code <= 599) return code;
            }
        }
        throw new IllegalArgumentException("Invalid metrics socket reply");
    }

    private final class Connection implements WebSocket.Listener {
        private final StringBuilder fragments = new StringBuilder();
        private CompletableFuture<Integer> reply;
        private WebSocket socket;

        @Override
        public CompletionStage<?> onText(WebSocket socket, CharSequence data, boolean last) {
            synchronized (MetricsSocket.this) {
                if (connection != this) return null;
                try {
                    if (reply == null || data.length() > MAX_REPLY_CHARS - fragments.length()) {
                        throw new IOException("Unexpected metrics socket reply");
                    }
                    fragments.append(data);
                    if (last) {
                        int status = replyStatus(fragments.toString());
                        fragments.setLength(0);
                        CompletableFuture<Integer> pending = reply;
                        reply = null;
                        pending.complete(status);
                    }
                    socket.request(1);
                } catch (IOException | RuntimeException error) {
                    closeConnection(this, error);
                }
            }
            return null;
        }

        @Override
        public CompletionStage<?> onBinary(WebSocket socket, ByteBuffer data, boolean last) {
            onError(socket, new IOException("Expected a text metrics socket reply"));
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket socket, int statusCode, String reason) {
            onError(socket, new IOException("Metrics server closed the connection"));
            return null;
        }

        @Override
        public void onError(WebSocket socket, Throwable error) {
            synchronized (MetricsSocket.this) {
                closeConnection(this, error);
            }
        }
    }
}
