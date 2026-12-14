package dev.aispace.android.ui.hub

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.aispace.android.core.ChatMarkdown
import dev.aispace.android.core.MdBlock
import dev.aispace.android.core.ReplyImages
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request

/**
 * An agent's text with its Markdown blocks laid out, as the panel's chat draws them (`.md`) and the
 * iPhone's ChatMarkdownText does: headings, paragraphs, lists (ordered and nested), quotes, code
 * blocks that scroll sideways in a monospaced face, tables, rules. Inline styles go through
 * [inlineMarkdown]. The blocks come from [ChatMarkdown], which reads a reply still streaming.
 */
@Composable
internal fun MarkdownText(text: String, color: Color, link: Color = ThemeTokens.link) {
    val blocks = remember(text) { ChatMarkdown.parse(text) }
    // The panel's chat text: 13 px at 1.65 on a desktop; a phone reads it a little larger.
    val body = MaterialTheme.typography.bodyMedium.copy(fontSize = 15.sp, lineHeight = 24.sp, color = color)
    val pictures = LocalReplyImages.current
    // The picture shown full size: its fetch address and alt.
    var viewing by remember { mutableStateOf<Pair<String, String>?>(null) }
    val open: ((String, String) -> Unit)? = remember(pictures) {
        pictures?.let { p -> { src: String, alt: String -> p.source(src)?.let { viewing = it to alt } } }
    }
    SelectionContainer {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            for (b in blocks) Block(b, body, link, open)
        }
    }
    val shown = viewing
    if (pictures != null && shown != null) ImageViewer(pictures, shown.first, shown.second) { viewing = null }
}

/**
 * The pictures of the shown conversation's replies: the agent's route [base] and the
 * conversation's [session] for paths on its machine (docs/panel.md#chat), fetched with the
 * Space's [api] and its sign-in. Provided by the chat page; without it a path stays as written.
 */
internal class ReplyImageSource(val api: SpaceApi, val base: String, val session: String?) {
    /** Where [src] is fetched from, or null when it cannot be (no conversation yet, not a picture). */
    fun source(src: String): String? = ReplyImages.source(src, base, session)

    /** The picture's bytes: the Space's route with its sign-in, a web picture without it. */
    suspend fun bytes(url: String): ByteArray = if (ReplyImages.isWeb(url) && !sameSpace(url)) {
        withContext(Dispatchers.IO) {
            SpaceApi.sharedClient.newCall(Request.Builder().url(url).header("Accept", "image/*").build()).execute().use { r ->
                if (!r.isSuccessful) throw java.io.IOException("HTTP ${r.code}")
                val body = r.body ?: throw java.io.IOException("no body")
                if (body.contentLength() > MAX_BYTES) throw java.io.IOException("too large")
                body.bytes()
            }
        }
    } else {
        api.data(url)
    }

    private fun sameSpace(url: String): Boolean =
        dev.aispace.android.core.Urls.parse(url)?.let { dev.aispace.android.core.ConnectionRules.sameOrigin(it, api.base) } == true

    companion object {
        const val MAX_BYTES = 30L * 1024 * 1024
    }
}

internal val LocalReplyImages = compositionLocalOf<ReplyImageSource?> { null }

@Composable
private fun Inline(
    text: String, style: TextStyle, link: Color, modifier: Modifier = Modifier, align: TextAlign? = null,
    open: ((String, String) -> Unit)? = null,
) {
    val t = AiTheme.tokens
    val shown = remember(text, link, t.dark, open) {
        inlineMarkdown(text, link = link, code = ThemeTokens.link.copy(alpha = 0.10f), openImage = open?.let { o -> { src -> o(src, "") } })
    }
    Text(shown, style = if (align != null) style.copy(textAlign = align) else style, modifier = modifier)
}

