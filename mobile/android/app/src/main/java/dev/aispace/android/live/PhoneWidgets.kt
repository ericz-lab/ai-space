package dev.aispace.android.live

import dev.aispace.android.core.CatalogWidget
import dev.aispace.android.core.Connection
import dev.aispace.android.core.Json
import dev.aispace.android.core.KeptWidget
import dev.aispace.android.core.PhoneWidgetStore
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.SpaceCheck
import dev.aispace.android.core.SpaceWidgets
import dev.aispace.android.core.Urls
import dev.aispace.android.core.WidgetAction
import dev.aispace.android.core.WidgetAnswer
import dev.aispace.android.core.WidgetFace
import dev.aispace.android.core.WidgetNote
import dev.aispace.android.core.WidgetPlacement
import dev.aispace.android.core.WidgetTick
import dev.aispace.android.core.obj
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import java.time.Duration
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * The widgets on the home screen and the Spaces they are of: reads each Space once for all of its widgets, sends
 * what is tapped, and forgets a Space the person left. Who calls it when is `widget/SpaceWidget.kt`'s.
 */
class PhoneWidgets(
    private val store: PhoneWidgetStore,
    private val spaces: () -> List<Connection>,
    /** The Space's own request code. Its writes go out once (`SpaceApi.sendsOnce`): an action sent twice may undo itself. */
    private val api: (Connection) -> SpaceApi,
    /** The Space is being signed out of: its cookies are still there, and nobody asks with them any more. */
    private val isSigningOut: (Connection) -> Boolean,
    /** Draws the widgets of a Space again. */
    private val draw: (UUID) -> Unit,
    /** The words for an action that did not arrive; those of the Space or the app come with their answer. */
    private val notSaved: () -> String,
    private val now: () -> Instant = Instant::now,
) {
    val placements: Map<Int, WidgetPlacement> get() = store.placements

    /** Counts what happened to a Space here while it was being asked: an answer from before that is not taken. */
    private val turns = ConcurrentHashMap<UUID, Int>()
    private fun turn(space: UUID) { turns.merge(space, 1, Int::plus) }

    /** The last answer to [list], so that a widget just chosen has its content at once. */
    private val listed = ConcurrentHashMap<UUID, String>()

    fun face(id: Int): WidgetFace {
        val p = store.placements[id]
        return WidgetFace.of(p, p != null && spaces().any { it.id == p.space }, p?.let { store.known(it.space) }, now())
    }

    fun place(id: Int, space: UUID, widget: String) {
        store.place(id, WidgetPlacement(space, widget))
        val row = listed[space]?.let { SpaceWidgets.rows(it) }?.get(widget)
        if (row != null) store.change(space) { if (widget in it.kept) it else it.copy(access = SpaceWidgets.Access.Open, gone = it.gone - widget, kept = it.kept + (widget to KeptWidget(row.toString(), now()))) }
        draw(space)
    }

    fun remove(ids: Collection<Int>) = store.remove(ids)

    fun keep(ids: Collection<Int>) = store.keep(ids)

    // The Space and the person

    /** Signed out, or its credential ended: what it showed goes at once, before anything is asked. */
    fun shut(space: UUID, access: SpaceWidgets.Access) {
        turn(space)
        listed.remove(space)
        if (store.change(space) { it.shut(access) } == null) store.forget(space)
        draw(space)
    }

    /** The Space was removed from the phone. */
    fun forget(space: UUID) {
        turn(space)
        listed.remove(space)
        store.forget(space)
        draw(space)
    }

    // Reading

    /** Reads every Space that has a widget on the home screen, each once. */
    suspend fun read() = coroutineScope {
        val ids = store.placements.values.map { it.space }.toSet()
        spaces().filter { it.id in ids }.map { async { read(it) } }.awaitAll()
        Unit
    }

    /** Whether the Space answered. */
    private suspend fun read(space: Connection): Boolean {
        for (attempt in 1..3) {
            // Removed meanwhile, it is not asked again: that would bring its data back.
            if (isSigningOut(space) || !isSaved(space)) return false
            val turn = turns[space.id]
            val answer = ask(space)
            // Something was sent, or the person signed out, while this was on its way.
            if (turns[space.id] != turn) continue
            store.change(space.id) { old ->
                when (answer) {
                    is Answer.Body -> old.read(answer.text, store.placed(space.id), now()) ?: old.away()
                    is Answer.Shut -> old.shut(answer.access)
                    is Answer.Away -> old.away()
                }
            }
            draw(space.id)
            return answer is Answer.Body
        }
        return false
    }

    private fun isSaved(space: Connection): Boolean = spaces().any { it.id == space.id }

    private sealed class Answer {
        data class Body(val text: String) : Answer()
        data class Shut(val access: SpaceWidgets.Access) : Answer()
        data object Away : Answer()
    }

    private suspend fun ask(space: Connection): Answer = try {
        val (api, unpaired) = reach(space)
        try {
            Answer.Body(api.text(SpaceWidgets.PATH))
        } catch (e: SpaceApiError.AuthenticationRequired) {
            Answer.Shut(if (unpaired()) SpaceWidgets.Access.Unpaired else SpaceWidgets.Access.SignIn)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        Answer.Away
    }

    private fun reach(space: Connection): Pair<SpaceApi, () -> Boolean> {
        var ended = false
        return api(space).also { it.onUnpaired = { ended = true } } to { ended }
    }

    sealed class Listed {
        /** The widgets that can stand on a home screen, in the Space's order. */
        data class Widgets(val widgets: List<CatalogWidget>) : Listed()
        data object SignIn : Listed()
        data object Unpaired : Listed()
        data object Away : Listed()
    }

    /** A Space's widgets, to choose one from. */
    suspend fun list(space: Connection): Listed {
        val turn = turns[space.id]
        return when (val a = ask(space)) {
            is Answer.Away -> Listed.Away
            is Answer.Shut -> if (a.access == SpaceWidgets.Access.Unpaired) Listed.Unpaired else Listed.SignIn
            is Answer.Body -> SpaceWidgets.rows(a.text)?.let { rows ->
                // Not from before the person signed out.
                if (turns[space.id] == turn) listed[space.id] = a.text
                Listed.Widgets(rows.values.mapNotNull { CatalogWidget.from(it) }.filter { WidgetFace.fits(it) })
            } ?: Listed.Away
        }
    }

    // Acting

    /** When each control was last tapped: the second tap of a double one would undo the first. */
    private val tapped = ConcurrentHashMap<String, Instant>()

    /** A control was tapped: drawn as done at once. False when there is nothing to send. */
    fun tap(id: Int, action: String): Boolean {
        val p = store.placements[id] ?: return false
        val last = tapped.put("${p.space} ${p.widget} $action", now())
        if (last != null && Duration.between(last, now()).abs() < DOUBLE_TAP) return false
        if (store.change(p.space) { it.tap(p.widget, action, now()) } == null) return false
        turn(p.space)
        draw(p.space)
        return true
    }

    /** A tap that cannot be sent at all, and why. */
    fun refuse(id: Int, why: String) {
        val p = store.placements[id] ?: return
        store.change(p.space) { it.copy(notes = it.notes + (p.widget to WidgetNote(true, why))) }
        draw(p.space)
    }

    private val hasUnsent: Boolean get() = spaces().any { c -> store.known(c.id)?.ticks.orEmpty().any { !it.sent } }

    /** Sends what was tapped, one after another, each once; also what is tapped meanwhile. */
    suspend fun send() {
        do sendTapped() while (hasUnsent)
    }

    private suspend fun sendTapped() {
        for (space in spaces().filter { c -> store.known(c.id)?.ticks?.isNotEmpty() == true }) {
            // Sent by a process that ended before the answer: the Space says what became of it.
            store.known(space.id)?.ticks.orEmpty().filter { it.sent && it !in sending }.forEach { settle(space, it) }
            while (true) {
                var mine: WidgetTick? = null
                store.change(space.id) { old -> old.next()?.let { (new, t) -> mine = t; sending.add(t); new } }
                val tick = mine ?: break
                try {
                    send(space, tick)
                } finally {
                    sending.remove(tick)
                }
                turn(space.id)
                draw(space.id)
            }
        }
    }

    /** On its way in this process. */
    private val sending: MutableSet<WidgetTick> = ConcurrentHashMap.newKeySet()

    private suspend fun send(space: Connection, tick: WidgetTick) {
        if (isSigningOut(space)) return
        // It waited for a network that did not come.
        if (Duration.between(tick.at, now()) > SpaceWidgets.ACTION_ENDS) return fail(space, tick)
        val kept = store.known(space.id)?.kept?.get(tick.widget)
        val widget = kept?.widget ?: return fail(space, tick)
        val isCheck = WidgetFace.blocks(widget).any { it.action?.id == tick.action && it.action.kind == WidgetAction.Kind.check }
        // A check is turned, not set: one ticked elsewhere since it was drawn here would be unticked.
        if (isCheck && Duration.between(kept.readAt, now()) > SpaceWidgets.CHECK_HOLDS) {
            val row = when (val a = ask(space)) {
                is Answer.Shut -> return shut(space.id, a.access)
                is Answer.Away -> return fail(space, tick)
                is Answer.Body -> SpaceWidgets.rows(a.text)?.get(tick.widget)?.takeIf { it.opt("ok") != false }
            }
            if (isSigningOut(space) || !isSaved(space)) return
            val seen = row?.let { KeptWidget(it.toString(), now()) }
            if (seen?.widget?.let { SpaceWidgets.isSo(it, tick) } == true) {
                store.change(space.id) { it.done(tick, seen.json, null, now()) }
                return
            }
            // What changed there shows here, whatever becomes of the action.
            if (seen != null) store.change(space.id) { if (tick.widget in it.kept) it.copy(kept = it.kept + (tick.widget to seen)) else it }
        }
        val path = "${SpaceWidgets.PATH}/${Urls.encodeComponent(widget.app)}/${Urls.encodeComponent(widget.name)}/action"
        val (api, unpaired) = reach(space)
        val answer = try {
            api.answer("POST", path, org.json.JSONObject().put("action", tick.action))
        } catch (e: CancellationException) {
            throw e
        } catch (e: SpaceApiError.AuthenticationRequired) {
            return shut(space.id, SpaceWidgets.Access.SignIn)
        } catch (_: Exception) {
            return settle(space, tick)
        }
        if (unpaired()) return shut(space.id, SpaceWidgets.Access.Unpaired)
        if (SpaceApi.refusal(answer.status, answer.body) is SpaceApiError.AuthenticationRequired ||
            answer.status == 403 && SpaceCheck.refusal(answer.status, answer.body) == null
        ) return shut(space.id, SpaceWidgets.Access.SignIn)
        when (val said = WidgetAnswer.decode(answer.status, answer.body)) {
            is WidgetAnswer.Ok -> {
                val fresh = Json.obj(answer.body)?.obj("widget")?.toString()
                // A tick says itself that it worked.
                val word = said.message?.text()?.take(200).takeIf { !isCheck }
                store.change(space.id) { it.done(tick, fresh, word, now()) }
            }
            is WidgetAnswer.Failed -> fail(space, tick, Json.obj(answer.body)?.opt("error") as? String)
        }
    }

    /** No answer came, and it may have arrived all the same: the Space is asked what it shows now, and nothing is sent again. */
    private suspend fun settle(space: Connection, tick: WidgetTick) {
        val answered = read(space)
        store.change(space.id) { if (answered && it.shows(tick)) it.copy(ticks = it.ticks - tick) else it.failed(tick, notSaved()) }
        draw(space.id)
    }

    private fun fail(space: Connection, tick: WidgetTick, why: String? = null) {
        store.change(space.id) { it.failed(tick, why?.takeIf { w -> w.isNotBlank() }?.take(200) ?: notSaved()) }
    }

    companion object {
        private val DOUBLE_TAP: Duration = Duration.ofMillis(800)
    }
}
