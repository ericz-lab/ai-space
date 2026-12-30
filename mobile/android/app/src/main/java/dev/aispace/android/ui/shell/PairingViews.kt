package dev.aispace.android.ui.shell

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Help
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.GppBad
import androidx.compose.material.icons.filled.PanTool
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.TimerOff
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.filled.WifiOff
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.PairingRefusal
import dev.aispace.android.core.PairingState
import dev.aispace.android.core.Urls
import dev.aispace.android.live.PairingFlow
import dev.aispace.android.live.PairingSession
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ConnectingMark
import dev.aispace.android.ui.theme.ThemeTokens

/** Connecting to a computer by its code: the camera until there is one, then where the pairing stands. */
@Composable
fun PairingScreen(model: AppModel, flow: PairingFlow) {
    val t = AiTheme.tokens
    val session by flow.session.collectAsState()
    BackHandler { model.endPairing() }
    Column(
        // What lies under it is not touched through it.
        Modifier.fillMaxSize().background(t.ground).clickable(remember { MutableInteractionSource() }, null) {}.safeDrawingPadding().verticalScroll(rememberScrollState()),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
            TextButton(onClick = { model.endPairing() }) { Text(stringResource(R.string.shell_cancel)) }
        }
        Column(
            Modifier.widthIn(max = 480.dp).fillMaxWidth().padding(horizontal = 24.dp).padding(top = 8.dp, bottom = 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            val s = session
            if (s == null) ScanCode(flow) else PairingSteps(model, flow, s)
        }
    }
}

// The camera

private enum class CameraAccess { Asking, Ready, Denied, None, Busy }

@Composable
private fun ScanCode(flow: PairingFlow) {
    val t = AiTheme.tokens
    val context = LocalContext.current
    val refusal by flow.refusal.collectAsState()
    var asked by remember { mutableStateOf(false) }
    var access by remember { mutableStateOf(CameraAccess.Asking) }
    fun allowed() = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    val question = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { access = if (it) CameraAccess.Ready else CameraAccess.Denied }
    LifecycleResumeEffect(Unit) {
        // Access may have been given in the system's settings meanwhile.
        access = when {
            CodeCamera.pick(context.getSystemService(CameraManager::class.java)) == null -> CameraAccess.None
            allowed() -> CameraAccess.Ready
            asked -> CameraAccess.Denied
            else -> CameraAccess.Asking
        }
        if (access == CameraAccess.Asking) {
            asked = true
            question.launch(Manifest.permission.CAMERA)
        }
        onPauseOrDispose { }
    }

    Title(stringResource(R.string.pair_title))
    Words(stringResource(R.string.pair_open_settings))
    Box(
        Modifier.widthIn(max = 360.dp).fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(20.dp))
            .background(if (access == CameraAccess.Asking || access == CameraAccess.Ready) Color.Black else t.text.copy(alpha = 0.06f)),
        contentAlignment = Alignment.Center,
    ) {
        when (access) {
            CameraAccess.Asking -> {}
            CameraAccess.Ready -> CameraView({ flow.take(it) }, { access = CameraAccess.Busy })
            CameraAccess.Denied -> Instead(stringResource(R.string.pair_camera_denied)) {
                OutlinedButton(onClick = {
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }) { Text(stringResource(R.string.pair_open_system_settings)) }
            }
            CameraAccess.None -> Instead(stringResource(R.string.pair_camera_none)) {}
            CameraAccess.Busy -> Instead(stringResource(R.string.pair_camera_busy)) {}
        }
    }
    refusal?.let { why ->
        Row(Modifier.semantics { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Error, contentDescription = null, tint = ThemeTokens.danger, modifier = Modifier.size(16.dp))
            Spacer(Modifier.size(6.dp))
            Text(refusalWords(why), fontSize = 13.sp, color = ThemeTokens.danger)
        }
    }
    OutlinedButton(onClick = {
        // Read on this tap and at no other time.
        val clip = (context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager)?.primaryClip
        flow.take(clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString() ?: "")
    }) {
        Icon(Icons.Filled.ContentPaste, contentDescription = null, modifier = Modifier.size(18.dp))
        Spacer(Modifier.size(8.dp))
        Text(stringResource(R.string.pair_paste))
    }
    Text(stringResource(R.string.pair_paste_hint), fontSize = 13.sp, color = t.secondaryText, textAlign = TextAlign.Center)
}

@Composable
internal fun refusalWords(why: PairingRefusal): String = stringResource(
    when (why) {
        PairingRefusal.Other -> R.string.pair_refusal_other
        PairingRefusal.Insecure -> R.string.pair_refusal_insecure
        PairingRefusal.Incomplete -> R.string.pair_refusal_incomplete
    },
)

@Composable
private fun CameraView(found: (String) -> Unit, failed: () -> Unit) {
    var view by remember { mutableStateOf<CodeCamera?>(null) }
    val label = stringResource(R.string.pair_camera_view)
    AndroidView(
        factory = { CodeCamera(it, found, failed).also { made -> view = made } },
        onRelease = { it.stop() },
        modifier = Modifier.fillMaxSize().semantics { contentDescription = label },
    )
    LifecycleResumeEffect(view) {
        view?.start()
        onPauseOrDispose { view?.stop() }
    }
}

