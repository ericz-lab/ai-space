package dev.aispace.android.ui.shell

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.CenterFocusWeak
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.ScreenshotRules
import dev.aispace.android.live.CapturePicture
import dev.aispace.android.live.ScreenshotCapture
import dev.aispace.android.live.ScreenshotCapture.Phase
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import dev.aispace.android.ui.theme.glass
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The screenshot offer and its card (iOS Views/ScreenshotOverlay.swift), drawn over every page and
 * cover of the app. The offer and the receipt sit at the top, where the iPhone has them at the bottom:
 * Android's own screenshot preview and its "detected this screenshot" note take the bottom for the
 * first seconds. While only they are up, touches outside them go through to the page; the card dims
 * the page and takes them.
 */
@Composable
fun BoxScope.ScreenshotOverlay(capture: ScreenshotCapture) {
    val phase = capture.phase
    var lastBar by remember { mutableStateOf<Phase?>(null) }
    if (phase is Phase.Offered || phase is Phase.Saved) lastBar = phase
    AnimatedVisibility(
        phase is Phase.Offered || phase is Phase.Saved,
        enter = slideInVertically { -it } + fadeIn(), exit = slideOutVertically { -it } + fadeOut(),
        modifier = Modifier.align(Alignment.TopCenter),
    ) {
        when (val p = lastBar) {
            is Phase.Saved -> SavedBar(capture, p)
            else -> OfferBar(capture)
        }
    }
    val card = phase is Phase.Loading || phase is Phase.NeedsPick || phase is Phase.Composing || phase is Phase.Saving || phase is Phase.Failed
    if (card) {
        val focus = LocalFocusManager.current
        BackHandler(enabled = phase !is Phase.Saving) { capture.dismiss() }
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.35f))
                .clickable(remember { MutableInteractionSource() }, indication = null) { focus.clearFocus() },
        )
        Box(
            Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding().padding(16.dp),
            contentAlignment = Alignment.Center,
        ) {
            Card(capture)
        }
    }
}

/** Where it goes is chosen here, one button per target; the last one chosen stands out. */
@Composable
private fun OfferBar(capture: ScreenshotCapture) {
    val t = AiTheme.tokens
    Bar {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(Icons.Outlined.CenterFocusWeak, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
                Text(stringResource(R.string.capture_keep_question), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = t.text, modifier = Modifier.weight(1f))
                CloseButton { capture.dismiss() }
            }
            val targets = capture.targets
            if (targets.isEmpty()) {
                TargetButton(stringResource(R.string.capture_save_to_spark), chosen = true, fill = true) { capture.accept() }
            } else if (targets.size <= 3) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (target in targets) {
                        TargetButton(target.displayTitle(), chosen = target.id == capture.target?.id, fill = true, modifier = Modifier.weight(1f)) { capture.accept(target) }
                    }
                }
            } else {
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (target in targets) {
                        TargetButton(target.displayTitle(), chosen = target.id == capture.target?.id, fill = false) { capture.accept(target) }
                    }
                }
            }
        }
    }
}

@Composable
private fun TargetButton(title: String, chosen: Boolean, fill: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val t = AiTheme.tokens
    val label: @Composable RowScope.() -> Unit = {
        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
    }
    val m = if (fill) modifier.fillMaxWidth() else modifier
    if (chosen) {
        Button(onClick = onClick, modifier = m, colors = ButtonDefaults.buttonColors(containerColor = t.accent, contentColor = Color.White), content = label)
    } else {
        OutlinedButton(onClick = onClick, modifier = m, colors = ButtonDefaults.outlinedButtonColors(contentColor = t.accent), content = label)
    }
}

@Composable
private fun SavedBar(capture: ScreenshotCapture, saved: Phase.Saved) {
    val t = AiTheme.tokens
    Bar {
        Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = ThemeTokens.success, modifier = Modifier.size(22.dp))
        Text(
            stringResource(R.string.capture_saved_to, saved.label), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = t.text,
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
        )
        saved.url?.let { url ->
            OutlinedButton(onClick = { capture.open(url) }, colors = ButtonDefaults.outlinedButtonColors(contentColor = t.accent)) {
                Text(stringResource(R.string.capture_open))
            }
        }
        CloseButton { capture.dismiss() }
    }
}

