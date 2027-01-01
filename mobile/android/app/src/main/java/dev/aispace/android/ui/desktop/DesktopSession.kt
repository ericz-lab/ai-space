package dev.aispace.android.ui.desktop

import android.app.Activity
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.graphics.SurfaceTexture
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import android.view.Surface
import android.view.TextureView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Fullscreen
import androidx.compose.material.icons.filled.FullscreenExit
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.KeyboardHide
import androidx.compose.material.icons.filled.Mouse
import androidx.compose.material.icons.filled.TouchApp
import androidx.compose.material.icons.outlined.KeyboardCommandKey
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerButtons
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.isPrimaryPressed
import androidx.compose.ui.input.pointer.isSecondaryPressed
import androidx.compose.ui.input.pointer.isTertiaryPressed
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import dev.aispace.android.R
import dev.aispace.android.core.Nums
import dev.aispace.android.core.DeskInfo
import dev.aispace.android.core.DeskKeys
import dev.aispace.android.core.DeskPointer
import dev.aispace.android.core.DeskRules
import dev.aispace.android.core.DeskScale
import dev.aispace.android.core.DeskTapSnap
import dev.aispace.android.core.DeskTouch
import dev.aispace.android.core.DeskView
import dev.aispace.android.core.DeskWhy
import dev.aispace.android.core.SourceRef
import dev.aispace.android.live.DeskNote
import dev.aispace.android.live.DeskSession
import dev.aispace.android.live.DesktopDecoder
import dev.aispace.android.live.DesktopStore
import dev.aispace.android.ui.hub.Dot
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

private val StageGround = Color(0xFF0B0D12)
private val BarGround = Color(0xE61C2030)
private val BarText = Color(0xFFF1F4F8)
private val BarMuted = Color(0xA6F1F4F8)

