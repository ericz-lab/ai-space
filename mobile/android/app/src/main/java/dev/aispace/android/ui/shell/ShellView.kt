package dev.aispace.android.ui.shell

import android.app.Activity
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.SpaceState
import dev.aispace.android.core.Urls
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ConnectingMark
import dev.aispace.android.web.WebSession
import kotlinx.coroutines.delay

/**
 * The main screen of a Space that has the web shell (docs/unified-shell.md): its page, in the Space's own
 * session, between the system bars and above the keyboard. What the page cannot do is around it: the mark while
 * it is on its way, a retry when it did not come, and a way to the other Spaces while there is no rail to
 * offer one.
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

@Composable
private fun ShellPage(model: AppModel, session: WebSession) {
    val state by session.state.collectAsState()
    val hasContent by session.hasContent.collectAsState()
    val currentUrl by session.currentUrl.collectAsState()
    val background by session.pageBackground.collectAsState()
    val t = AiTheme.tokens
    val onPage = hasContent && !state.isFailure
    val away = currentUrl?.let { !session.hosts().contains(it) } ?: false
    Column(
        Modifier
            .fillMaxSize()
            // The page's own colour runs on behind the bars.
            .background(if (onPage) Color(background) else t.ground)
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        if (onPage && (away || state == SpaceState.AuthenticationRequired)) {
            SignInRow(model, currentUrl?.takeIf { away }?.let { Urls.host(it) })
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            WebContainer(session, Modifier.fillMaxSize().alpha(if (state.isFailure) 0f else 1f))
            WebFailure(session, Modifier.background(t.ground)) { SpacesButton(model) }
            androidx.compose.animation.AnimatedVisibility(!hasContent && !state.isFailure, enter = fadeIn(tween(0)), exit = fadeOut(tween(200))) {
                Reaching(model, Modifier.fillMaxSize().background(t.ground), session)
            }
            Reconnecting(session)
        }
    }
    DownloadOutcome(session)
}

/** The mark while the shell is on its way; when that takes long, the way to another Space. */
@Composable
private fun Reaching(model: AppModel, modifier: Modifier, session: WebSession? = null) {
    val retrying = session?.isRetrying?.collectAsState()?.value ?: false
    var long by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(4000)
        long = true
    }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        ConnectingMark()
        Spacer(Modifier.height(14.dp))
        Text(stringResource(if (retrying) R.string.pair_connecting_again else R.string.shell_connecting), fontSize = 15.sp, color = AiTheme.tokens.secondaryText)
        if (retrying) Text(
            stringResource(R.string.pair_no_answer), fontSize = 13.sp, color = AiTheme.tokens.secondaryText,
            textAlign = TextAlign.Center, modifier = Modifier.padding(start = 32.dp, end = 32.dp, top = 6.dp),
        )
        Box(Modifier.height(64.dp), contentAlignment = Alignment.Center) { if (long) SpacesButton(model) }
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
