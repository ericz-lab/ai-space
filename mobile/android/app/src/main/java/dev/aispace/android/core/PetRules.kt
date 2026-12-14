package dev.aispace.android.core

import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/*
 * The desk pet (docs/app-spec.md#space-mood): the panel's Claude, drawn from the same sheet
 * (src/web/public/pet-claude.webp, made by src/web/pets/claude.py) with the same animations and the
 * same table for the Space's mood as src/web/Pet.tsx (src/web/pet-claude.test.ts compares them, and
 * the iPhone's mobile/ios/AISpace/Shared/PetRules.swift). These are its rules without android.*, so
 * the JVM tests can run them.
 */

/**
 * The Space's mood as `GET /api/pets/mood` answers it. Every field but `state` may be missing, and a
 * state this client does not know rests as `idle`.
 */
data class SpaceMood(
    val ok: Boolean? = null,
    val state: String,
    val reason: String? = null,
    val move: String? = null,
    val say: Line? = null,
    val open: Open? = null,
) {
    data class Line(val en: String, val zh: String? = null) {
        /** The line in the language on show: Chinese for `zh`, English otherwise; null when empty. */
        fun text(lang: String = Lang.current): String? {
            val t = if (lang == "zh") (zh ?: en) else en
            return t.ifEmpty { null }
        }
    }

    /** What a tap opens: `chat` with the agent's id (`<app>/<agent>`), or `inbox`. */
    data class Open(val kind: String, val agent: String? = null)

    companion object : JsonReader<SpaceMood> {
        override fun from(o: JSONObject): SpaceMood? {
            val state = o.str("state") ?: return null
            val say = o.obj("say")?.let { s -> s.str("en")?.let { Line(it, s.str("zh")) } }
            val open = o.obj("open")?.let { p -> p.str("kind")?.let { Open(it, p.str("agent")) } }
            return SpaceMood(o.bool("ok"), state, o.str("reason"), o.str("move"), say, open)
        }
    }
}

/**
 * One row of the sheet: [frames] cells from the left, played over [ms]; with [pause], the first cell is
 * held that much longer after each loop.
 */
data class PetAnimation(val row: Int, val frames: Int, val ms: Int, val pause: Int = 0) {
    /** How long one cell shows, in seconds. */
    val step: Double get() = ms.toDouble() / max(frames, 1).toDouble() / 1000.0
}

/** A sheet and how to move it. */
class PetSprite(
    /** The sheet's file in the app's assets. */
    val asset: String,
    val columns: Int,
    val rows: Int,
    /** Width in dp the scuttle is drawn for; [PetSize] scales it, and the speed with it. */
    val width: Double,
    /** Dp per second at [width]. */
    val speed: Double,
    val anims: Map<String, PetAnimation>,
    val walk: String,
    /** Rest animations to pick from when there is no mood, with their weights. */
    val rests: List<Pair<String, Double>>,
    /** Played once on a tap when the mood opens nothing. */
    val click: String,
    /**
     * The Space's mood: the animation the pet rests in by state (`<state>/stay` when it waits in its
     * corner); a state not listed rests as without a mood.
     */
    val moodRests: Map<String, String>,
    /** Played once as a state begins. */
    val moodOnce: Map<String, String>,
) {
    companion object {
        /** Claude, as `CLAUDE` in src/web/Pet.tsx (src/web/pet-claude.test.ts compares the two). */
        val claude = PetSprite(
            asset = "pet-claude.webp", columns = 12, rows = 5, width = 80.0, speed = 55.0,
            anims = mapOf(
                "walk" to PetAnimation(row = 0, frames = 8, ms = 320),
                "sleep" to PetAnimation(row = 1, frames = 12, ms = 3600),
                "look" to PetAnimation(row = 2, frames = 12, ms = 2880),
                "hop" to PetAnimation(row = 3, frames = 12, ms = 900, pause = 1400),
                "jump" to PetAnimation(row = 4, frames = 12, ms = 720),
            ),
            walk = "walk",
            rests = listOf("look" to 0.5, "sleep" to 0.38, "hop" to 0.12),
            click = "jump",
            moodRests = mapOf("working" to "look", "waiting" to "look", "waiting/stay" to "hop", "error" to "look", "done" to "look", "sleep" to "sleep"),
            moodOnce = mapOf("done" to "jump"),
        )
    }
}