/**
 * One session: the picture owns the page (a dark stage, the picture fitted, zoomed with two fingers),
 * a floating bar at the top (the machine with its state and delay, the keyboard, the pointer mode,
 * Display, Keys, fullscreen, disconnect), the cards one at a time in the middle (connecting, closed,
 * the passphrase), and above the keyboard the key row. The screen stays awake while it is shown.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DesktopSessionView(store: DesktopStore, session: DeskSession) {
    val info = session.info
    @Suppress("UNUSED_VARIABLE") val tick = store.prefsTick
    val prefs = store.prefs(session.machine)
    val decoder = remember { DesktopDecoder() }
    val view = LocalView.current
    DisposableEffect(decoder) {
        store.sink = decoder
        view.keepScreenOn = true
        onDispose {
            view.keepScreenOn = false
            if (store.sink === decoder) store.sink = null
            decoder.release()
        }
    }
    var fullscreen by remember { mutableStateOf(false) }
    Fullscreen(fullscreen)
    var collapsed by remember { mutableStateOf(false) }
    var keyboard by remember { mutableStateOf(false) }
    var keyInput by remember { mutableStateOf<DeskKeyInput?>(null) }
    val mods = remember { mutableStateOf(emptySet<String>()) }
    val inputOn = store.inputOn

    Box(Modifier.fillMaxSize().background(StageGround)) {
        Stage(store, session, decoder, prefs.scale, prefs.pointer, inputOn, Modifier.fillMaxSize())
        // The keyboard's own view: it takes the soft keyboard's text and a hardware keyboard's keys.
        AndroidView(
            factory = { ctx ->
                DeskKeyInput(ctx).also { v ->
                    v.onText = { text ->
                        store.type(text, mods.value.toList())
                        mods.value = emptySet()
                    }
                    // A composed word goes whole as text; held modifiers cannot apply to it.
                    v.onComposed = { text ->
                        store.typeText(text)
                        mods.value = emptySet()
                    }
                    v.onKey = { code, key, down ->
                        val held = mods.value.toList()
                        if (down && held.isNotEmpty() && code !in held) {
                            store.strokes(DeskKeys.press(code, key, held))
                            mods.value = emptySet()
                        } else if (held.isEmpty() || code in held) {
                            store.strokes(listOf(DeskKeys.Stroke(code, key, down)))
                        }
                    }
                    keyInput = v
                    v.requestFocus()
                }
            },
            modifier = Modifier.size(1.dp),
        )
        Column(
            Modifier.fillMaxWidth()
                .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top)))
                .padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (collapsed) {
                Box(
                    Modifier.clip(RoundedCornerShape(50)).background(BarGround).clickable { collapsed = false }.padding(horizontal = 18.dp, vertical = 4.dp),
                ) {
                    Icon(Icons.Filled.ExpandMore, contentDescription = stringResource(R.string.desk_expand), tint = BarText, modifier = Modifier.size(20.dp))
                }
            } else {
                Toolbar(
                    store, session, info, prefs.pointer, fullscreen, keyboard,
                    onKeyboard = {
                        keyboard = !keyboard
                        if (keyboard) keyInput?.showKeyboard() else keyInput?.hideKeyboard()
                    },
                    onFullscreen = { fullscreen = !fullscreen },
                    onCollapse = { collapsed = true },
                )
                if (prefs.stats && info?.state == DeskInfo.State.open && info.mode != null) StatsLine(store, info)
            }
            if (session.reconnecting) Badge(stringResource(R.string.desk_reconnecting))
            else if (info?.stale == true) Badge(stringResource(R.string.desk_stale, session.machine), busy = false)
        }
        session.overlay?.let { Card(store, session, it, Modifier.align(Alignment.Center)) }
        Column(
            Modifier.align(Alignment.BottomCenter).fillMaxWidth()
                .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars)),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            session.toast?.let { Toast(it) }
            if (keyboard && inputOn) {
                KeyRow(store, mods.value, onMods = { mods.value = it }, onHide = {
                    keyboard = false
                    keyInput?.hideKeyboard()
                })
            }
        }
    }
    // Keys held on a hardware keyboard are let go when input stops.
    LaunchedEffect(inputOn) { if (!inputOn) keyInput?.releaseKeys() }
    // The system's own way of putting the keyboard away puts the key row away too.
    val imeVisible = WindowInsets.isImeVisible
    var imeWasVisible by remember { mutableStateOf(false) }
    LaunchedEffect(imeVisible) {
        if (imeWasVisible && !imeVisible) {
            keyboard = false
            // A key whose key-up the hidden keyboard will never deliver must not stay down on the machine.
            keyInput?.releaseKeys()
            store.releaseKeys()
        }
        imeWasVisible = imeVisible
    }
}

// ---------------------------------------------------------------- the stage

@Composable
private fun Stage(store: DesktopStore, session: DeskSession, decoder: DesktopDecoder, scale: DeskScale, pointer: DeskPointer, inputOn: Boolean, modifier: Modifier) {
    val info = session.info
    val density = LocalDensity.current
    var stage by remember { mutableStateOf(0 to 0) }
    var redraw by remember { mutableIntStateOf(0) }
    val view = remember { DeskView() }
    val slop = with(density) { 10.dp.toPx() }
    val snapWithin = with(density) { DeskTapSnap.WITHIN_DP.dp.toPx() }
    val host = LocalView.current
    val touch = remember {
        DeskTouch(view, slop, snapWithin, object : DeskTouch.Out {
            override fun pointer(x: Double, y: Double, buttons: Int) = store.pointer(x, y, buttons)
            override fun wheel(dx: Double, dy: Double) = store.wheel(dx, dy)
            override fun changed() {
                redraw++
            }

            override fun held(drag: Boolean) {
                host.performHapticFeedback(if (drag) HapticFeedbackConstants.CONTEXT_CLICK else HapticFeedbackConstants.LONG_PRESS)
            }
        })
    }
    touch.mode = pointer
    touch.input = inputOn
    // The picture's size: the last one drawn, else the size the host announced.
    val picW = info?.frameWidth?.takeIf { it > 0 } ?: info?.width ?: 0
    val picH = info?.frameHeight?.takeIf { it > 0 } ?: info?.height ?: 0
    val (baseW, baseH) = DeskRules.pictureSize(stage.first.toFloat(), stage.second.toFloat(), picW, picH, scale)
    view.layout(stage.first.toFloat(), stage.second.toFloat(), baseW, baseH)
    LaunchedEffect(scale, picW, picH) { view.reset(); redraw++ }
    val showPicture = info?.drawn == true || session.reconnecting || info?.state == DeskInfo.State.closed
    // An old picture is not to pass for the screen as it is.
    val old = session.reconnecting || info?.stale == true
    @Suppress("UNUSED_EXPRESSION") redraw
    val bw = with(density) { baseW.toDp() }
    val bh = with(density) { baseH.toDp() }
    val layer = Modifier.size(bw, bh).graphicsLayer {
        transformOrigin = TransformOrigin(0f, 0f)
        scaleX = view.zoom
        scaleY = view.zoom
        translationX = view.left
        translationY = view.top
        alpha = if (!showPicture) 0f else if (old) 0.45f else 1f
    }
    val touchState by rememberUpdatedState(touch)
    Box(
        modifier.onSizeChanged { stage = it.width to it.height }
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) {
                        val t = touchState
                        val rest = t.untilLongPress(SystemClock.uptimeMillis())
                        val event = if (rest != null) withTimeoutOrNull(rest) { awaitPointerEvent() } else awaitPointerEvent()
                        val now = SystemClock.uptimeMillis()
                        if (event == null) {
                            t.longPress(now)
                            continue
                        }
                        val first = event.changes.firstOrNull() ?: continue
                        if (first.type == PointerType.Mouse) {
                            // A mouse (a Chromebook, a connected one) is the remote mouse: no gestures.
                            mouse(store, view, event.type, first.position, mouseButtons(event.buttons), first.scrollDelta)
                            event.changes.forEach { it.consume() }
                            continue
                        }
                        for (c in event.changes) {
                            val id = c.id.value
                            when {
                                c.pressed && !c.previousPressed -> t.down(id, c.position.x, c.position.y, now)
                                !c.pressed && c.previousPressed -> t.up(id, now)
                                c.pressed -> t.move(id, c.position.x, c.position.y)
                            }
                            c.consume()
                        }
                    }
                }
            },
    ) {
        AndroidView(
            factory = { ctx ->
                TextureView(ctx).apply {
                    isOpaque = false
                    surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                        private var surface: Surface? = null
                        override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                            surface = Surface(st).also { decoder.setSurface(it) }
                        }

                        override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {}

                        override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                            // The decoder lets go of the surface on its own thread before it is freed
                            // there, so it never renders to a released one; the texture is freed after it.
                            val s = surface
                            surface = null
                            if (s == null) return true
                            decoder.surfaceGone(s) {
                                s.release()
                                st.release()
                            }
                            return false
                        }

                        override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}
                    }
                }
            },
            modifier = layer,
        )
        val picture = decoder.picture
        if (picture != null && decoder.layer == DesktopDecoder.Layer.picture) {
            Image(picture, contentDescription = null, contentScale = ContentScale.FillBounds, modifier = layer)
        }
        if (pointer == DeskPointer.trackpad && inputOn && info?.drawn == true) {
            // The trackpad's cursor: a small ring where the remote pointer is (the host draws its own pointer too).
            Canvas(Modifier.fillMaxSize()) {
                @Suppress("UNUSED_EXPRESSION") redraw
                val (x, y) = view.point(touch.cursorX, touch.cursorY)
                drawCircle(Color.White, radius = 7.dp.toPx(), center = Offset(x, y), style = Stroke(width = 2.dp.toPx()))
                drawCircle(Color.Black.copy(alpha = 0.5f), radius = 8.5f.dp.toPx(), center = Offset(x, y), style = Stroke(width = 1.dp.toPx()))
            }
        }
    }
}

/** The DOM buttons bitmask of a mouse's buttons. */
private fun mouseButtons(b: PointerButtons): Int =
    (if (b.isPrimaryPressed) 1 else 0) or (if (b.isSecondaryPressed) 2 else 0) or (if (b.isTertiaryPressed) 4 else 0)

