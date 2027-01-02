package dev.aispace.android.core

import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID

/**
 * The widgets on the home screen and what they show, in files of the app's own: which widget stands where
 * (`placed.json`), and one file per Space with what it last sent of those widgets, and of no others. No
 * credential is here. What nothing shows any more is deleted. Safe to call from any thread.
 */
class PhoneWidgetStore(private val dir: File) {
    private val lock = Any()
    private var placed: Map<Int, WidgetPlacement> = loadPlaced()
    private val spaces = HashMap<UUID, SpaceWidgets>()

    /** By the system's widget id. */
    val placements: Map<Int, WidgetPlacement> get() = synchronized(lock) { placed }

    val isEmpty: Boolean get() = placements.isEmpty()

    fun placed(space: UUID): Set<String> = placements.values.filter { it.space == space }.map { it.widget }.toSet()

    fun place(id: Int, placement: WidgetPlacement) = synchronized(lock) { commit(placed + (id to placement)) }

    fun remove(ids: Collection<Int>) = synchronized(lock) { if (ids.any { it in placed }) commit(placed - ids.toSet()) }

    /** Only [ids] stand on the home screen: what was missed (a launcher reset, one never finished) goes. */
    fun keep(ids: Collection<Int>) = remove(placements.keys - ids.toSet())

    /** What is known of a Space's widgets; null when nothing is. */
    fun known(space: UUID): SpaceWidgets? = synchronized(lock) {
        spaces[space] ?: Json.obj(TextFiles.read(file(space)))?.let { SpaceWidgets.from(it) }?.also { spaces[space] = it }
    }

    /** Changes what is known of a Space and returns it; null from [to] leaves it as it is. */
    fun change(space: UUID, to: (SpaceWidgets) -> SpaceWidgets?): SpaceWidgets? = synchronized(lock) {
        // A Space without a widget on the home screen leaves nothing here.
        if (placed.values.none { it.space == space }) return null
        val old = known(space) ?: SpaceWidgets()
        val new = to(old) ?: return null
        if (new != old || !file(space).exists()) {
            spaces[space] = new
            write(file(space), new.toJson())
        }
        new
    }

    /** What a Space sent goes; its widgets stay where they are and say what became of it. */
    fun forget(space: UUID) = synchronized(lock) {
        spaces.remove(space)
        file(space).delete()
    }

    private fun commit(next: Map<Int, WidgetPlacement>) {
        val before = placed.values.map { it.space }.toSet()
        placed = next
        write(placedFile, JSONObject().also { o -> next.forEach { (id, p) -> o.put(id.toString(), JSONObject().put("space", p.space.toString()).put("widget", p.widget)) } })
        for (space in before + next.values.map { it.space }) {
            val left = placed(space)
            if (left.isEmpty()) forget(space) else if (known(space) != null) change(space) { it.only(left) }
        }
    }

    private val placedFile: File get() = File(dir, "placed.json")
    private fun file(space: UUID): File = File(dir, space.toString().uppercase() + ".json")

    private fun write(file: File, o: JSONObject) {
        try {
            TextFiles.writeAtomically(file, o.toString())
        } catch (e: IOException) {
            System.err.println("ai-space: could not save the widgets: ${e.message}")
        }
    }

    private fun loadPlaced(): Map<Int, WidgetPlacement> {
        val o = Json.obj(TextFiles.read(placedFile)) ?: return emptyMap()
        val out = HashMap<Int, WidgetPlacement>()
        for (key in o.keyList()) {
            val id = key.toIntOrNull() ?: continue
            val p = o.obj(key) ?: continue
            val space = p.str("space")?.let { runCatching { UUID.fromString(it) }.getOrNull() } ?: continue
            out[id] = WidgetPlacement(space, p.str("widget") ?: continue)
        }
        return out
    }
}
