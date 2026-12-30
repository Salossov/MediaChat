package dev.mediachat.client;

import dev.mediachat.client.ChatConnectionStatus.ChatOpenDecision;
import dev.mediachat.client.ChatConnectionStatus.Snapshot;
import dev.mediachat.client.ChatConnectionStatus.State;
import dev.mediachat.client.ChatConnectionStatus.StatusInfo;
import java.io.IOException;
import java.util.Objects;

public final class ChatOpenDiagnosticsTest {
    private static int passed;

    private ChatOpenDiagnosticsTest() {
    }

    public static void main(String[] args) {
        testConnectionStatusResolution();
        testSafeErrorSummary();
        testLogDeduplicationAndSanitization();
        testChatOpenDecisions();
        testKeyRecencyWindow();
        System.out.println("PASS: " + passed + " checks");
    }

    private static void testConnectionStatusResolution() {
        Object connA = new Object();
        Object connB = new Object();

        StatusInfo noWorld = ChatConnectionStatus.resolve(false, false, false, false, connA, false, false, Snapshot.NONE);
        assertEquals(State.DISCONNECTED, noWorld.state(), "no world -> DISCONNECTED");

        StatusInfo noConn = ChatConnectionStatus.resolve(true, false, false, true, null, true, false, Snapshot.NONE);
        assertEquals(State.DISCONNECTED, noConn.state(), "null connection -> DISCONNECTED");

        StatusInfo sp = ChatConnectionStatus.resolve(true, true, false, false, connA, false, false, Snapshot.NONE);
        assertEquals(State.SINGLEPLAYER, sp.state(), "singleplayer -> SINGLEPLAYER");

        Snapshot pendingA = new Snapshot(connA, State.PENDING, "");
        StatusInfo ready = ChatConnectionStatus.resolve(true, false, true, true, connA, true, false, pendingA);
        assertEquals(State.READY, ready.state(), "available overrides pending -> READY");

        StatusInfo pending = ChatConnectionStatus.resolve(true, false, false, true, connA, true, false, pendingA);
        assertEquals(State.PENDING, pending.state(), "matching pending -> PENDING");

        StatusInfo stalePending = ChatConnectionStatus.resolve(true, false, false, true, connB, true, false, pendingA);
        assertEquals(State.NO_CHALLENGE, stalePending.state(), "stale pending from connA ignored on connB");

        Snapshot untrustedA = new Snapshot(connA, State.UNTRUSTED, "remote 1.2.3.4:25565 not in trustedServers");
        StatusInfo untrusted = ChatConnectionStatus.resolve(true, false, false, false, connA, true, false, untrustedA);
        assertEquals(State.UNTRUSTED, untrusted.state(), "matching untrusted -> UNTRUSTED");
        assertTrue(untrusted.diagnosticLine().contains("1.2.3.4:25565"), "untrusted diagnostic includes detail");

        StatusInfo staleUntrusted = ChatConnectionStatus.resolve(true, false, false, false, connB, true, false, untrustedA);
        assertEquals(State.NO_CHALLENGE, staleUntrusted.state(), "stale untrusted ignored on new connection");

        Snapshot authFailedA = new Snapshot(connA, State.AUTH_FAILED, "MediaChat HTTP 401");
        StatusInfo authFailed = ChatConnectionStatus.resolve(true, false, false, true, connA, true, false, authFailedA);
        assertEquals(State.AUTH_FAILED, authFailed.state(), "matching auth failed -> AUTH_FAILED");
        assertTrue(authFailed.diagnosticLine().contains("HTTP 401"), "auth failed includes HTTP status");

        StatusInfo noSession = ChatConnectionStatus.resolve(true, false, false, false, connA, false, false, Snapshot.NONE);
        assertEquals(State.NO_SESSION, noSession.state(), "no session/broker/env -> NO_SESSION");

        StatusInfo noChallengeWithBroker = ChatConnectionStatus.resolve(true, false, false, false, connA, true, false, Snapshot.NONE);
        assertEquals(State.NO_CHALLENGE, noChallengeWithBroker.state(), "broker configured without challenge -> NO_CHALLENGE");

        StatusInfo noChallengeWithSession = ChatConnectionStatus.resolve(true, false, false, true, connA, false, false, Snapshot.NONE);
        assertEquals(State.NO_CHALLENGE, noChallengeWithSession.state(), "session without challenge -> NO_CHALLENGE");
    }

    private static void testSafeErrorSummary() {
        assertEquals("MediaChat HTTP 401",
                ChatConnectionStatus.safeErrorSummary(new RuntimeException(new IllegalStateException("MediaChat HTTP 401"))),
                "preserves MediaChat HTTP status");
        assertEquals("Local broker did not respond",
                ChatConnectionStatus.safeErrorSummary(new IOException("Local broker did not respond")),
                "preserves known safe broker error");
        assertEquals("IllegalArgumentException",
                ChatConnectionStatus.safeErrorSummary(new RuntimeException(new IllegalArgumentException("secret-token-12345"))),
                "strips arbitrary exception message to root class name");
    }

