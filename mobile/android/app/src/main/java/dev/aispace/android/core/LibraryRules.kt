package dev.aispace.android.core

/*
 * The library's filter by kind (src/web/Library.tsx `FILTERS`), an agent tile's ring
 * (docs/panel.md#agent-state, src/web/space-mood.ts `agentRing`), and the screen editor's drag
 * (a tile moved to where it is dropped).
 */

/** The library's filter chips: everything, or one kind; the panel's own tiles count as apps. */
enum class LibraryKind {
    all, app, agent, widget;

    fun admits(kind: EntryKind): Boolean = this == all || this == of(kind)

    companion object {
        fun of(kind: EntryKind): LibraryKind = when (kind) {
            EntryKind.agent -> agent
            EntryKind.widget -> widget
            else -> app
        }

        /** How many of each kind match the search, and all of them, for the chips' counts. */
        fun counts(kinds: List<EntryKind>): Map<LibraryKind, Int> {
            val c = entries.associateWith { 0 }.toMutableMap()
            for (k in kinds) {
                c[all] = c.getValue(all) + 1
                c[of(k)] = c.getValue(of(k)) + 1
            }
            return c
        }
    }
}

/** The ring an agent's tile shows: an orbiting arc while a turn runs, a still dashed ring while one waits on the person. */
enum class AgentRing { working, waiting }

object AgentRings {
    /** How often a screen holding an agent reads the states (the panel's `AGENT_RING_MS`). */
    const val EVERY_MS = 4_000L

    /** `agents` of `GET /api/pets/mood`: each agent of this machine with a turn running, by `<app>/<agent>`. Absent from an older Space. */
    fun parse(body: String?): Map<String, AgentRing> {
        val o = Json.obj(body) ?: return emptyMap()
        if (o.bool("ok") != true) return emptyMap()
        val agents = o.obj("agents") ?: return emptyMap()
        val out = LinkedHashMap<String, AgentRing>()
        for (k in agents.keyList()) AgentRing.entries.firstOrNull { it.name == agents.opt(k) }?.let { out[k] = it }
        return out
    }

    /**
     * An agent's ring from the states: its own, or none. The states hold this machine's turns only, so
     * a peer's agent has none.
     */
    fun of(states: Map<String, AgentRing>, entry: CatalogueEntry): AgentRing? {
        if (entry.kind != EntryKind.agent || entry.peer != null) return null
        return states[entry.ref]
    }
}

object ScreenOrder {
    /** The items with the one at [from] moved to [to] (both indices of the list as it is). */
    fun <T> move(items: List<T>, from: Int, to: Int): List<T> {
        if (from !in items.indices || to !in items.indices || from == to) return items
        val out = items.toMutableList()
        out.add(to, out.removeAt(from))
        return out
    }

    /**
     * Where an item dragged by [offset] (in the list's direction) lands: past the middle of each
     * neighbour it crosses, given the size each row takes ([sizes], gaps included).
     */
    fun target(from: Int, offset: Float, sizes: List<Float>): Int {
        var at = from
        var left = offset
        if (offset > 0) {
            while (at + 1 < sizes.size && left > sizes[at + 1] / 2) {
                left -= sizes[at + 1]
                at += 1
            }
        } else {
            while (at - 1 >= 0 && -left > sizes[at - 1] / 2) {
                left += sizes[at - 1]
                at -= 1
            }
        }
        return at
    }
}
