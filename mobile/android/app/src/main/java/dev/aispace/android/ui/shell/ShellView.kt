package dev.aispace.android.ui.shell

import android.app.Activity
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.absolutePadding
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.Edges
import dev.aispace.android.core.PageRoom
import dev.aispace.android.core.SpaceState
import dev.aispace.android.core.Urls
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.web.WebSession
import kotlinx.coroutines.delay

/**
 * The main screen of a Space that has the web shell (docs/unified-shell.md): its page, in the Space's own
 * session, over the whole screen when it keeps clear of the bars itself ([PageRoom]), else between them, and above
 * the keyboard. What the page cannot do is around it: the mark while it is on its way, a retry when it did not
 * come, and a way to the other Spaces while there is no rail to offer one.
 */
@Composable
fun ShellView(model: AppModel, connection: Connection) {
    val t = AiTheme.tokens
    val asking = model.isAskingForShell(connection)
    val leaving = model.isSigningOut(connection)
    var drawn by remember { mutableStateOf(model.hasShell(connection)) }
    LaunchedEffect(Unit) {
        // A web view takes a moment to make, on the main thread: the first frame goes before it.
        withFrameNanos {}
        withFrameNanos {}
        drawn = true
    }
    LaunchedEffect(asking) { if (asking) model.askForShell(connection) }
    val unpaired = model.isUnpaired(connection)
    val session = if (drawn && !asking && !leaving && !unpaired) remember(connection, model.hasShell(connection)) { model.shell(connection) } else null

    val activity = LocalContext.current.findActivity()
    // Something of the app's own over the shell takes back first.
    BackHandler(enabled = model.page == null && model.hubPage == null) {
        val leave = { (activity as? Activity)?.moveTaskToBack(true); Unit }
        session?.back(leave) ?: leave()
    }
    Box(Modifier.fillMaxSize().background(t.ground)) {
        if (unpaired) UnpairedView(model, connection, Modifier.windowInsetsPadding(WindowInsets.safeDrawing))
        else if (session != null) ShellPage(model, session)
        else Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) { Reaching(model, Modifier.weight(1f)) }
    }
}

/** The system bars and the cutout, in pixels. */
@Composable
private fun bars(): Edges {
    val insets = WindowInsets.systemBars.union(WindowInsets.displayCutout)
    val density = LocalDensity.current
    val direction = LocalLayoutDirection.current
    return Edges(insets.getLeft(density, direction), insets.getTop(density), insets.getRight(density, direction), insets.getBottom(density))
}

@Composable
private fun Modifier.room(edges: Edges): Modifier = with(LocalDensity.current) {
    absolutePadding(edges.left.toDp(), edges.top.toDp(), edges.right.toDp(), edges.bottom.toDp())
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ShellPage(model: AppModel, session: WebSession) {
    val state by session.state.collectAsState()
    val hasContent by session.hasContent.collectAsState()
    val currentUrl by session.currentUrl.collectAsState()
    val background by session.pageBackground.collectAsState()
    val takesInsets by session.takesInsets.collectAsState()
    val unanswered by session.isUnanswered.collectAsState()
    val retrying by session.isRetrying.collectAsState()
    val lastLook by session.lastLook.collectAsState()
    val t = AiTheme.tokens
    val onPage = hasContent && !state.isFailure
    val away = currentUrl?.let { !session.hosts().contains(it) } ?: false
    val signIn = onPage && (away || state == SpaceState.AuthenticationRequired)
    // The page as it was, while Android has ended its renderer and it comes again.
    val look = lastLook?.takeIf { !hasContent && !state.isFailure && state != SpaceState.Unpaired }
    val line = look != null || onPage && !signIn && (unanswered || retrying)

    val bars = bars()
    // Where the keyboard ends up, not where it is on its way: the page is laid out once.
    val keyboard = WindowInsets.imeAnimationTarget.getBottom(LocalDensity.current)
    // A row over the page stands under the status bar in its place.
    val around = if (signIn || line) bars.copy(top = 0) else bars
    val room = PageRoom.of(around, keyboard, takesInsets && !signIn)
    SideEffect { session.keepClear(room.inside) }
    Column(
        Modifier
            .fillMaxSize()
            // The page's own colour runs on behind the bars.
            .background(if (onPage) Color(background) else t.ground),
    ) {
        if (signIn || line) Box(Modifier.fillMaxWidth().background(t.solid).room(bars.copy(bottom = 0))) {
            if (signIn) SignInRow(model, currentUrl?.takeIf { away }?.let { Urls.host(it) })
            else ReconnectingLine(session) { SpacesButton(model) }
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            Box(Modifier.fillMaxSize().room(room.outside)) {
                WebContainer(session, Modifier.fillMaxSize().alpha(if (state.isFailure) 0f else 1f))
                // It stands at the bottom, so that the line above it covers its empty top and nothing in it moves.
                if (look != null) Image(
                    look.asImageBitmap(), contentDescription = null, contentScale = ContentScale.FillWidth,
                    alignment = Alignment.BottomCenter, modifier = Modifier.fillMaxSize().clipToBounds(),
                )
            }
            WebFailure(model, session, Modifier.background(t.ground).windowInsetsPadding(WindowInsets.safeDrawing)) { SpacesButton(model) }
            androidx.compose.animation.AnimatedVisibility(!hasContent && !state.isFailure && look == null, enter = fadeIn(tween(0)), exit = fadeOut(tween(200))) {
                Reaching(model, Modifier.background(t.ground).windowInsetsPadding(WindowInsets.safeDrawing), session)
            }
        }
    }
    DownloadOutcome(session)
}

/** The mark while the shell is on its way; when that takes long, the way to another Space. */
@Composable
private fun Reaching(model: AppModel, modifier: Modifier, session: WebSession? = null) {
    // Without a page yet the Space is asked what it has, which takes as long as it takes.
    var long by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(8000)
        long = true
    }
    val slow = session?.isSlow?.collectAsState()?.value ?: long
    PageWaiting(session, modifier) {
        Box(Modifier.height(64.dp), contentAlignment = Alignment.Center) { if (slow) SpacesButton(model) }
    }
}

@Composable
private fun SpacesButton(model: AppModel) {
    TextButton(onClick = { model.showingSpaces = true }) { Text(stringResource(R.string.shell_spaces)) }
}

/** Over a sign-in page, the Space's own or its access layer's ([host]): the rail, and its way to the other Spaces, is not there yet. */
@Composable
private fun SignInRow(model: AppModel, host: String?) {
    val t = AiTheme.tokens
    Row(
        Modifier.fillMaxWidth().background(t.solid).padding(start = 16.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            if (host != null) stringResource(R.string.shell_signing_in_at, host) else stringResource(R.string.shell_sign_in_to, model.selected?.name ?: ""),
            fontSize = 13.sp, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
        )
        SpacesButton(model)
    }
}
