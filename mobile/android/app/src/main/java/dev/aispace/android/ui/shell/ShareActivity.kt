package dev.aispace.android.ui.shell

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.lifecycleScope
import dev.aispace.android.AISpaceApplication
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.SharedCaptureDraft
import dev.aispace.android.core.SharedUris
import dev.aispace.android.live.CapturePicture
import dev.aispace.android.live.SharedCaptureModel
import dev.aispace.android.ui.theme.AISpaceTheme
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import dev.aispace.android.web.SpaceProfile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * A picture shared to ai-space from another app (`ACTION_SEND`, `image/` types), and Settings › Pending
 * Shares: the iPhone's share extension and its editor (iOS Views/SharedCaptureView.swift). Text is not
 * taken: the iPhone and the web keep only pictures this way (`POST /api/capture/text` is the desktop's).
 */
class ShareActivity : ComponentActivity() {
    private val model: AppModel get() = (application as AISpaceApplication).model
    private lateinit var shares: SharedCaptureModel

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // The Space's cookies are read from its WebView profile, which opens once WebView has loaded.
        window.decorView.post { SpaceProfile.warmUp() }
        shares = model.sharedCaptures(lifecycleScope)
        setContent {
            AISpaceTheme(model.theme, model.appearance, model.themeAdjustments) {
                SharedCaptureScreen(shares, close = ::finishEditing)
            }
        }
        if (savedInstanceState == null) receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receive(intent)
    }

    override fun onStop() {
        // Leaving the editor, however, still writes a note typed just before.
        shares.flushText()
        super.onStop()
    }

    private fun finishEditing() {
        shares.flushText()
        finish()
    }

    private fun receive(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val uri = stream(intent)?.takeIf { acceptable(it) }
        lifecycleScope.launch {
            shares.receive(uri?.let { withContext(Dispatchers.IO) { CapturePicture.read(contentResolver, it) } })
        }
    }

    /** Only another app's content: never `file:`, never this app's own provider (see [SharedUris]). */
    private fun acceptable(uri: Uri): Boolean {
        val authority = uri.authority
        val owner = authority?.let {
            try {
                packageManager.resolveContentProvider(it, 0)?.packageName
            } catch (e: Exception) {
                null
            }
        }
        return SharedUris.accepts(uri.scheme, authority, owner, packageName).also { ok ->
            if (!ok) android.util.Log.w("ai-space-share", "refused a shared address: ${uri.scheme}://$authority")
        }
    }

    private fun stream(intent: Intent): Uri? = if (Build.VERSION.SDK_INT >= 33) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
        @Suppress("DEPRECATION")
        intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
    } ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.uri
}

/** The editor and the pending list, in the app's theme. */
@Composable
fun SharedCaptureScreen(model: SharedCaptureModel, close: () -> Unit) {
    val t = AiTheme.tokens
    // System bar icons follow the app's light or dark, as on the pages.
    val view = androidx.compose.ui.platform.LocalView.current
    androidx.compose.runtime.SideEffect {
        val window = (view.context as? android.app.Activity)?.window ?: return@SideEffect
        androidx.core.view.WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightStatusBars = !t.dark
            isAppearanceLightNavigationBars = !t.dark
        }
    }
    Column(Modifier.fillMaxSize().background(t.ground).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 8.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.app_name), fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = t.text, modifier = Modifier.weight(1f))
            TextButton(onClick = close, enabled = !model.busy && !model.receiving) {
                Text(stringResource(R.string.share_done), color = t.accent, fontWeight = FontWeight.SemiBold)
            }
        }
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (model.receiving) item("receiving") { Progress(stringResource(R.string.share_loading_picture)) }
            model.receipt?.let { receipt ->
                item("receipt") {
                    Panel {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = Color(0xFF34C759))
                            Text(stringResource(R.string.share_saved), color = t.text, fontWeight = FontWeight.SemiBold)
                        }
                        Text(receipt, color = t.text)
                    }
                }
            }
            model.draft?.let { draft -> item("draft-${draft.id}") { Editor(model, draft) } }
            if (model.loading) item("loading") { Progress(stringResource(R.string.share_loading_targets)) }
            model.error?.let { error ->
                item("error") {
                    Panel {
                        Text(error, color = ThemeTokens.danger, fontSize = 15.sp)
                        if (model.draft != null) {
                            TextButton(onClick = { model.loadTargets() }, enabled = !model.busy && !model.loading) {
                                Text(stringResource(R.string.share_reload), color = t.accent)
                            }
                        }
                    }
                }
            }
            if (model.drafts.isNotEmpty()) {
                item("pending-title") {
                    Text(
                        stringResource(R.string.share_pending), fontSize = 13.sp, fontWeight = FontWeight.Medium, color = t.secondaryText,
                        modifier = Modifier.padding(start = 4.dp, top = 12.dp),
                    )
                }
                items(model.drafts, key = { "pending-${it.id}" }) { item -> PendingRow(model, item) }
            } else if (model.draft == null && model.receipt == null && model.error == null && !model.receiving) {
                item("none") { Text(stringResource(R.string.share_none), color = t.secondaryText, modifier = Modifier.padding(4.dp)) }
            }
        }
    }
    model.deleting?.let { item ->
        AlertDialog(
            onDismissRequest = { model.deleting = null },
            title = { Text(stringResource(R.string.share_delete_question)) },
            confirmButton = {
                TextButton(onClick = {
                    model.discard(item)
                    model.deleting = null
                }) { Text(stringResource(R.string.share_delete), color = ThemeTokens.danger) }
            },
            dismissButton = { TextButton(onClick = { model.deleting = null }) { Text(stringResource(R.string.share_cancel)) } },
        )
    }
}

