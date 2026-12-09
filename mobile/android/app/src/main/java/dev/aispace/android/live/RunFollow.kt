package dev.aispace.android.live

import dev.aispace.android.core.ChatActivity
import dev.aispace.android.core.ChatReply
import dev.aispace.android.core.SSEMessage
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.SpacePath
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import java.io.IOException

/**
 * Following one agent run's events into a [ChatReply], for the agent chat and the Orders desk
 * (src/web/run-follow.ts): the events stream is read from [first] (the answer that started the
 * turn) or from the run's replay, a stream that breaks is opened again from the last event seen,
 * at most [RECONNECTS] times in a row with a growing pause, and the start is never sent again.
 */
object RunFollow {
    const val RECONNECTS = 5

    /** Whether a failure is worth reopening the stream for. */
    fun transient(e: Exception): Boolean = e is IOException || e is NoSuchElementException ||
        (e is SpaceApiError.Http && (e.code == 408 || e.code == 429 || e.code in 500..599))

    /**
     * [read] tried as a stream's open is: a transient failure (often the first call after the app
     * comes back from the background) is tried again after 1, 2, 4, 8 s, at most [RECONNECTS] times.
     */
    suspend fun <T> retrying(pause: (suspend (Long) -> Unit)? = null, read: suspend () -> T): T {
        var tries = 0
        while (true) {
            try {
                return read()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!transient(e) || tries >= RECONNECTS - 1) throw e
                val wait = 1000L shl tries
                if (pause != null) pause(wait) else delay(wait)
                tries += 1
            }
        }
    }

    /**
     * Reads [run] of the agent at [base] until it finishes. [onReply] sees the reply after each
     * event (and while reconnecting); the reply that ended the follow is returned, with [lost] as
     * its note when the stream could not be opened again. A failure that is not transient throws.
     */
    suspend fun follow(
        api: SpaceApi,
        base: String,
        run: () -> String?,
        first: Flow<SSEMessage>?,
        lost: String,
        start: ChatReply = ChatReply(),
        onReply: (ChatReply) -> Unit,
    ): ChatReply {
        var reply = start
        var lastSeq = 0
        var tries = 0
        var stream: Flow<SSEMessage>? = first
        // A run followed from its start replays everything: a first open is not a reconnect.
        var opened = first != null
        while (!reply.finished) {
            try {
                if (stream == null) {
                    val id = run()
                    if (id == null || tries >= RECONNECTS) {
                        reply = reply.copy(note = lost)
                        break
                    }
                    if (opened) {
                        reply = reply.copy(activity = ChatActivity.Reconnecting)
                        onReply(reply)
                        delay(1000L shl tries)
                        tries += 1
                    }
                    opened = true
                    stream = api.events("GET", "$base/runs/${SpacePath.escape(id)}/events?after=$lastSeq").messages
                }
                stream.first { message ->
                    // A reopened stream may replay what was already applied.
                    val seq = message.id
                    if (seq != null && seq <= lastSeq) return@first false
                    seq?.let { lastSeq = it }
                    // The limit is on reconnects in a row, not over a long turn.
                    tries = 0
                    reply = reply.applying(message.data)
                    onReply(reply)
                    reply.finished
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Retry a broken stream or a transient failure opening its replacement.
                if (!transient(e)) throw e
            }
            stream = null
        }
        return reply
    }
}