/** A real mouse on the stage: its position, buttons and wheel go as they are. */
private fun mouse(store: DesktopStore, view: DeskView, type: PointerEventType, at: Offset, buttons: Int, scroll: Offset) {
    if (type == PointerEventType.Scroll) {
        store.wheel(scroll.x * 40.0, scroll.y * 40.0)
        return
    }
    // Outside the picture only a drag goes on, and its release, or the machine keeps the button down.
    if (!view.contains(at.x, at.y) && buttons == 0 && store.buttons == 0) return
    val (fx, fy) = view.fraction(at.x, at.y)
    store.pointer(fx, fy, buttons)
}

// ---------------------------------------------------------------- the bar

@Composable
private fun Toolbar(
    store: DesktopStore,
    session: DeskSession,
    info: DeskInfo?,
    pointer: DeskPointer,
    fullscreen: Boolean,
    keyboard: Boolean,
    onKeyboard: () -> Unit,
    onFullscreen: () -> Unit,
    onCollapse: () -> Unit,
) {
    val name = session.machine
    val open = info?.state == DeskInfo.State.open
    val tone = when (info?.state) {
        DeskInfo.State.open -> if (info.drawn && !info.stale) ThemeTokens.success else ThemeTokens.warning
        DeskInfo.State.connecting -> ThemeTokens.warning
        else -> Color(0xFF9CA3AF)
    }
    var display by remember { mutableStateOf(false) }
    var keys by remember { mutableStateOf(false) }
    var windows by remember { mutableStateOf(false) }
    val prefs = store.prefs(name)
    // A phone in portrait has room for the name and five buttons: with input on, the pointer choice
    // moves into the Display menu and the buttons narrow, so the machine's name is not cut to nothing.
    val narrow = LocalConfiguration.current.screenWidthDp < 520
    val pointerInMenu = narrow && store.inputOn
    val button = if (narrow) Modifier.size(40.dp) else Modifier
    Row(
        Modifier.widthIn(max = 560.dp).fillMaxWidth().clip(RoundedCornerShape(50)).background(BarGround).padding(start = 4.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = onCollapse, modifier = button) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, contentDescription = stringResource(R.string.desk_collapse), tint = BarMuted)
        }
        Dot(tone, size = 8.dp)
        Spacer(Modifier.size(6.dp))
        Column(Modifier.weight(1f)) {
            Text(name, color = BarText, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            info?.delayMs?.let {
                Text(stringResource(R.string.desk_delay, Nums.text(it)), color = BarMuted, style = MaterialTheme.typography.labelSmall, maxLines = 1)
            }
        }
        if (store.inputOn) {
            IconButton(onClick = onKeyboard, modifier = button) {
                Icon(if (keyboard) Icons.Filled.KeyboardHide else Icons.Filled.Keyboard, contentDescription = stringResource(R.string.desk_keyboard), tint = BarText)
            }
            if (!pointerInMenu) IconButton(onClick = {
                store.setPrefs(name, prefs.copy(pointer = if (pointer == DeskPointer.touch) DeskPointer.trackpad else DeskPointer.touch))
            }) {
                Icon(
                    if (pointer == DeskPointer.touch) Icons.Filled.TouchApp else Icons.Filled.Mouse,
                    contentDescription = stringResource(R.string.desk_pointer) + ": " +
                        stringResource(if (pointer == DeskPointer.touch) R.string.desk_pointer_touch else R.string.desk_pointer_trackpad),
                    tint = BarText,
                )
            }
        }
        Box {
            IconButton(modifier = button, onClick = {
                display = true
                if (DeskRules.sourceKinds(store.machine(name)?.let { store.statusOf(it) }).isNotEmpty()) store.askSources()
            }) {
                Icon(Icons.Outlined.Tune, contentDescription = stringResource(R.string.desk_display), tint = BarText)
            }
            DisplayMenu(store, session, info, expanded = display, pointerHere = pointerInMenu, onDismiss = { display = false }, onWindows = {
                display = false
                windows = true
                store.askSources()
            })
        }
        Box {
            IconButton(onClick = { keys = true }, enabled = open, modifier = button) {
                Icon(Icons.Outlined.KeyboardCommandKey, contentDescription = stringResource(R.string.desk_keys), tint = if (open) BarText else BarMuted)
            }
            KeysMenu(store, expanded = keys, onDismiss = { keys = false })
        }
        IconButton(onClick = onFullscreen, modifier = button) {
            Icon(
                if (fullscreen) Icons.Filled.FullscreenExit else Icons.Filled.Fullscreen,
                contentDescription = stringResource(if (fullscreen) R.string.desk_exit_fullscreen else R.string.desk_fullscreen),
                tint = BarText,
            )
        }
        IconButton(onClick = { store.leave() }, modifier = button) {
            Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.desk_disconnect), tint = BarText)
        }
    }
    if (windows) WindowsDialog(store, session, onDismiss = { windows = false })
}