@Composable
private fun Instead(words: String, action: @Composable () -> Unit) {
    val t = AiTheme.tokens
    Column(Modifier.padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Icon(Icons.Filled.CameraAlt, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(36.dp))
        Text(words, fontSize = 15.sp, color = t.secondaryText, textAlign = TextAlign.Center)
        action()
    }
}

// The steps

@Composable
private fun PairingSteps(model: AppModel, flow: PairingFlow, session: PairingSession) {
    val t = AiTheme.tokens
    val state by session.state.collectAsState()
    val retrying by session.isRetrying.collectAsState()
    val offline by model.network.isOffline.collectAsState()
    Spacer(Modifier.height(24.dp))
    when (val s = state) {
        PairingState.Connecting -> {
            ConnectingMark()
            Title(stringResource(if (retrying) R.string.pair_connecting_again else R.string.shell_connecting))
            if (offline) Words(stringResource(R.string.pair_offline))
            else if (retrying) Words(stringResource(R.string.pair_dropped))
        }
        is PairingState.Allow -> {
            Title(stringResource(R.string.pair_allow))
            val spoken = s.number.toCharArray().joinToString(" ")
            Text(
                s.number, fontSize = 56.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 6.sp, color = t.text,
                modifier = Modifier.semantics { contentDescription = spoken },
            )
            Words(stringResource(R.string.pair_allow_hint))
            if (retrying) Row(verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(14.dp), color = t.secondaryText, strokeWidth = 2.dp)
                Spacer(Modifier.size(8.dp))
                Text(stringResource(if (offline) R.string.pair_offline else R.string.pair_connecting_again), fontSize = 13.sp, color = t.secondaryText)
            }
        }
        PairingState.Done -> End(Icons.Filled.CheckCircle, ThemeTokens.success, stringResource(R.string.pair_done), null)
        PairingState.Refused -> End(Icons.Filled.PanTool, ThemeTokens.warning, stringResource(R.string.pair_refused), stringResource(R.string.pair_refused_hint), flow)
        PairingState.Expired -> End(Icons.Filled.TimerOff, ThemeTokens.warning, stringResource(R.string.pair_expired), stringResource(R.string.pair_expired_hint), flow)
        PairingState.NotKept -> End(Icons.Filled.Warning, ThemeTokens.danger, stringResource(R.string.pair_not_kept), stringResource(R.string.pair_not_kept_hint), flow)
        PairingState.Unreachable -> {
            End(Icons.Filled.WifiOff, ThemeTokens.warning, stringResource(R.string.pair_unreachable), stringResource(R.string.pair_unreachable_hint))
            Wide(stringResource(R.string.pair_try_again)) { session.start() }
            TextButton(onClick = { flow.scanAgain() }) { Text(stringResource(R.string.pair_scan_another)) }
        }
        PairingState.Untrusted -> End(Icons.Filled.GppBad, ThemeTokens.danger, stringResource(R.string.pair_untrusted), stringResource(R.string.pair_untrusted_hint), flow)
        PairingState.NotASpace -> End(Icons.AutoMirrored.Filled.Help, ThemeTokens.warning, stringResource(R.string.pair_not_a_space), Urls.host(session.space) ?: "", flow)
    }
}

/** How it ended, and with [flow] the way back to the camera. */
@Composable
private fun End(icon: ImageVector, tint: Color, title: String, words: String?, flow: PairingFlow? = null) {
    Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(48.dp))
    Title(title)
    if (words != null) Words(words)
    if (flow != null) Wide(stringResource(R.string.pair_scan_new)) { flow.scanAgain() }
}

@Composable
private fun Title(text: String) = Text(
    text, fontSize = 22.sp, fontWeight = FontWeight.SemiBold, color = AiTheme.tokens.text, textAlign = TextAlign.Center,
    modifier = Modifier.semantics { heading(); liveRegion = LiveRegionMode.Polite },
)

@Composable
private fun Words(text: String) = Text(text, fontSize = 15.sp, color = AiTheme.tokens.secondaryText, textAlign = TextAlign.Center)

@Composable
internal fun Wide(text: String, onClick: () -> Unit) {
    Button(onClick = onClick, shape = RoundedCornerShape(AiTheme.tokens.radiusSmall), modifier = Modifier.fillMaxWidth()) {
        Text(text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(vertical = 6.dp))
    }
}

// Not let in

/** In place of a Space whose computer does not know this phone, or not any more: a new code is the way back. */
@Composable
internal fun UnpairedView(model: AppModel, connection: Connection, modifier: Modifier = Modifier) {
    val again = connection.isPaired
    Unavailable(
        Icons.Filled.QrCodeScanner,
        if (again) stringResource(R.string.pair_scan_again_to_use, connection.name) else stringResource(R.string.pair_not_connected_yet),
        (if (again) stringResource(R.string.pair_was_removed) + "\n" else "") + stringResource(R.string.pair_new_code_hint),
        modifier,
    ) {
        Button(onClick = { model.startPairing(name = connection.name) }) { Text(stringResource(R.string.pair_scan)) }
        TextButton(onClick = { model.showingSpaces = true }) { Text(stringResource(R.string.shell_spaces)) }
    }
}
