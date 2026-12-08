package dev.aispace.android.ui.orders

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import dev.aispace.android.R
import dev.aispace.android.core.Glyphish
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.Permission
import dev.aispace.android.core.TopicState
import dev.aispace.android.ui.hub.RichText
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens

/**
 * Whether the page may do work now: the app is in front (STARTED). The list's poll and every
 * followed run are keyed on it, so nothing runs while the app is in the background or the page is
 * covered by another activity (the photo picker, the system's share sheet).
 */
@Composable
internal fun rememberInFront(): Boolean {
    val state by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    return state.isAtLeast(Lifecycle.State.STARTED)
}

/** The page's one status glyph set (`StatusGlyph`): a spinner, the amber question badge, a check, a red dot, a grey dot. */
@Composable
internal fun StatusGlyph(kind: Glyphish, size: Dp = 14.dp) {
    val t = AiTheme.tokens
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        when (kind) {
            Glyphish.Working -> CircularProgressIndicator(Modifier.size(size - 2.dp), strokeWidth = 1.6.dp, color = ThemeTokens.link)
            Glyphish.Needs -> Box(Modifier.size(size).clip(CircleShape).background(ThemeTokens.warning), contentAlignment = Alignment.Center) {
                Text("?", fontSize = (size.value * 0.72f).sp, lineHeight = (size.value * 0.72f).sp, fontWeight = FontWeight.Bold, color = Color.White, style = androidx.compose.ui.text.TextStyle(platformStyle = androidx.compose.ui.text.PlatformTextStyle(includeFontPadding = false), lineHeightStyle = androidx.compose.ui.text.style.LineHeightStyle(androidx.compose.ui.text.style.LineHeightStyle.Alignment.Center, androidx.compose.ui.text.style.LineHeightStyle.Trim.Both)))
            }
            Glyphish.Done -> Icon(Icons.Filled.Check, contentDescription = null, tint = ThemeTokens.success, modifier = Modifier.size(size))
            Glyphish.Failed -> Box(Modifier.size(size * 0.6f).clip(CircleShape).background(ThemeTokens.danger))
            Glyphish.Idle -> Box(Modifier.size(size * 0.6f).clip(CircleShape).background(t.secondaryText.copy(alpha = 0.5f)))
        }
    }
}

@Composable
internal fun topicStateText(state: TopicState): String = stringResource(
    when (state) {
        TopicState.Working -> R.string.orders_working
        TopicState.NeedsYou -> R.string.orders_needsYou
        TopicState.Done -> R.string.orders_done
        TopicState.Failed -> R.string.orders_failed
    },
)

@Composable
internal fun topicStateColor(state: TopicState): Color = when (state) {
    TopicState.Working -> ThemeTokens.link
    TopicState.NeedsYou -> ThemeTokens.warning
    TopicState.Done -> ThemeTokens.success
    TopicState.Failed -> ThemeTokens.danger
}