/** Display: source, scale, quality, video or pictures, view only, connection info. */
@Composable
private fun DisplayMenu(
    store: DesktopStore,
    session: DeskSession,
    info: DeskInfo?,
    expanded: Boolean,
    pointerHere: Boolean,
    onDismiss: () -> Unit,
    onWindows: () -> Unit,
) {
    val name = session.machine
    val prefs = store.prefs(name)
    val st = store.machine(name)?.let { store.statusOf(it) }
    val kinds = DeskRules.sourceKinds(st)
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        if (pointerHere) {
            // The bar's pointer button, on a narrow bar.
            MenuLabel(stringResource(R.string.desk_pointer))
            CheckItem(stringResource(R.string.desk_pointer_touch), null, prefs.pointer == DeskPointer.touch) { store.setPrefs(name, prefs.copy(pointer = DeskPointer.touch)) }
            CheckItem(stringResource(R.string.desk_pointer_trackpad), null, prefs.pointer == DeskPointer.trackpad) { store.setPrefs(name, prefs.copy(pointer = DeskPointer.trackpad)) }
            HorizontalDivider()
        }
        if (kinds.isNotEmpty() && info?.state == DeskInfo.State.open) {
            MenuLabel(stringResource(R.string.desk_source))
            val sources = info.sources
            if ("displays" in kinds) {
                if (sources == null) {
                    DropdownMenuItem(text = { Text(stringResource(R.string.desk_src_loading)) }, onClick = {}, enabled = false)
                } else {
                    for (d in sources.displays) {
                        val ref = SourceRef.Display(d.id)
                        val current = info.source ?: if (d.main) ref else null
                        CheckItem(
                            d.name.ifEmpty { stringResource(R.string.desk_src_main) } + if (d.main) " · " + stringResource(R.string.desk_src_main) else "",
                            DeskRules.displayHint(d).ifEmpty { null },
                            DeskRules.sameSource(current, ref),
                        ) {
                            store.pickSource(ref)
                            onDismiss()
                        }
                    }
                }
            }
            if ("windows" in kinds) {
                CheckItem(stringResource(R.string.desk_src_windows), null, info.source is SourceRef.Window, onClick = onWindows)
            }
            HorizontalDivider()
        }
        MenuLabel(stringResource(R.string.desk_scale))
        for ((s, label) in listOf(DeskScale.fit to R.string.desk_scale_fit, DeskScale.fill to R.string.desk_scale_fill, DeskScale.native to R.string.desk_scale_native)) {
            CheckItem(stringResource(label), null, prefs.scale == s) { store.setPrefs(name, prefs.copy(scale = s)) }
        }
        val qualities = DeskRules.qualities(st, info?.quality)
        if (qualities.isNotEmpty()) {
            HorizontalDivider()
            MenuLabel(stringResource(R.string.desk_quality))
            for (q in qualities) {
                CheckItem(qualityName(q), qualityHint(q), (info?.quality ?: prefs.quality) == q) {
                    onDismiss()
                    store.changeQuality(q)
                }
            }
        }
        if (info != null && info.modes.size > 1) {
            HorizontalDivider()
            MenuLabel(stringResource(R.string.desk_stream))
            CheckItem(stringResource(R.string.desk_video), stringResource(R.string.desk_stream_hint_video), info.mode == "video") { store.setMode("video") }
            CheckItem(stringResource(R.string.desk_pictures), stringResource(R.string.desk_stream_hint_pictures), info.mode == "pictures") { store.setMode("pictures") }
        }
        HorizontalDivider()
        val hostViewOnly = st?.viewOnly == true || (info?.state == DeskInfo.State.open && !info.input)
        CheckItem(
            stringResource(R.string.desk_view_only),
            stringResource(if (hostViewOnly) R.string.desk_view_only_host else R.string.desk_view_only_hint),
            prefs.viewOnly || hostViewOnly,
            enabled = !hostViewOnly,
        ) { store.setViewOnly(!prefs.viewOnly) }
        CheckItem(stringResource(R.string.desk_show_info), null, prefs.stats) { store.setPrefs(name, prefs.copy(stats = !prefs.stats)) }
    }
}