@Composable
private fun Block(block: MdBlock, body: TextStyle, link: Color, open: ((String, String) -> Unit)? = null) {
    val t = AiTheme.tokens
    when (block) {
        is MdBlock.Paragraph -> Inline(block.text, body, link, open = open)
        is MdBlock.Image -> ReplyImage(block, body, link, open)
        is MdBlock.Heading -> {
            val (size, weight) = when (block.level) {
                1 -> 20.sp to FontWeight.Bold
                2 -> 18.sp to FontWeight.SemiBold
                3 -> 16.sp to FontWeight.SemiBold
                else -> 15.sp to FontWeight.SemiBold
            }
            Inline(block.text, body.copy(fontSize = size, lineHeight = size * 1.4f, fontWeight = weight), link, Modifier.padding(top = 2.dp), open = open)
        }
        is MdBlock.Code -> {
            val shape = RoundedCornerShape(8.dp)
            Box(
                Modifier.fillMaxWidth().clip(shape).background(t.codeBackground).border(1.dp, t.hairline, shape)
                    .horizontalScroll(rememberScrollState()),
            ) {
                Text(
                    block.text.trimEnd('\n'), softWrap = false,
                    style = body.copy(fontFamily = FontFamily.Monospace, fontSize = 12.5.sp, lineHeight = 19.sp),
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                )
            }
        }
        MdBlock.Rule -> HorizontalDivider(color = t.hairline, modifier = Modifier.padding(vertical = 4.dp))
        is MdBlock.Quote -> {
            val bar = t.accent.copy(alpha = 0.5f)
            Column(
                Modifier.fillMaxWidth()
                    .drawBehind {
                        val w = 3.dp.toPx()
                        val x = if (layoutDirection == LayoutDirection.Rtl) size.width - w / 2 else w / 2
                        drawLine(bar, Offset(x, 0f), Offset(x, size.height), strokeWidth = w)
                    }
                    .padding(start = 13.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (b in block.blocks) Block(b, body.copy(color = t.secondaryText), link, open)
            }
        }
        is MdBlock.ListBlock -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEachIndexed { i, item ->
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        if (block.ordered) "${block.start + i}." else "•",
                        style = body.copy(color = t.secondaryText, textAlign = TextAlign.End),
                        modifier = Modifier.widthIn(min = if (block.ordered) 20.dp else 12.dp),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (item.text.isNotEmpty()) Inline(item.text, body, link, open = open)
                        for (b in item.blocks) Block(b, body, link, open)
                    }
                }
            }
        }
        is MdBlock.Table -> Table(block, body, link, open)
    }
}

/** A table that scrolls sideways when it is wider than the reply; each column as wide as its longest cell wants, within bounds. */
@Composable
private fun Table(table: MdBlock.Table, body: TextStyle, link: Color, open: ((String, String) -> Unit)?) {
    val t = AiTheme.tokens
    val widths = remember(table) { ChatMarkdown.columnWidths(table).map { (it * 7.5f + 16f).coerceIn(64f, 220f).dp } }
    val shape = RoundedCornerShape(8.dp)
    val cell = body.copy(fontSize = 13.sp, lineHeight = 19.sp)
    Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
        Column(Modifier.clip(shape).border(1.dp, t.hairline, shape)) {
            @Composable
            fun Line(cells: List<String>, head: Boolean) {
                Row(Modifier.then(if (head) Modifier.background(t.solid.copy(alpha = 0.6f)) else Modifier)) {
                    table.header.indices.forEach { i ->
                        val align = when (table.align.getOrNull(i)) {
                            MdBlock.Align.Center -> TextAlign.Center
                            MdBlock.Align.End -> TextAlign.End
                            else -> TextAlign.Start
                        }
                        Inline(
                            cells.getOrNull(i) ?: "", if (head) cell.copy(fontWeight = FontWeight.SemiBold) else cell, link,
                            Modifier.width(widths[i]).padding(horizontal = 8.dp, vertical = 6.dp), align, open,
                        )
                    }
                }
            }
            Line(table.header, head = true)
            for (row in table.rows) {
                HorizontalDivider(color = t.hairline, modifier = Modifier.width(widths.fold(0.dp) { a, b -> a + b }))
                Line(row, head = false)
            }
        }
    }
}