@Composable
private fun Editor(model: SharedCaptureModel, draft: SharedCaptureDraft) {
    val t = AiTheme.tokens
    val preview = rememberPicture(model, draft, 1024)
    Panel {
        preview?.let {
            Image(
                it, contentDescription = stringResource(R.string.share_picture), contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxWidth().heightIn(max = 240.dp).clip(RoundedCornerShape(12.dp)),
            )
        }
        if (model.spaces.size > 1) {
            Choice(
                stringResource(R.string.share_space),
                model.spaces.firstOrNull { it.id == draft.connection }?.name ?: "",
                model.spaces.map { it.id to it.name },
                enabled = !model.busy && !draft.attempted,
            ) { model.changeSpace(it) }
        }
        Choice(
            stringResource(R.string.share_save_to),
            model.targets.firstOrNull { it.id == draft.target }?.let(::targetName) ?: stringResource(R.string.share_no_destination),
            model.targets.map { it.id to targetName(it) },
            enabled = !model.busy && !model.loading && !draft.attempted,
        ) { model.changeTarget(it) }
        // The field keeps its own value, so keys typed fast are never lost to a round trip through the model.
        var note by remember(draft.id) { mutableStateOf(TextFieldValue(draft.text)) }
        OutlinedTextField(
            value = note,
            onValueChange = {
                note = it.copy(text = it.text.take(dev.aispace.android.core.ScreenshotRules.MAX_TEXT))
                model.changeText(note.text)
            },
            placeholder = { Text(stringResource(R.string.share_note)) },
            enabled = !model.busy && !draft.attempted,
            minLines = 2, maxLines = 5,
            modifier = Modifier.fillMaxWidth(),
        )
        if (draft.attempted) Text(stringResource(R.string.share_frozen), fontSize = 13.sp, color = t.secondaryText)
        Button(
            onClick = { model.save() },
            enabled = model.canSave,
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (model.busy) {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = androidx.compose.material3.LocalContentColor.current)
                Spacer(Modifier.width(8.dp))
            }
            Text(stringResource(if (draft.attempted) R.string.share_retry else R.string.share_save))
        }
        Text(stringResource(R.string.share_footer), fontSize = 13.sp, color = t.secondaryText)
    }
}

private fun targetName(target: dev.aispace.android.core.ScreenshotRules.Target): String =
    target.displayTitle() + (target.peer?.let { " · $it" } ?: "")

/** A labelled value that opens a menu of choices. */
@Composable
private fun <T> Choice(label: String, value: String, options: List<Pair<T, String>>, enabled: Boolean, onSelect: (T) -> Unit) {
    val t = AiTheme.tokens
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .clip(RoundedCornerShape(10.dp))
                .clickable(enabled = enabled && options.isNotEmpty()) { open = true }
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(label, color = t.text, modifier = Modifier.weight(1f))
            Text(value, color = if (enabled) t.accent else t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (options.isNotEmpty()) Icon(Icons.Outlined.UnfoldMore, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(18.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for ((key, name) in options) {
                DropdownMenuItem(text = { Text(name) }, onClick = {
                    open = false
                    onSelect(key)
                })
            }
        }
    }
}

@Composable
private fun PendingRow(model: SharedCaptureModel, item: SharedCaptureDraft) {
    val t = AiTheme.tokens
    val thumb = rememberPicture(model, item, 128)
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(t.text.copy(alpha = 0.03f))
            .border(1.dp, t.hairline, RoundedCornerShape(12.dp))
            .clickable(enabled = !model.busy) { model.edit(item) }
            .padding(start = 12.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(44.dp)) {
            thumb?.let { Image(it, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize()) }
        }
        Text(
            item.text.ifEmpty { stringResource(R.string.share_picture) }, color = t.text, maxLines = 2, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        IconButton(onClick = { model.deleting = item }, enabled = !model.busy) {
            Icon(Icons.Outlined.Delete, contentDescription = stringResource(R.string.share_delete), tint = ThemeTokens.danger)
        }
    }
}

/** The draft's picture, decoded off the main thread at most [maxPixels] on its longer side. */
@Composable
private fun rememberPicture(model: SharedCaptureModel, item: SharedCaptureDraft, maxPixels: Int): ImageBitmap? {
    val picture by produceState<ImageBitmap?>(null, item.id, maxPixels) {
        value = withContext(Dispatchers.IO) {
            model.picture(item.id)?.let { CapturePicture.preview(it, maxPixels) }?.asImageBitmap()
        }
    }
    return picture
}

@Composable
private fun Progress(label: String) {
    val t = AiTheme.tokens
    Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = t.accent)
        Text(label, color = t.secondaryText)
    }
}

@Composable
private fun Panel(content: @Composable () -> Unit) {
    val t = AiTheme.tokens
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(t.solid)
            .border(1.dp, t.hairline, RoundedCornerShape(16.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) { content() }
}