/** Keys: the combinations a phone keyboard cannot make, paste, and locking the screen. */
@Composable
private fun KeysMenu(store: DesktopStore, expanded: Boolean, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val name = store.session?.machine
    val st = name?.let { store.machine(it) }?.let { store.statusOf(it) }
    val labels = mapOf(
        "cad" to R.string.desk_key_ctrl_alt_del,
        "super" to R.string.desk_key_super,
        "alttab" to R.string.desk_key_alt_tab,
        "esc" to R.string.desk_key_esc,
        "print" to R.string.desk_key_print,
        "taskmgr" to R.string.desk_key_ctrl_shift_esc,
    )
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        val on = store.inputOn
        for (k in DeskKeys.COMBOS) {
            val kind = k.kind as DeskKeys.Kind.Combo
            DropdownMenuItem(
                text = { Text(labels[k.id]?.let { stringResource(it) } ?: k.label) },
                enabled = on,
                onClick = {
                    store.strokes(DeskKeys.combo(kind.codes))
                    onDismiss()
                },
            )
        }
        HorizontalDivider()
        DropdownMenuItem(
            text = { Text(stringResource(R.string.desk_paste)) },
            enabled = on,
            onClick = {
                onDismiss()
                val clip = (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip
                store.paste(clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString())
            },
        )
        if (DeskRules.offersLock(st)) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.desk_lock_and_end), color = ThemeTokens.danger) },
                enabled = on,
                onClick = {
                    onDismiss()
                    store.lock()
                },
            )
        }
    }
}

