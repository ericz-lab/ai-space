package dev.aispace.android.ui.shell

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.BitmapFactory
import android.os.SystemClock
import android.util.Log
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.aispace.android.AppModel
import dev.aispace.android.Pager
import dev.aispace.android.R
import dev.aispace.android.core.PetBubble
import dev.aispace.android.core.PetMood
import dev.aispace.android.core.PetMotion
import dev.aispace.android.core.PetSprite
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceMood
import dev.aispace.android.ui.theme.AiTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.max
import kotlin.math.roundToInt

/*
 * The desk pet's drawing (docs/app-spec.md#space-mood, iOS Views/PetView.swift): the sheet cut into
 * cells, the motion of core/PetRules.kt driven by a loop that wakes only when something changes and
 * runs only while the pet is on show, the bubble and the tap.
 */

/** The pet's sheet from the app's assets, read once; null when the app was built without it. */
private object PetSheet {
    private var image: ImageBitmap? = null
    private var loaded = false

    fun image(context: Context, sprite: PetSprite): ImageBitmap? {
        if (!loaded) {
            loaded = true
            image = try {
                context.assets.open(sprite.asset).use { BitmapFactory.decodeStream(it) }?.asImageBitmap()
            } catch (e: Exception) {
                null
            }
            if (image == null) Log.w("ai-space", "the pet's sheet ${sprite.asset} is missing or unreadable")
        }
        return image
    }
}

/**
 * Moves one pet: its [PetMotion], advanced when the time it asked for comes. Stopped (its [run] cancelled),
 * nothing runs; run again, the pet carries on from where the time has taken it.
 */
class PetDriver(val sprite: PetSprite = PetSprite.claude) {
    var motion: PetMotion? = null
        private set
    /** Bumped after every change of [motion], so the drawing follows it. */
    var version by mutableIntStateOf(0)
        private set
    var mood by mutableStateOf<PetMood?>(null)
        private set
    /** The bubble's turn to show, while the mood has a line. */
    var bubbleOn by mutableStateOf(false)
        private set
    private var bubbleSince: Double? = null
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val bubbleWake = Channel<Unit>(Channel.CONFLATED)

    private val now: Double get() = SystemClock.uptimeMillis() / 1000.0

    /** The stage's width and the pet's, in dp; the first call puts the pet on it. */
    fun layout(stage: Double, width: Double) {
        if (stage <= 0) return
        val m = motion
        if (m != null) {
            m.resize(stage, width, now)
        } else {
            motion = PetMotion(sprite, width, stage, now).also { it.set(mood, now) }
        }
        changed()
    }

    /** The mood as the Space last told it; the same one again changes nothing. */
    fun set(new: PetMood?) {
        val lineChanged = new?.say != mood?.say
        mood = new
        motion?.let {
            it.set(new, now)
            changed()
        }
        // A new line shows now, from the start of its six seconds.
        if (lineChanged) {
            bubbleSince = if (new?.say != null) now else null
            bubbleWake.trySend(Unit)
        }
    }

    /** A tap: what the mood opens, or null after the click animation was started. */
    fun click(): SpaceMood.Open? {
        mood?.open?.let { return it }
        motion?.let {
            it.click(now)
            changed()
        }
        return null
    }

    private fun changed() {
        version++
        wake.trySend(Unit)
    }

    /** Runs while the pet is on show; cancel it to stop every timer. */
    suspend fun run() = coroutineScope {
        launch {
            while (true) {
                val m = motion
                if (m == null) {
                    wake.receive()
                    continue
                }
                val next = m.advance(now)
                version++
                // At most 20 changes a second: the walk's cells skip rather than the loop racing them.
                withTimeoutOrNull((max(0.05, next) * 1000).roundToInt().toLong()) { wake.receive() }
            }
        }
        launch {
            while (true) {
                val since = bubbleSince
                if (since == null || mood?.say == null) {
                    bubbleOn = false
                    bubbleWake.receive()
                    continue
                }
                val elapsed = now - since
                bubbleOn = PetBubble.visible(elapsed)
                withTimeoutOrNull(((PetBubble.untilChange(elapsed) + 0.05) * 1000).roundToInt().toLong()) { bubbleWake.receive() }
            }
        }
    }
}

/**
 * The desk pet along the bottom of the pages (iOS RootView `PhonePet`): the panel's Claude showing the
 * Space's mood, asked every 30 seconds while it is on show. Nothing runs while a page covers the pages,
 * Settings is on show, the app is not in front, or the system's animations are off (then it is not
 * drawn at all, as the panel's pet is not under reduced motion). A tap opens the conversation or the
 * inbox the mood points at, else Claude jumps.
 */