/** A member's monogram on a tinted circle (`Avatar`); the hue follows the name, so a member keeps its colour. */
@Composable
internal fun Avatar(name: String, size: Dp = 24.dp) {
    val hues = listOf(0xFF5B8DEF, 0xFF8B5CF6, 0xFF14B8A6, 0xFFF59E0B, 0xFFEC4899, 0xFF22C55E, 0xFF0EA5E9, 0xFFEF4444)
    val color = Color(hues[Math.floorMod(name.hashCode(), hues.size)])
    Box(Modifier.size(size).clip(CircleShape).background(color.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
        Text(OrdersRules.monogram(name), fontSize = (size.value * 0.46f).sp, lineHeight = (size.value * 0.46f).sp, fontWeight = FontWeight.SemiBold, color = color, style = androidx.compose.ui.text.TextStyle(platformStyle = androidx.compose.ui.text.PlatformTextStyle(includeFontPadding = false), lineHeightStyle = androidx.compose.ui.text.style.LineHeightStyle(androidx.compose.ui.text.style.LineHeightStyle.Alignment.Center, androidx.compose.ui.text.style.LineHeightStyle.Trim.Both)))
    }
}

/** One choice of a pill's menu: its label, a hint after it, greyed when it cannot be picked. */
internal data class MenuItem(val key: String, val label: String, val hint: String? = null, val selected: Boolean = false, val enabled: Boolean = true, val group: String? = null)

/**
 * A quiet pill of the composer (`PillMenu`): its icon and value; a tap opens its choices, grouped
 * when they carry a group, with notes under them. Without items it only shows ([fixed]).
 */
@Composable
internal fun PillMenu(
    value: String,
    items: List<MenuItem>,
    onPick: (String) -> Unit,
    leading: (@Composable () -> Unit)? = null,
    foot: List<String> = emptyList(),
    enabled: Boolean = true,
    accent: Color? = null,
    fixed: Boolean = false,
    /** A new value opens the menu (a `/model` command). */
    openRequest: Long = 0,
) {
    val t = AiTheme.tokens
    var open by remember { mutableStateOf(false) }
    androidx.compose.runtime.LaunchedEffect(openRequest) { if (openRequest > 0 && !fixed && enabled) open = true }
    val shape = RoundedCornerShape(50)
    Box {
        Row(
            Modifier.clip(shape).border(1.dp, (accent ?: t.hairline).copy(alpha = if (accent != null) 0.5f else 1f), shape)
                .background(accent?.copy(alpha = 0.10f) ?: Color.Transparent)
                .then(if (fixed || !enabled) Modifier else Modifier.clickable { open = true })
                .alpha(if (enabled) 1f else 0.5f)
                .padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            leading?.invoke()
            Text(value, fontSize = 12.sp, color = accent ?: t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
            if (!fixed) Icon(Icons.Filled.ExpandMore, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(14.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            var group: String? = null
            for (item in items) {
                if (item.group != null && item.group != group) {
                    group = item.group
                    Text(item.group, fontSize = 11.sp, color = t.secondaryText, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                }
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(item.label, fontSize = 14.sp)
                            item.hint?.takeIf { it.isNotEmpty() }?.let { Text(it, fontSize = 11.sp, color = t.secondaryText) }
                        }
                    },
                    enabled = item.enabled,
                    trailingIcon = if (item.selected) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                    onClick = {
                        open = false
                        onPick(item.key)
                    },
                )
            }
            if (foot.isNotEmpty()) {
                HorizontalDivider(color = t.hairline)
                for (f in foot) Text(f, fontSize = 11.sp, color = t.secondaryText, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp).widthIn(max = 280.dp))
            }
        }
    }
}

/**
 * The person's words in the conversation (`PersonBubble`): a light bubble on the trailing side, a
 * note under it (how it came, that it was added while the lead worked), and who it is from when
 * that is not the person (a delegation's brief).
 */
@Composable
internal fun PersonBubble(text: String, note: String? = null, from: String? = null, fate: Pair<String, Color>? = null) {
    val t = AiTheme.tokens
    val r = t.radiusSmall
    val shape = RoundedCornerShape(topStart = r, topEnd = r, bottomEnd = 4.dp, bottomStart = r)
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        from?.let { Text(it, fontSize = 11.sp, color = t.secondaryText, modifier = Modifier.padding(bottom = 3.dp)) }
        Box(
            Modifier.widthIn(max = 320.dp).clip(shape).background(ThemeTokens.link.copy(alpha = 0.14f))
                .border(1.dp, ThemeTokens.link.copy(alpha = 0.20f), shape).padding(horizontal = 12.dp, vertical = 8.dp),
        ) { RichText(text, t.text, ThemeTokens.link) }
        val bits = listOfNotNull(note)
        if (bits.isNotEmpty() || fate != null) {
            Row(Modifier.padding(top = 3.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (bits.isNotEmpty()) Text(bits.joinToString(" · "), fontSize = 11.sp, color = t.secondaryText)
                fate?.let { (words, color) -> Text(words, fontSize = 11.sp, color = color) }
            }
        }
    }
}

/** The words of a permission. */
@Composable
internal fun permissionText(p: Permission): String = stringResource(
    when (p) {
        Permission.Ask -> R.string.orders_perm_ask
        Permission.Edit -> R.string.orders_perm_edit
        Permission.Full -> R.string.orders_perm_full
    },
)

@Composable
internal fun effortText(e: String): String = when (e) {
    "low" -> stringResource(R.string.orders_effort_low)
    "medium" -> stringResource(R.string.orders_effort_medium)
    "high" -> stringResource(R.string.orders_effort_high)
    "xhigh" -> stringResource(R.string.orders_effort_xhigh)
    "max" -> stringResource(R.string.orders_effort_max)
    else -> e
}

/** A quiet line of the conversation: a note, a stop mark. */
@Composable
internal fun Quiet(text: String, color: Color = AiTheme.tokens.secondaryText) {
    Text(text, fontSize = 12.sp, color = color, modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp))
}