/** How big the pet is drawn (Settings › General › Desk pet). */
enum class PetSize(val id: String, val width: Double) {
    Small("small", 60.0), Medium("medium", 80.0), Large("large", 110.0);

    companion object {
        fun of(stored: String?): PetSize = entries.firstOrNull { it.id == stored } ?: Medium
    }
}

/**
 * A mood in the sprite's terms: what it rests in, whether it waits in its corner, what it plays once as
 * the mood begins, what it says and what a tap opens.
 */
data class PetMood(
    val rest: String,
    val stay: Boolean,
    val once: String? = null,
    val say: SpaceMood.Line? = null,
    val open: SpaceMood.Open? = null,
) {
    /** What tells one mood from the next: a new one starts the pet's behaviour over. */
    val key: String get() = "$rest/$stay/${once ?: ""}"

    /** The line over the pet, in the language on show. */
    val line: String? get() = say?.text()

    companion object {
        /** Null, rest as without a mood, for a state the sprite does not list (`idle`, a newer one). */
        fun shown(mood: SpaceMood?, sprite: PetSprite = PetSprite.claude): PetMood? {
            if (mood == null || mood.ok == false) return null
            val stay = mood.move == "stay"
            val rest = (if (stay) sprite.moodRests["${mood.state}/stay"] else null) ?: sprite.moodRests[mood.state] ?: return null
            if (sprite.anims[rest] == null) return null
            return PetMood(rest, stay, sprite.moodOnce[mood.state], mood.say, mood.open)
        }
    }
}

/**
 * The pet's walk and its frames, as src/web/Pet.tsx moves it: walk to a random spot, rest a while, walk
 * again; a mood that stays sends it to the far corner, where it rests facing into the page. Time is in
 * seconds, place in dp from the left of the stage. The view calls [advance] when the time it returned
 * comes, so nothing runs between two changes.
 */