    private static void testLogDeduplicationAndSanitization() {
        ChatConnectionStatus.reset();
        assertTrue(ChatConnectionStatus.markLoggedOnce("test:key:1"), "first log allowed");
        assertFalse(ChatConnectionStatus.markLoggedOnce("test:key:1"), "duplicate log suppressed");
        assertTrue(ChatConnectionStatus.markLoggedOnce("test:key:2"), "distinct key allowed");
        ChatConnectionStatus.reset();
        assertTrue(ChatConnectionStatus.markLoggedOnce("test:key:1"), "reset clears dedup state");

        assertEquals("a b c", ChatConnectionStatus.sanitizeDetail("a\r\nb\tc"), "newlines and tabs flattened");
        assertEquals(160, ChatConnectionStatus.sanitizeDetail("x".repeat(220)).length(), "detail length capped");
    }

    private static void testChatOpenDecisions() {
        assertEquals(ChatOpenDecision.IGNORE,
                ChatConnectionStatus.evaluateChatOpen(false, true, true, true, false, "", true, false, false, true),
                "no world -> IGNORE");
        assertEquals(ChatOpenDecision.IGNORE,
                ChatConnectionStatus.evaluateChatOpen(true, true, false, false, false, "", true, false, false, true),
                "non-chat screen -> IGNORE");
        assertEquals(ChatOpenDecision.VANILLA_IN_BED,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, false, true, "", true, false, false, true),
                "InBedChatScreen stays vanilla");
        assertEquals(ChatOpenDecision.VANILLA_UNAVAILABLE,
                ChatConnectionStatus.evaluateChatOpen(true, false, true, true, false, "", true, false, false, true),
                "unavailable -> VANILLA_UNAVAILABLE");
        assertEquals(ChatOpenDecision.OPEN_MEDIACHAT,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, "", false, false, false, true),
                "exact ChatScreen with empty initial opens MediaChat");
        assertEquals(ChatOpenDecision.VANILLA_PREFILLED,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, "/", true, false, false, true),
                "slash command stays vanilla");
        assertEquals(ChatOpenDecision.VANILLA_PREFILLED,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, "/msg Steve ", true, false, false, true),
                "prefilled command stays vanilla");
        assertEquals(ChatOpenDecision.OPEN_MEDIACHAT,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, "", false, true, false, true),
                "exact ChatScreen with empty initial ignores stale command key");
        assertEquals(ChatOpenDecision.OPEN_MEDIACHAT,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, false, false, "", false, false, false, true),
                "modded ChatScreen subclass with empty initial opens MediaChat");
        assertEquals(ChatOpenDecision.VANILLA_COMMAND_KEY,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, false, false, "", false, true, false, true),
                "modded ChatScreen subclass respects command key");
        assertEquals(ChatOpenDecision.VANILLA_PREFILLED,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, false, false, "/help", true, false, false, true),
                "modded ChatScreen subclass preserves prefilled text");
        assertEquals(ChatOpenDecision.OPEN_MEDIACHAT,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, null, true, false, false, true),
                "null initial fallback opens MediaChat when chat key active");
        assertEquals(ChatOpenDecision.VANILLA_KEY_FALLBACK,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, null, false, false, false, true),
                "null initial fallback keeps vanilla when chat key inactive");
        assertEquals(ChatOpenDecision.VANILLA_KEY_FALLBACK,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, null, true, true, false, true),
                "null initial fallback keeps vanilla when command key active");
        assertEquals(ChatOpenDecision.CANCEL_DUPLICATE,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, "", true, false, true, false),
                "reopening while ChatPreview active cancels duplicate");
        assertEquals(ChatOpenDecision.IGNORE,
                ChatConnectionStatus.evaluateChatOpen(true, true, true, true, false, "", true, false, false, false),
                "other current screen -> IGNORE");
    }

    private static void testKeyRecencyWindow() {
        assertFalse(ChatConnectionStatus.isKeyRecent(0L, 1_000_000_000L), "zero timestamp not recent");
        assertTrue(ChatConnectionStatus.isKeyRecent(1_000_000_000L, 1_100_000_000L), "100ms elapsed is recent");
        assertTrue(ChatConnectionStatus.isKeyRecent(1_000_000_000L, 1_250_000_000L), "250ms boundary is recent");
        assertFalse(ChatConnectionStatus.isKeyRecent(1_000_000_000L, 1_250_000_001L), "250ms+1ns expired");
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) throw new AssertionError("Expected true: " + label);
        passed++;
    }

    private static void assertFalse(boolean condition, String label) {
        if (condition) throw new AssertionError("Expected false: " + label);
        passed++;
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (!Objects.equals(expected, actual)) {
            throw new AssertionError(label + ": expected <" + expected + "> but got <" + actual + ">");
        }
        passed++;
    }
}