@Composable
private fun CloseButton(onClick: () -> Unit) {
    IconButton(onClick = onClick, modifier = Modifier.size(32.dp)) {
        Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.capture_dismiss), tint = AiTheme.tokens.secondaryText, modifier = Modifier.size(18.dp))
    }
}

@Composable
private fun Bar(content: @Composable RowScope.() -> Unit) {
    Row(
        Modifier
            .statusBarsPadding()
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .fillMaxWidth()
            .glass(22.dp, AiTheme.tokens.solid, AiTheme.tokens.hairline)
            // The bar takes its own touches; the page around it keeps the rest.
            .clickable(remember { MutableInteractionSource() }, indication = null) {}
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        content = content,
    )
}

/** The card: reading the screenshot, picking one, or a line of words and Save. */
@Composable
private fun Card(capture: ScreenshotCapture) {
    val t = AiTheme.tokens
    val phase = capture.phase
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            capture.picked(withContext(Dispatchers.IO) { CapturePicture.read(context.contentResolver, uri) })
        }
    }
    var writing by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    Column(
        Modifier
            .fillMaxWidth()
            .glass(24.dp, t.solid, t.hairline)
            .clickable(remember { MutableInteractionSource() }, indication = null) {}
            .padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val title = capture.target?.let { stringResource(R.string.capture_save_to, it.displayTitle()) } ?: stringResource(R.string.capture_keep_title)
            Text(title, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = t.text, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            TextButton(onClick = { capture.dismiss() }, enabled = phase !is Phase.Saving) { Text(stringResource(R.string.capture_cancel), color = t.accent) }
        }
        when (phase) {
            is Phase.Loading -> Row(
                Modifier.fillMaxWidth().heightIn(min = 120.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
            ) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = t.accent)
                Text(stringResource(R.string.capture_reading), color = t.secondaryText)
            }
            is Phase.NeedsPick -> {
                Text(phase.reason, fontSize = 14.sp, color = t.secondaryText)
                Button(
                    onClick = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    modifier = Modifier.fillMaxWidth(), colors = ButtonDefaults.buttonColors(containerColor = t.accent, contentColor = Color.White),
                ) {
                    Icon(Icons.Outlined.PhotoLibrary, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.capture_pick))
                }
            }
            else -> {
                capture.picture?.preview?.let { preview ->
                    Image(
                        preview, contentDescription = null, contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = if (writing) 140.dp else 320.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .border(1.dp, t.hairline, RoundedCornerShape(12.dp)),
                    )
                }
                OutlinedTextField(
                    value = capture.text,
                    onValueChange = { capture.text = it.take(ScreenshotRules.MAX_TEXT) },
                    placeholder = { Text(stringResource(R.string.capture_add_line)) },
                    enabled = phase !is Phase.Saving,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth().onFocusChanged { writing = it.isFocused },
                )
                if (phase is Phase.Failed) Text(phase.message, fontSize = 13.sp, color = ThemeTokens.danger)
                Button(
                    onClick = {
                        focus.clearFocus()
                        capture.save()
                    },
                    enabled = phase !is Phase.Saving && capture.picture != null,
                    modifier = Modifier.fillMaxWidth(), colors = ButtonDefaults.buttonColors(containerColor = t.accent, contentColor = Color.White),
                ) {
                    if (phase is Phase.Saving) {
                        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                        Spacer(Modifier.width(8.dp))
                    }
                    val name = capture.target?.displayTitle() ?: stringResource(R.string.capture_spark)
                    Text(if (capture.isFailed) stringResource(R.string.capture_retry) else stringResource(R.string.capture_save_to, name))
                }
            }
        }
    }
}