class PetMotion(
    val sprite: PetSprite = PetSprite.claude,
    width: Double,
    stage: Double,
    now: Double,
    private val random: () -> Double = { Math.random() },
) {
    /** The pet's width in dp. */
    var width: Double = width
        private set
    /** The stage it walks along. */
    var stage: Double = stage
        private set
    var x: Double = 0.0
        private set
    var animation: String = sprite.rests.firstOrNull()?.first ?: sprite.walk
        private set
    var frame: Int = 0
        private set
    var facingLeft: Boolean = false
        private set
    var mood: PetMood? = null
        private set

    private var target: Double? = null
    private var oneShot = false
    private var nextFrame = 0.0
    private var nextBehave: Double? = null
    private var lastMove = now

    init {
        x = random() * max(0.0, stage - width)
        behave(now)
    }

    /** Dp per second at this size, so the feet stay planted at any width. */
    val speed: Double get() = sprite.speed * width / sprite.width

    val walking: Boolean get() = target != null

    /** Where a pet that stays waits. */
    val corner: Double get() = max(0.0, stage - width - CORNER_GAP)

    /** The cell on show: its column and row in the sheet. */
    val column: Int get() = min(frame, sprite.columns - 1)
    val row: Int get() = sprite.anims[animation]?.row ?: 0

    /** A new mood: played once if it begins with an animation, else the behaviour starts over. The same mood again changes nothing. */
    fun set(mood: PetMood?, now: Double) {
        val changed = mood?.key != this.mood?.key
        this.mood = mood
        if (!changed) return
        if (!playOnce(mood?.once, now)) behave(now)
    }

    /** A tap that opens nothing: the click animation once. */
    fun click(now: Double) {
        playOnce(sprite.click, now)
    }

    /** The stage changed size (a rotation, a resized window): the pet stays on it, and one that stays follows its corner. */
    fun resize(stage: Double, width: Double? = null, now: Double) {
        this.stage = stage
        if (width != null) this.width = width
        x = x.coerceIn(0.0, max(0.0, stage - this.width))
        target?.let { target = it.coerceIn(0.0, max(0.0, stage - this.width)) }
        if (mood?.stay == true && !walking) behave(now)
    }

    /** The pet held by hand at [at] (a drag in progress): it follows, and does nothing else until dropped. */
    fun hold(at: Double, now: Double) {
        x = at.coerceIn(0.0, max(0.0, stage - width))
        target = null
        oneShot = false
        nextBehave = null
        lastMove = now
    }

    /** The pet put down somewhere else by hand. */
    fun drop(at: Double, now: Double) {
        x = at.coerceIn(0.0, max(0.0, stage - width))
        target = null
        oneShot = false
        lastMove = now
        behave(now)
    }

    /**
     * Everything due by [now]: the walk, the frames, the next behaviour. Returns the seconds until the
     * next change; the frames of a resting pet change a few times a second at most.
     */
    fun advance(now: Double): Double {
        // The walk: at the sprite's speed, the cell changing with it, so the feet do not slide.
        target?.let { t ->
            val dx = speed * max(0.0, now - lastMove)
            if (abs(t - x) <= dx) {
                x = t
                target = null
                behave(now)
            } else {
                x += if (t > x) dx else -dx
            }
        }
        lastMove = now
        nextBehave?.let { at ->
            if (now >= at && !walking && !oneShot) {
                nextBehave = null
                behave(now)
            }
        }
        // At most one loop of frames per call: a late call skips cells, it never replays them.
        var guard = 0
        while (now >= nextFrame && guard < 64) {
            guard++
            stepFrame(now)
        }
        var next = nextFrame - now
        nextBehave?.let { at -> if (!walking) next = min(next, at - now) }
        return max(0.016, next)
    }

    private fun stepFrame(now: Double) {
        val a = sprite.anims[animation]
        if (a == null) {
            nextFrame = now + 1
            return
        }
        frame += 1
        if (frame >= a.frames) {
            frame = 0
            if (oneShot) {
                oneShot = false
                behave(now)
                return
            }
        }
        nextFrame += if (frame == 0 && a.pause > 0) a.step + a.pause / 1000.0 else a.step
        // A call long after the last one starts the timing again from now.
        if (nextFrame < now - 1) nextFrame = now + a.step
    }

    private fun setAnimation(name: String, now: Double) {
        val a = sprite.anims[name] ?: return
        animation = name
        frame = 0
        nextFrame = now + a.step
    }

    /** Plays [name] once, then behaves as before; false when the sprite lacks it or plays it already. */
    private fun playOnce(name: String?, now: Double): Boolean {
        if (name == null || (name == animation && oneShot) || sprite.anims[name] == null) return false
        target = null
        nextBehave = null
        oneShot = true
        setAnimation(name, now)
        return true
    }

    private fun walk(to: Double, now: Double) {
        target = to
        facingLeft = to < x
        lastMove = now
        nextBehave = null
        setAnimation(sprite.walk, now)
    }

    private fun pickRest(): String {
        mood?.let { return it.rest }
        var r = random()
        for ((name, weight) in sprite.rests) {
            r -= weight
            if (r <= 0) return name
        }
        return sprite.rests.firstOrNull()?.first ?: sprite.walk
    }

    /** Walk somewhere, or rest; a mood that stays sends the pet to its corner and keeps it there. */
    private fun behave(now: Double) {
        oneShot = false
        nextBehave = null
        if (mood?.stay == true) {
            if (abs(x - corner) > 2) return walk(corner, now)
            facingLeft = true
            target = null
            return setAnimation(pickRest(), now)
        }
        // A pet with a mood rests longer between walks.
        val calm = mood != null
        if (random() < (if (calm) 0.3 else 0.45)) {
            walk(random() * max(0.0, stage - width), now)
        } else {
            target = null
            setAnimation(pickRest(), now)
            nextBehave = now + if (calm) 6 + random() * 10 else 1.8 + random() * 3.5
        }
    }

    companion object {
        /** Clear of the corner's edge, as the panel's pet waits clear of its dock. */
        const val CORNER_GAP = 24.0
    }
}

/**
 * The bubble over the pet comes and goes while its line stays: shown at once when the line changes,
 * then 6 seconds shown and 14 hidden.
 */
object PetBubble {
    const val SHOWN = 6.0
    const val HIDDEN = 14.0

    /** Room above the sprite for the bubble. */
    const val ROOM = 72.0

    /** Whether the bubble shows [elapsed] seconds after its line appeared. */
    fun visible(elapsed: Double): Boolean {
        if (elapsed < 0) return false
        return elapsed % (SHOWN + HIDDEN) < SHOWN
    }

    /** Seconds until the bubble next appears or goes. */
    fun untilChange(elapsed: Double): Double {
        val t = max(0.0, elapsed) % (SHOWN + HIDDEN)
        return if (t < SHOWN) SHOWN - t else SHOWN + HIDDEN - t
    }
}