/**
 * A picture of the reply (`![alt](src)` on its own line), as the panel's chat shows one (`.md-img`):
 * as wide as the reply, at most 420 dp high, rounded; its alt in a quiet box while it loads or when
 * it cannot. A tap opens it full size. A source with nowhere to fetch it from shows as written.
 */
@Composable
private fun ReplyImage(block: MdBlock.Image, body: TextStyle, link: Color, open: ((String, String) -> Unit)?) {
    val t = AiTheme.tokens
    val pictures = LocalReplyImages.current
    val url = pictures?.source(block.src)
    if (pictures == null || url == null) {
        // Nowhere to fetch it from (no conversation yet, or a page without the Space's sign-in):
        // a web picture as a link, a path as the Markdown it is.
        val uri = LocalUriHandler.current
        if (ReplyImages.isWeb(block.src)) {
            Text(
                block.alt.ifEmpty { block.src }, style = body.copy(color = link),
                modifier = Modifier.clickable { runCatching { uri.openUri(block.src) } },
            )
        } else {
            Text("![${block.alt}](${block.src})", style = body)
        }
        return
    }
    val bitmap by produceState<ImageBitmap?>(null, url) {
        value = loadBitmap(pictures, url, 1600)
    }
    val shape = RoundedCornerShape(10.dp)
    val shown = bitmap
    val describe = Modifier.semantics { contentDescription = block.alt.ifEmpty { block.src.substringAfterLast('/') } }
    if (shown != null) {
        Image(
            shown, contentDescription = null, contentScale = ContentScale.Fit,
            modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp).clip(shape)
                .then(describe)
                .clickable { if (open != null) open(block.src, block.alt) },
        )
    } else {
        Box(
            Modifier.fillMaxWidth().heightIn(min = 72.dp).clip(shape).background(t.codeBackground).border(1.dp, t.hairline, shape)
                .then(describe),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                block.alt.ifEmpty { block.src.substringAfterLast('/') },
                style = body.copy(color = t.secondaryText, fontSize = 13.sp),
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}

/** The picture at [url] decoded to at most about [longSide] px on its long side; null when it cannot be read. */
private suspend fun loadBitmap(pictures: ReplyImageSource, url: String, longSide: Int): ImageBitmap? = try {
    val bytes = pictures.bytes(url)
    withContext(Dispatchers.Default) {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@withContext null
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= longSide) sample *= 2
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
    }
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    null
}

/** A picture full size over everything: pinch to zoom, drag when zoomed, a tap or Back closes it. */
@Composable
private fun ImageViewer(pictures: ReplyImageSource, url: String, alt: String, onClose: () -> Unit) {
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        val bitmap by produceState<ImageBitmap?>(null, url) { value = loadBitmap(pictures, url, 4096) }
        var scale by remember(url) { mutableFloatStateOf(1f) }
        var offset by remember(url) { mutableStateOf(Offset.Zero) }
        val state = rememberTransformableState { zoom, pan, _ ->
            scale = (scale * zoom).coerceIn(1f, 6f)
            offset = if (scale == 1f) Offset.Zero else offset + pan
        }
        Box(
            Modifier.fillMaxSize().background(Color.Black).clickable(onClick = onClose),
            contentAlignment = Alignment.Center,
        ) {
            val shown = bitmap
            if (shown != null) {
                Image(
                    shown, contentDescription = alt.ifEmpty { null }, contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize().transformable(state)
                        .graphicsLayer(scaleX = scale, scaleY = scale, translationX = offset.x, translationY = offset.y),
                )
            } else {
                Text(alt.ifEmpty { url.substringAfterLast('/') }, color = Color.White.copy(alpha = 0.7f), modifier = Modifier.padding(24.dp))
            }
        }
    }
}
