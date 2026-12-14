package dev.aispace.android.ui.hub

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.core.ChatMarkdown
import dev.aispace.android.core.MdBlock
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens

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
    SelectionContainer {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            for (b in blocks) Block(b, body, link)
        }
    }
}

@Composable
private fun Inline(text: String, style: TextStyle, link: Color, modifier: Modifier = Modifier, align: TextAlign? = null) {
    val t = AiTheme.tokens
    val shown = remember(text, link, t.dark) { inlineMarkdown(text, link = link, code = ThemeTokens.link.copy(alpha = 0.10f)) }
    Text(shown, style = if (align != null) style.copy(textAlign = align) else style, modifier = modifier)
}

@Composable
private fun Block(block: MdBlock, body: TextStyle, link: Color) {
    val t = AiTheme.tokens
    when (block) {
        is MdBlock.Paragraph -> Inline(block.text, body, link)
        is MdBlock.Heading -> {
            val (size, weight) = when (block.level) {
                1 -> 20.sp to FontWeight.Bold
                2 -> 18.sp to FontWeight.SemiBold
                3 -> 16.sp to FontWeight.SemiBold
                else -> 15.sp to FontWeight.SemiBold
            }
            Inline(block.text, body.copy(fontSize = size, lineHeight = size * 1.4f, fontWeight = weight), link, Modifier.padding(top = 2.dp))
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
                for (b in block.blocks) Block(b, body.copy(color = t.secondaryText), link)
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
                        if (item.text.isNotEmpty()) Inline(item.text, body, link)
                        for (b in item.blocks) Block(b, body, link)
                    }
                }
            }
        }
        is MdBlock.Table -> Table(block, body, link)
    }
}

/** A table that scrolls sideways when it is wider than the reply; each column as wide as its longest cell wants, within bounds. */
@Composable
private fun Table(table: MdBlock.Table, body: TextStyle, link: Color) {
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
                            Modifier.width(widths[i]).padding(horizontal = 8.dp, vertical = 6.dp), align,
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