/** The host's windows, to watch one of them (docs/desktop.md#sources). */
@Composable
private fun WindowsDialog(store: DesktopStore, session: DeskSession, onDismiss: () -> Unit) {
    val info = session.info
    val sources = info?.sources
    val st = store.machine(session.machine)?.let { store.statusOf(it) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.desk_src_windows_title)) },
        text = {
            when {
                sources == null -> Text(stringResource(R.string.desk_src_loading))
                sources.windowsNeed == "screen" -> Text(stringResource(R.string.desk_src_need_screen, DeskRules.macProgram(st)))
                sources.windowsError != null -> Text(stringResource(R.string.desk_src_list_failed, sources.windowsError))
                sources.windows.isNullOrEmpty() -> Text(stringResource(R.string.desk_src_no_windows))
                else -> LazyColumn(Modifier.heightIn(max = 420.dp)) {
                    items(DeskRules.sortWindows(sources.windows), key = { it.id }) { w ->
                        val ref = SourceRef.Window(w.id)
                        Row(
                            Modifier.fillMaxWidth().clickable {
                                store.pickSource(ref)
                                onDismiss()
                            }.padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(w.app, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(
                                    w.title.ifEmpty { stringResource(R.string.desk_src_untitled) },
                                    style = MaterialTheme.typography.bodySmall,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (DeskRules.sameSource(info.source, ref)) Text("✓")
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.desk_cancel)) } },
    )
}

/** What the viewer gets, as the panel's connection info: size, preset, mode and encoder, fps, bitrate, delay, path. */
@Composable
private fun StatsLine(store: DesktopStore, info: DeskInfo) {
    val machine = store.machine(store.session?.machine ?: "")
    val frameW = info.frameWidth.takeIf { it > 0 } ?: info.width
    val frameH = info.frameHeight.takeIf { it > 0 } ?: info.height
    val sw = info.sourceWidth
    val sh = info.sourceHeight
    val scaledFrom = if (sw != null && sh != null && (sw != frameW || sh != frameH)) "$sw×$sh → " else ""
    val fps = info.drawnFps ?: Nums.int(info.fps)
    val where = if (info.direct) dev.aispace.android.core.DeskWhere.direct else machine?.let { DeskRules.where(it) } ?: if (info.path == "channel") dev.aispace.android.core.DeskWhere.hub else null
    val parts = listOfNotNull(
        if (frameW > 0) "$scaledFrom$frameW×$frameH" else null,
        info.quality?.let { qualityName(it) },
        listOf(
            if (info.mode == "video") stringResource(R.string.desk_video) else stringResource(R.string.desk_pictures),
            if (info.mode == "video") DeskRules.encoderName(info.encoder) else "JPEG",
        ).filter { it.isNotEmpty() }.joinToString(" "),
        fps?.let { "$it fps" },
        info.kbps?.let { DeskRules.rate(it) },
        info.delayMs?.let { stringResource(R.string.desk_delay, Nums.text(it)) },
        where?.let { whereText(it) },
    )
    Text(
        parts.joinToString(" · "),
        color = BarText,
        style = MaterialTheme.typography.labelSmall,
        textAlign = TextAlign.Center,
        modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(BarGround).padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

@Composable
private fun Badge(text: String, busy: Boolean = true) {
    Row(
        Modifier.clip(RoundedCornerShape(50)).background(BarGround).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = BarText) else Dot(ThemeTokens.warning, size = 8.dp)
        Text(text, color = BarText, style = MaterialTheme.typography.labelMedium)
    }
}

@Composable
private fun Toast(note: DeskNote) {
    val text = when (note.kind) {
        DeskNote.Kind.unlocked -> stringResource(R.string.desk_unlocked)
        DeskNote.Kind.autoPictures -> stringResource(R.string.desk_auto_pictures)
        DeskNote.Kind.tooLargePictures -> stringResource(R.string.desk_too_large_pictures)
        DeskNote.Kind.source -> DeskRules.sourceReason(note.detail)?.let { sourceWhyText(it) } ?: ""
        DeskNote.Kind.pasted -> stringResource(R.string.desk_pasted, note.detail ?: "")
        DeskNote.Kind.pasteCut -> stringResource(R.string.desk_paste_cut)
        DeskNote.Kind.pasteEmpty -> stringResource(R.string.desk_paste_empty)
    }
    if (text.isEmpty()) return
    Text(
        text,
        color = BarText,
        style = MaterialTheme.typography.bodySmall,
        textAlign = TextAlign.Center,
        modifier = Modifier.padding(12.dp).clip(RoundedCornerShape(12.dp)).background(BarGround).padding(horizontal = 14.dp, vertical = 8.dp),
    )
}

// ---------------------------------------------------------------- the cards

@Composable
private fun Card(store: DesktopStore, session: DeskSession, overlay: DeskSession.Overlay, modifier: Modifier) {
    val name = session.machine
    Column(
        modifier.padding(24.dp).widthIn(max = 420.dp).clip(RoundedCornerShape(16.dp)).background(BarGround)
            .border(1.dp, Color.White.copy(alpha = 0.1f), RoundedCornerShape(16.dp)).padding(20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when (overlay) {
            is DeskSession.Overlay.Connecting -> {
                CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp, color = BarText)
                Text(stringResource(if (overlay.waiting) R.string.desk_waiting else R.string.desk_connecting), color = BarText, fontWeight = FontWeight.SemiBold)
                if (overlay.slow) Text(stringResource(R.string.desk_first_time, name), color = BarMuted, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center)
                TextButton(onClick = { store.leave() }) { Text(stringResource(R.string.desk_cancel), color = BarText) }
            }
            is DeskSession.Overlay.Closed -> {
                Text(stringResource(R.string.desk_closed_title, name), color = BarText, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                val why = DeskRules.reason(overlay.reason)
                Text(whyText(why.why), color = BarMuted, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
                why.detail?.let { Text(it, color = BarMuted, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { store.leave() }) { Text(stringResource(R.string.desk_back), color = BarText) }
                    Button(onClick = { store.reconnect() }, colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF8B5CF6))) {
                        Text(stringResource(R.string.desk_reconnect))
                    }
                }
            }
            is DeskSession.Overlay.Pass -> {
                Text(stringResource(R.string.desk_passphrase_title), color = BarText, fontWeight = FontWeight.SemiBold)
                Text(
                    overlay.error?.let { e -> DeskRules.reason(e).takeIf { it.why == DeskWhy.passWrong }?.let { whyText(it.why) } ?: e }
                        ?: stringResource(R.string.desk_passphrase_hint, name),
                    color = if (overlay.error != null) ThemeTokens.danger else BarMuted,
                    style = MaterialTheme.typography.bodySmall,
                    textAlign = TextAlign.Center,
                )
                OutlinedTextField(
                    value = store.passDraft,
                    onValueChange = { store.passDraft = it },
                    label = { Text(stringResource(R.string.desk_passphrase)) },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { store.submitPass() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { store.leave() }) { Text(stringResource(R.string.desk_cancel), color = BarText) }
                    Button(onClick = { store.submitPass() }, colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF8B5CF6))) {
                        Text(stringResource(R.string.desk_connect))
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- keys above the keyboard

@Composable
private fun KeyRow(store: DesktopStore, mods: Set<String>, onMods: (Set<String>) -> Unit, onHide: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(BarGround).padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()).padding(horizontal = 4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (k in DeskKeys.ROW) RowKey(store, k, mods, onMods)
        }
        Row(Modifier.padding(horizontal = 4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (k in DeskKeys.ARROWS) RowKey(store, k, mods, onMods)
            KeyCap(stringResource(R.string.desk_key_hide), on = false, onPress = onHide, icon = true)
        }
    }
}

@Composable
private fun RowKey(store: DesktopStore, k: DeskKeys.Key, mods: Set<String>, onMods: (Set<String>) -> Unit) {
    when (val kind = k.kind) {
        is DeskKeys.Kind.Modifier -> KeyCap(k.label, on = kind.code in mods, onPress = {
            onMods(if (kind.code in mods) mods - kind.code else mods + kind.code)
        })
        is DeskKeys.Kind.Code -> {
            val press = {
                store.strokes(DeskKeys.press(kind.code, "", mods.toList()))
                if (mods.isNotEmpty()) onMods(emptySet())
            }
            KeyCap(k.label, on = false, onPress = press, repeats = kind.repeats)
        }
        is DeskKeys.Kind.Combo -> KeyCap(k.label, on = false, onPress = { store.strokes(DeskKeys.combo(kind.codes)) })
    }
}

@Composable
private fun KeyCap(label: String, on: Boolean, onPress: () -> Unit, repeats: Boolean = false, icon: Boolean = false) {
    val press by rememberUpdatedState(onPress)
    var held by remember { mutableStateOf(false) }
    if (repeats) {
        LaunchedEffect(held) {
            if (!held) return@LaunchedEffect
            delay(DeskKeys.REPEAT_DELAY_MS)
            while (isActive && held) {
                press()
                delay(DeskKeys.REPEAT_INTERVAL_MS)
            }
        }
    }
    Box(
        Modifier.heightIn(min = 40.dp).widthIn(min = 40.dp).clip(RoundedCornerShape(8.dp))
            .background(if (on) Color(0xFF8B5CF6) else Color.White.copy(alpha = 0.1f))
            .pointerInput(repeats) {
                awaitPointerEventScope {
                    while (true) {
                        val down = awaitPointerEvent()
                        if (down.changes.none { it.pressed && !it.previousPressed }) continue
                        down.changes.forEach { it.consume() }
                        press()
                        held = repeats
                        while (true) {
                            val e = awaitPointerEvent()
                            e.changes.forEach { it.consume() }
                            if (e.changes.none { it.pressed }) break
                        }
                        held = false
                    }
                }
            }
            .padding(horizontal = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        if (icon) Icon(Icons.Filled.KeyboardHide, contentDescription = label, tint = BarText, modifier = Modifier.size(20.dp))
        else Text(label, color = BarText, style = MaterialTheme.typography.labelLarge)
    }
}

// ---------------------------------------------------------------- fullscreen

/** Fullscreen hides the system bars (a swipe brings them back for a moment) until it is left or the page goes. */
@Composable
private fun Fullscreen(on: Boolean) {
    val context = LocalContext.current
    val view = LocalView.current
    DisposableEffect(on) {
        val window = context.findActivity()?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        if (on) {
            controller?.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller?.hide(WindowInsetsCompat.Type.systemBars())
        }
        onDispose { if (on) controller?.show(WindowInsetsCompat.Type.systemBars()) }
    }
}

private fun Context.findActivity(): Activity? {
    var c: Context? = this
    while (c is ContextWrapper) {
        if (c is Activity) return c
        c = c.baseContext
    }
    return null
}