@Composable
fun PhonePet(model: AppModel, api: SpaceApi, modifier: Modifier = Modifier) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val state by lifecycle.currentStateFlow.collectAsState()
    val resumed = state.isAtLeast(Lifecycle.State.RESUMED)
    // Animator duration scale 0 ("Remove animations"): read again each time the app comes back.
    val animations = remember(resumed) { ValueAnimator.areAnimatorsEnabled() }
    val pagerID by model.pager.id.collectAsState()
    val driver = remember { PetDriver() }
    // Settings is a page of the pager here, not a cover: the pet keeps off it.
    if (!animations || pagerID == Pager.SETTINGS) return
    val covered = model.page != null || model.hubPage != null || model.showingWebPanel
    val active = resumed && !covered

    LaunchedEffect(active) { if (active) driver.run() }
    LaunchedEffect(active, api) {
        if (!active) return@LaunchedEffect
        while (true) {
            // A Space older than the mood route leaves the pet resting as without a mood.
            val mood = try {
                api.get("/api/pets/mood", SpaceMood)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                null
            }
            driver.set(PetMood.shown(mood))
            delay(30_000)
        }
    }
    PetStage(driver, model.petSize.width, modifier) { open -> model.openPet(open) }
}

/** The pet walking along the bottom of the stage, the strip as wide as it; only the pet takes taps. */
@Composable
private fun PetStage(driver: PetDriver, width: Double, modifier: Modifier, onOpen: (SpaceMood.Open) -> Unit) {
    val context = LocalContext.current
    val sheet = remember { PetSheet.image(context, driver.sprite) } ?: return
    val aspect = (sheet.height.toDouble() / driver.sprite.rows) / (sheet.width.toDouble() / driver.sprite.columns)
    val height = width * aspect
    BoxWithConstraints(modifier.fillMaxWidth().navigationBarsPadding().height((height + PetBubble.ROOM).dp)) {
        val stage = maxWidth.value.toDouble()
        LaunchedEffect(stage, width) { driver.layout(stage, width) }
        // Where the pet stands is read while laying out and drawing, so a step of the walk redraws
        // the pet alone and recomposes nothing; the bubble's side is read here, and changes rarely.
        val opensRight by remember(stage, width) {
            derivedStateOf {
                @Suppress("UNUSED_EXPRESSION") driver.version
                (driver.motion?.x ?: 0.0) + width / 2 < stage / 2
            }
        }
        val line = driver.mood?.line
        AnimatedVisibility(
            line != null && driver.bubbleOn,
            enter = fadeIn(tween(400)), exit = fadeOut(tween(400)),
            modifier = Modifier.align(Alignment.BottomStart).padding(bottom = (height + 6).dp),
        ) {
            PetBubbleView(
                line ?: "",
                Modifier.layout { measurable, constraints ->
                    val p = measurable.measure(constraints.copy(minWidth = 0))
                    layout(constraints.maxWidth, p.height) {
                        @Suppress("UNUSED_EXPRESSION") driver.version
                        val x = (driver.motion?.x ?: 0.0).dp.roundToPx()
                        val left = if (opensRight) x else x + width.dp.roundToPx() - p.width
                        p.place(left.coerceIn(0, maxOf(0, constraints.maxWidth - p.width)), 0)
                    }
                },
            )
        }
        val label = stringResource(R.string.pet_label)
        Canvas(
            Modifier
                .align(Alignment.BottomStart)
                .offset {
                    @Suppress("UNUSED_EXPRESSION") driver.version
                    IntOffset((driver.motion?.x ?: 0.0).dp.roundToPx(), 0)
                }
                .size(width.dp, height.dp)
                .graphicsLayer {
                    @Suppress("UNUSED_EXPRESSION") driver.version
                    scaleX = if (driver.motion?.facingLeft == true) -1f else 1f
                }
                .semantics {
                    contentDescription = label
                    line?.let { stateDescription = it }
                    role = Role.Button
                }
                .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {
                    driver.click()?.let(onOpen)
                },
        ) {
            @Suppress("UNUSED_EXPRESSION") driver.version
            val m = driver.motion ?: return@Canvas
            val cw = sheet.width / driver.sprite.columns
            val ch = sheet.height / driver.sprite.rows
            drawImage(
                sheet,
                srcOffset = IntOffset(m.column * cw, m.row * ch),
                srcSize = IntSize(cw, ch),
                dstSize = IntSize(size.width.roundToInt(), size.height.roundToInt()),
                filterQuality = FilterQuality.High,
            )
        }
    }
}

/** The line over the pet, on one line at its own width (the Space's lines are short). */
@Composable
private fun PetBubbleView(text: String, modifier: Modifier) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(10.dp)
    Text(
        text, fontSize = 12.sp, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .widthIn(max = 260.dp)
            .background(t.solid.copy(alpha = 0.92f), shape)
            .border(1.dp, t.hairline, shape)
            .padding(horizontal = 9.dp, vertical = 4.dp),
    )
}
