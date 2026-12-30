package dev.aispace.android.ui.hub

import androidx.compose.material.icons.outlined.AssignmentInd
import androidx.compose.material.icons.outlined.NotificationsNone
import dev.aispace.android.core.DelegationNote
import dev.aispace.android.core.DelegationRules
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Permission
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.History
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.sp
import dev.aispace.android.core.ChatSessionInfo
import dev.aispace.android.core.Times
import dev.aispace.android.ui.shell.rememberReduceMotion
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.HelpOutline
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import kotlinx.coroutines.delay
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.AgentGroups
import dev.aispace.android.core.Catalogue
import dev.aispace.android.core.Inventory
import dev.aispace.android.core.MachineInventory
import dev.aispace.android.core.CatalogueEntry
import dev.aispace.android.core.ChatActivity
import dev.aispace.android.core.ChatApproval
import dev.aispace.android.core.ChatApprovalState
import dev.aispace.android.core.ChatImage
import dev.aispace.android.core.ChatQuestion
import dev.aispace.android.core.ChatStep
import dev.aispace.android.core.ChatStepKind
import dev.aispace.android.core.ChatStepState
import dev.aispace.android.core.ChatTools
import dev.aispace.android.core.ToolVariant
import dev.aispace.android.core.ChatRoute
import dev.aispace.android.core.CardApp
import dev.aispace.android.core.CardRules
import dev.aispace.android.core.Urls
import dev.aispace.android.core.Connection
import dev.aispace.android.live.CatalogueLoader
import dev.aispace.android.live.ChatImages
import dev.aispace.android.live.ChatStore
import dev.aispace.android.live.IconImages
import dev.aispace.android.ui.common.EntryIcon
import dev.aispace.android.ui.common.VoiceButton
import dev.aispace.android.ui.common.rememberVoice
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/*
 * The drawing of a turn's work, shared by the agent chat and the Orders desk (src/web/ChatWork.tsx):
 * tool rows, approvals and questions, messages added while it ran, notices and delegations.
 */

@Composable
internal fun HeadButton(icon: ImageVector, label: String, on: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val t = AiTheme.tokens
    IconButton(onClick = onClick, enabled = enabled, modifier = Modifier.size(40.dp)) {
        Box(
            Modifier.size(32.dp).clip(RoundedCornerShape(8.dp))
                .background(if (on) ThemeTokens.link.copy(alpha = 0.14f) else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon, contentDescription = label, modifier = Modifier.size(18.dp),
                tint = when {
                    !enabled -> t.secondaryText.copy(alpha = 0.4f)
                    on -> ThemeTokens.link
                    else -> t.secondaryText
                },
            )
        }
    }
}

/** The send button (`.chat-send`): a 36 dp circle in the accent's gradient toward the link colour. */
@Composable
internal fun SendButton(enabled: Boolean, onClick: () -> Unit) {
    val t = AiTheme.tokens
    Box(
        Modifier.size(40.dp).alpha(if (enabled) 1f else 0.4f).clip(CircleShape)
            .background(Brush.linearGradient(listOf(t.accent, ThemeTokens.link)))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(Icons.Filled.ArrowUpward, contentDescription = stringResource(R.string.chat_send), tint = Color.White, modifier = Modifier.size(20.dp))
    }
}

@Composable
internal fun ActivityLine(text: String) {
    val t = AiTheme.tokens
    val still = rememberReduceMotion()
    val pulse = rememberInfiniteTransition(label = "status")
    val alpha by pulse.animateFloat(0.25f, 1f, infiniteRepeatable(tween(500), RepeatMode.Reverse), label = "dot")
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Normal, color = t.secondaryText)
        Box(Modifier.size(4.dp).alpha(if (still) 1f else alpha).clip(CircleShape).background(t.secondaryText))
    }
}

@Composable
internal fun RichText(text: String, color: Color, link: Color) {
    val t = AiTheme.tokens
    val rendered = remember(text, color, link, t.dark) { inlineMarkdown(text, link = link, code = ThemeTokens.link.copy(alpha = 0.10f)) }
    // The panel's chat text: 13 px at 1.65 on a desktop; a phone reads it a little larger.
    SelectionContainer { Text(rendered, color = color, style = MaterialTheme.typography.bodyMedium.copy(fontSize = 15.sp, lineHeight = 24.sp)) }
}

@Composable
internal fun ImageThumb(image: ChatImage, size: androidx.compose.ui.unit.Dp) {
    val t = AiTheme.tokens
    val bitmap = remember(image.id) { ChatImages.thumbnail(image, 256)?.asImageBitmap() }
    val shape = RoundedCornerShape(10.dp)
    Box(Modifier.size(size).clip(shape).background(Color(0x1F808080)).semantics { contentDescription = image.name }) {
        if (bitmap != null) Image(bitmap, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
    }
}

/**
 * A run of tool calls as quiet single lines: symbol, title, the call's first line. A failure turns
 * red, an unfinished call says so, and once a call ends its dot says how, red for a failure and
 * green for a success; a tap opens the full input and output.
 */
@Composable
internal fun ToolRows(steps: List<ChatStep>) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        for (step in steps) ToolRow(step)
    }
}

/**
 * A run of calls from a past session folded to one line: what kind of work ran and how many calls,
 * with the calls one tap away (src/web/ChatToolRow.tsx `ToolGroup`).
 */
@Composable
internal fun ToolGroup(steps: List<ChatStep>) {
    val t = AiTheme.tokens
    var open by remember(steps.first().id) { mutableStateOf(false) }
    val tint = if (open) t.text else t.secondaryText
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(
            Modifier.fillMaxWidth()
                .height(28.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(if (open) t.text.copy(alpha = 0.05f) else Color.Transparent)
                .clickable { open = !open }
                .padding(start = 2.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                if (open) Icons.Outlined.ExpandMore else Icons.Outlined.ChevronRight,
                contentDescription = null, tint = tint, modifier = Modifier.padding(end = 6.dp).size(16.dp),
            )
            Text(
                stringResource(if (ChatTools.allCommands(steps)) R.string.chat_tools_commands else R.string.chat_tools_called),
                fontSize = 13.sp, fontWeight = FontWeight.Medium, color = tint, maxLines = 1,
            )
            Text("${steps.size}", fontSize = 11.sp, color = tint.copy(alpha = tint.alpha * 0.7f), maxLines = 1, modifier = Modifier.padding(start = 6.dp))
        }
        if (open) Box(Modifier.padding(start = 22.dp, top = 2.dp, bottom = 4.dp)) { ToolRows(steps) }
    }
}

@Composable
internal fun ToolRow(step: ChatStep) {
    val t = AiTheme.tokens
    var open by remember(step.id) { mutableStateOf(false) }
    val variant = ChatTools.variant(step.title)
    val title = toolTitle(variant, step.title)
    val summary = ChatTools.summary(step.text)
    val expandable = step.output.isNotEmpty() || step.text.trim() != summary
    val failed = step.state == ChatStepState.Failed
    val cue = when (step.state) {
        ChatStepState.Failed -> stringResource(R.string.chat_step_failed)
        ChatStepState.Incomplete -> stringResource(R.string.chat_step_incomplete)
        ChatStepState.Running -> stringResource(R.string.chat_step_running)
        ChatStepState.Background -> stringResource(R.string.chat_step_background)
        ChatStepState.Stopped -> stringResource(R.string.chat_step_stopped)
        else -> null
    }
    // `.chat-tool-row`: a 26 px line, glyph, title, dot and the call's first line; an open call's
    // line is lifted and its glyph turns into the chevron (on a touch screen there is no hover).
    val lead = if (open) t.text else t.secondaryText
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth()
                .height(28.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(if (open) t.text.copy(alpha = 0.05f) else Color.Transparent)
                .clickable(enabled = expandable) { open = !open }
                .padding(start = 2.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                if (open) Icons.Outlined.ExpandLess else toolIcon(variant), contentDescription = null, tint = lead,
                modifier = Modifier.padding(end = 6.dp).size(16.dp),
            )
            Text(title, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = lead, maxLines = 1)
            if (summary.isNotEmpty()) {
                val dot = when (step.state) {
                    ChatStepState.Failed -> ThemeTokens.danger
                    ChatStepState.Succeeded -> ThemeTokens.success
                    ChatStepState.Background -> ThemeTokens.link
                    else -> lead.copy(alpha = lead.alpha * 0.6f)
                }
                Box(Modifier.padding(horizontal = 8.dp).size(3.dp).clip(CircleShape).background(dot))
                Text(
                    summary, fontSize = 12.sp, fontFamily = FontFamily.Monospace, color = if (failed) ThemeTokens.danger else lead,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                )
            }
            if (cue != null) {
                Text(
                    cue, fontSize = 11.sp, maxLines = 1, modifier = Modifier.padding(start = 8.dp),
                    color = when {
                        failed -> ThemeTokens.danger
                        step.state == ChatStepState.Incomplete -> lead.copy(alpha = lead.alpha * 0.8f)
                        step.state == ChatStepState.Background -> ThemeTokens.link
                        else -> lead
                    },
                )
            }
        }
        if (open) {
            // `.chat-tool-io`: IN and OUT side by side with their labels, on the code colour in a hairline box.
            val shape = RoundedCornerShape(10.dp)
            Column(
                Modifier.fillMaxWidth().padding(start = 24.dp, top = 4.dp, bottom = 6.dp)
                    .clip(shape).background(t.codeBackground).border(1.dp, t.hairline, shape),
            ) {
                if (step.text.isNotEmpty()) ToolIO(stringResource(R.string.chat_step_in), step.text, t.text)
                if (step.output.isNotEmpty()) {
                    if (step.text.isNotEmpty()) HorizontalDivider(color = t.hairline)
                    ToolIO(
                        stringResource(R.string.chat_step_out), step.output, if (failed) ThemeTokens.danger else t.text,
                        note = if (step.output.length >= 12000) stringResource(R.string.chat_step_truncated) else null,
                    )
                }
            }
        }
    }
}

@Composable
internal fun ToolIO(label: String, text: String, color: Color, note: String? = null) {
    val t = AiTheme.tokens
    Row(
        Modifier.fillMaxWidth().heightIn(max = 180.dp).verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(label, fontSize = 10.5.sp, lineHeight = 21.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.4.sp, color = t.secondaryText)
        Column(Modifier.weight(1f)) {
            SelectionContainer {
                Text(text, fontSize = 12.sp, lineHeight = 19.sp, fontFamily = FontFamily.Monospace, color = color)
            }
            if (note != null) Text(note, fontSize = 11.sp, color = t.secondaryText)
        }
    }
}

@Composable
internal fun toolTitle(variant: ToolVariant, name: String): String = when (variant) {
    ToolVariant.Bash -> stringResource(R.string.chat_tool_bash)
    ToolVariant.Read -> stringResource(R.string.chat_tool_read)
    ToolVariant.Write -> stringResource(R.string.chat_tool_write)
    ToolVariant.Edit -> stringResource(R.string.chat_tool_edit)
    ToolVariant.Search -> stringResource(R.string.chat_tool_search)
    ToolVariant.Web -> stringResource(R.string.chat_tool_web)
    ToolVariant.Code -> stringResource(R.string.chat_tool_code)
    ToolVariant.Task -> stringResource(R.string.chat_tool_task)
    ToolVariant.Plan -> stringResource(R.string.chat_tool_plan)
    ToolVariant.Monitor -> stringResource(R.string.chat_tool_monitor)
    ToolVariant.Other -> ChatTools.title(name)
}

internal fun toolIcon(variant: ToolVariant): ImageVector = when (variant) {
    ToolVariant.Bash -> Icons.Outlined.Terminal
    ToolVariant.Read -> Icons.Outlined.Description
    ToolVariant.Write, ToolVariant.Edit -> Icons.Outlined.EditNote
    ToolVariant.Search -> Icons.Outlined.Search
    ToolVariant.Web -> Icons.Outlined.Language
    ToolVariant.Code -> Icons.Outlined.Code
    ToolVariant.Task -> Icons.Outlined.AutoAwesome
    ToolVariant.Plan -> Icons.Outlined.Checklist
    ToolVariant.Monitor -> Icons.Outlined.MonitorHeart
    ToolVariant.Other -> Icons.Outlined.Settings
}

/**
 * A question the agent asks while its turn runs: pick an option or type an answer. One question
 * with one choice goes back on the tap; otherwise the answers go back with Send. Skip answers
 * nothing and the agent goes on without it.
 */
@Composable
internal fun QuestionCard(step: ChatStep, answer: (suspend (Boolean, Map<String, List<String>>?) -> String?)?) {
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    val questions = step.questions
    var picked by remember(step.id) { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var typed by remember(step.id) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var sending by remember(step.id) { mutableStateOf(false) }
    var error by remember(step.id) { mutableStateOf<String?>(null) }
    val waiting = step.state == ChatStepState.Waiting && answer != null
    fun answerOf(q: ChatQuestion, p: Map<String, List<String>> = picked, ty: Map<String, String> = typed): List<String> {
        val own = (ty[q.id] ?: "").trim()
        if (!q.multiSelect) return if (own.isNotEmpty()) listOf(own) else p[q.id] ?: emptyList()
        return (p[q.id] ?: emptyList()) + (if (own.isNotEmpty()) listOf(own) else emptyList())
    }
    fun all(p: Map<String, List<String>>, ty: Map<String, String>) = questions.associate { it.id to answerOf(it, p, ty) }
    fun reply(answers: Map<String, List<String>>?) {
        val send = answer ?: return
        sending = true
        error = null
        scope.launch {
            error = send(answers != null, answers)
            sending = false
        }
    }
    fun choose(q: ChatQuestion, label: String) {
        val current = picked[q.id] ?: emptyList()
        val next = picked + (q.id to if (q.multiSelect) (if (label in current) current - label else current + label) else listOf(label))
        val nextTyped = if (q.multiSelect) typed else typed + (q.id to "")
        picked = next
        typed = nextTyped
        if (questions.size == 1 && !q.multiSelect) reply(all(next, nextTyped))
    }
    val ready = questions.all { answerOf(it).isNotEmpty() }
    val status = when (step.state) {
        ChatStepState.Allowed -> stringResource(R.string.chat_question_answered)
        ChatStepState.Denied -> stringResource(R.string.chat_question_skipped)
        ChatStepState.Waiting -> stringResource(R.string.chat_waiting_state)
        else -> stringResource(R.string.chat_not_answered)
    }
    WorkCard(tone = ThemeTokens.link, waiting = waiting, fill = 0.08f, edge = 0.35f) {
        WorkHead(Icons.Outlined.HelpOutline, ThemeTokens.link, stringResource(R.string.chat_question), status, if (waiting) ThemeTokens.link else t.secondaryText)
        for (q in questions) {
            Column(Modifier.padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (q.header.isNotEmpty()) Text(q.header, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = t.secondaryText)
                if (q.question.isNotEmpty()) Text(q.question, style = MaterialTheme.typography.bodyMedium, color = t.text)
                if (waiting) {
                    for (option in q.options) {
                        val on = option.label in (picked[q.id] ?: emptyList()) && !(!q.multiSelect && (typed[q.id] ?: "").isNotBlank())
                        val optionShape = RoundedCornerShape(10.dp)
                        Column(
                            Modifier.fillMaxWidth().clip(optionShape)
                                .background(if (on) ThemeTokens.link.copy(alpha = 0.14f) else Color.Transparent)
                                .border(1.dp, if (on) ThemeTokens.link else t.secondaryText.copy(alpha = 0.3f), optionShape)
                                .clickable(enabled = !sending) { choose(q, option.label) }
                                .padding(horizontal = 12.dp, vertical = 7.dp),
                        ) {
                            Text(option.label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = t.text)
                            if (option.description.isNotEmpty()) Text(option.description, style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
                        }
                    }
                    OutlinedTextField(
                        value = typed[q.id] ?: "",
                        onValueChange = { typed = typed + (q.id to it) },
                        enabled = !sending,
                        placeholder = { Text(stringResource(if (q.options.isNotEmpty()) R.string.chat_question_other else R.string.chat_question_type)) },
                        textStyle = MaterialTheme.typography.bodyMedium,
                        singleLine = true,
                        shape = RoundedCornerShape(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    val shown = step.answers[q.id]
                    if (!shown.isNullOrEmpty()) {
                        Text("→ " + shown.joinToString(", "), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = ThemeTokens.link)
                    }
                }
            }
        }
        if (waiting) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (questions.size > 1 || questions.any { it.multiSelect } || questions.any { (typed[it.id] ?: "").isNotBlank() }) {
                    Button(onClick = { reply(all(picked, typed)) }, enabled = !sending && ready) { Text(stringResource(R.string.chat_question_send)) }
                }
                OutlinedButton(onClick = { reply(null) }, enabled = !sending) { Text(stringResource(R.string.chat_question_skip)) }
            }
        }
        error?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = ThemeTokens.danger) }
    }
}

/** An action the agent waits on (docs/runtimes.md#live-chat): nothing is allowed without a tap. */
@Composable
internal fun ApprovalCard(approval: ChatApproval, answer: (suspend (Boolean) -> String?)?) {
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    var sending by remember(approval.id) { mutableStateOf(false) }
    var error by remember(approval.id) { mutableStateOf<String?>(null) }
    val waiting = approval.state == ChatApprovalState.Waiting
    // Only a waiting request takes an answer, and only while its turn runs.
    val permit = if (waiting) answer else null
    val stateColor = when (approval.state) {
        ChatApprovalState.Waiting -> ThemeTokens.warning
        ChatApprovalState.Allowed -> ThemeTokens.success
        ChatApprovalState.Denied -> ThemeTokens.danger
        ChatApprovalState.Cancelled -> t.secondaryText
    }
    WorkCard(tone = ThemeTokens.warning, waiting = waiting, fill = 0.10f, edge = 0.40f) {
        WorkHead(Icons.Outlined.Shield, ThemeTokens.warning, approval.tool, approvalStateText(approval.state), stateColor)
        if (approval.title.isNotEmpty()) {
            // Whole while it waits: nobody allows what they were not shown.
            val box = if (waiting) Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()) else Modifier
            Text(approval.title, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = t.text, maxLines = if (waiting) Int.MAX_VALUE else 4, overflow = TextOverflow.Ellipsis, modifier = box)
        }
        if (approval.detail.isNotEmpty()) {
            Text(approval.detail, style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
        }
        if (permit != null) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        sending = true
                        error = null
                        scope.launch {
                            error = permit(true)
                            sending = false
                        }
                    },
                    enabled = !sending,
                ) { Text(stringResource(R.string.chat_allow)) }
                OutlinedButton(
                    onClick = {
                        sending = true
                        error = null
                        scope.launch {
                            error = permit(false)
                            sending = false
                        }
                    },
                    enabled = !sending,
                ) { Text(stringResource(R.string.chat_deny)) }
            }
        }
        error?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = ThemeTokens.danger) }
    }
}

@Composable
internal fun approvalStateText(state: ChatApprovalState): String = when (state) {
    ChatApprovalState.Waiting -> stringResource(R.string.chat_waiting_state)
    ChatApprovalState.Allowed -> stringResource(R.string.chat_allowed)
    ChatApprovalState.Denied -> stringResource(R.string.chat_denied)
    ChatApprovalState.Cancelled -> stringResource(R.string.chat_not_answered)
}

/**
 * A card of the agent's work that waits on the person (`.chat-work`): glass without a border; while it
 * waits, tinted with [tone] and ringed in it.
 */
@Composable
internal fun WorkCard(tone: Color, waiting: Boolean, fill: Float, edge: Float, content: @Composable ColumnScope.() -> Unit) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(t.radiusSmall)
    Column(
        Modifier.fillMaxWidth().clip(shape)
            .background(if (waiting) tone.copy(alpha = fill).compositeOver(t.sheetGlass) else t.sheetGlass)
            .then(if (waiting) Modifier.border(1.dp, tone.copy(alpha = edge), shape) else Modifier)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        content = content,
    )
}

/** The head of a work card (`.chat-work-head`): its icon on a tinted square, its name, its state. */
@Composable
internal fun WorkHead(icon: ImageVector, tone: Color, title: String, state: String, stateColor: Color) {
    val t = AiTheme.tokens
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.clip(RoundedCornerShape(6.dp)).background(tone.copy(alpha = 0.14f)).padding(4.dp)) {
            Icon(icon, contentDescription = null, tint = tone, modifier = Modifier.size(14.dp))
        }
        Text(title, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        Spacer(Modifier.weight(1f))
        Text(state, fontSize = 11.sp, color = stateColor, maxLines = 1)
    }
}

/**
 * A message the person added while the turn ran (`.chat-steer`): a line in the link colour on its
 * leading edge, dashed and faded while the agent has not read it yet.
 */
@Composable
internal fun SteerLine(text: String, pending: Boolean = false, who: String? = null, fate: Pair<String, Color>? = null) {
    val t = AiTheme.tokens
    val you = who ?: stringResource(R.string.chat_you)
    val later = stringResource(R.string.chat_steer_pending)
    val line = buildAnnotatedString {
        withStyle(SpanStyle(color = ThemeTokens.link, fontWeight = FontWeight.SemiBold)) { append("↳ $you ") }
        append(text)
        if (pending) withStyle(SpanStyle(color = t.secondaryText)) { append(" · $later") }
        fate?.let { (words, color) -> withStyle(SpanStyle(color = color, fontSize = 11.sp)) { append("  $words") } }
    }
    Text(
        line, fontSize = 13.sp, lineHeight = 19.sp, color = t.text,
        modifier = Modifier.fillMaxWidth().alpha(if (pending) 0.6f else 1f)
            .drawBehind {
                val w = 2.dp.toPx()
                val x = if (layoutDirection == LayoutDirection.Rtl) size.width - w / 2 else w / 2
                drawLine(
                    ThemeTokens.link, Offset(x, 0f), Offset(x, size.height), strokeWidth = w,
                    pathEffect = if (pending) PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx())) else null,
                )
            }
            .padding(start = 12.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
    )
}

@Composable
internal fun activityText(activity: ChatActivity): String = when (activity) {
    is ChatActivity.Starting -> stringResource(R.string.chat_starting)
    is ChatActivity.Reconnecting -> stringResource(R.string.chat_reconnecting)
    is ChatActivity.Background -> stringResource(R.string.chat_background_reply)
    is ChatActivity.Thinking ->
        if (activity.model.isEmpty()) stringResource(R.string.chat_thinking) else stringResource(R.string.chat_thinking_model, activity.model)
    is ChatActivity.Running -> stringResource(R.string.chat_running, activity.tool)
}


/**
 * A turn's steps drawn as the chat draws a reply (src/web/ChatWork.tsx `RunSteps`): runs of tool
 * calls stacked, text as Markdown (through [text] when the caller hides part of it), approvals and
 * questions answered through [answer] while it runs, notices, added messages (the person's unless
 * [steerBy] names who added one), delegations, and a delegation's result.
 */
@Composable
internal fun StepList(
    steps: List<ChatStep>,
    historic: Boolean = false,
    answer: (suspend (String, Boolean, Map<String, List<String>>?) -> String?)? = null,
    text: (String) -> String = { it },
    steerBy: ((String) -> String)? = null,
    fetchDelegation: (suspend (Long) -> DelegationView?)? = null,
    openDelegation: ((DelegationView) -> Unit)? = null,
) {
    val t = AiTheme.tokens
    for (group in ChatTools.groups(steps)) {
        val step = group.first()
        when (step.kind) {
            // A past session opens on its answers: a run of calls folds to one line.
            ChatStepKind.Tool -> if (historic && group.size > 1) ToolGroup(group) else ToolRows(group)
            ChatStepKind.Text -> {
                val words = text(step.text)
                if (words.isNotBlank()) {
                    if (DelegationRules.parseResultHeader(words) != null) DelegationResultCard(words)
                    else MarkdownText(words, t.text)
                }
            }
            ChatStepKind.Approval -> {
                val approval = step.approval ?: continue
                if (step.questions.isNotEmpty()) {
                    val reply: (suspend (Boolean, Map<String, List<String>>?) -> String?)? =
                        answer?.let { send -> { allow, answers -> send(approval.id, allow, answers) } }
                    QuestionCard(step, reply)
                } else {
                    val reply: (suspend (Boolean) -> String?)? = answer?.let { send -> { allow -> send(approval.id, allow, null) } }
                    ApprovalCard(approval, answer = reply)
                }
            }
            ChatStepKind.Steer -> if (DelegationRules.parseResultHeader(step.text) != null) DelegationResultCard(step.text) else SteerLine(step.text, who = steerBy?.invoke(step.text))
            ChatStepKind.Notice -> NoticeLine(step)
            ChatStepKind.Delegation -> DelegationCard(step.delegation, step.delegationId, fetchDelegation, openDelegation)
        }
    }
}

/** A background job's report (`.chat-notice`): a quiet line, its detail one tap away. */
@Composable
internal fun NoticeLine(step: ChatStep) {
    val t = AiTheme.tokens
    var open by remember(step.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(t.radiusSmall)).background(t.sheetGlass)
        .then(if (step.output.isNotEmpty()) Modifier.clickable { open = !open } else Modifier).padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Outlined.NotificationsNone, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(14.dp))
            Text(step.text, fontSize = 13.sp, color = t.secondaryText, modifier = Modifier.weight(1f))
        }
        if (open) Text(step.output, fontSize = 12.sp, fontFamily = FontFamily.Monospace, color = t.text)
    }
}

/** A long text one tap away (`.chat-dlg-fold`): its label and first line, then all of it. */
@Composable
internal fun Fold(label: String, text: String, markdown: Boolean = false, initiallyOpen: Boolean = false) {
    val t = AiTheme.tokens
    var open by remember(label, text) { mutableStateOf(initiallyOpen) }
    val first = text.split("\n").firstOrNull { it.isNotBlank() }?.trim() ?: ""
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth().clickable { open = !open }.padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(if (open) Icons.Outlined.ExpandMore else Icons.Outlined.ChevronRight, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(14.dp))
            Text(label, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = t.text)
            if (!open && first.isNotEmpty()) Text(first, fontSize = 12.sp, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        }
        if (open) {
            if (markdown) MarkdownText(text, t.text)
            else Text(text, fontSize = 12.sp, lineHeight = 17.sp, color = t.text)
        }
    }
}

@Composable
internal fun delegationStateText(state: String): String = stringResource(
    when (state) {
        "running" -> R.string.dlg_state_running
        "waiting" -> R.string.dlg_state_waiting
        "done" -> R.string.dlg_state_done
        "stopped" -> R.string.dlg_state_stopped
        "timeout" -> R.string.dlg_state_timeout
        "interrupted" -> R.string.dlg_state_interrupted
        else -> R.string.dlg_state_error
    },
)

@Composable
internal fun delegationStateColor(state: String): Color = when (state) {
    "running" -> ThemeTokens.link
    "waiting" -> ThemeTokens.warning
    "done" -> ThemeTokens.success
    "stopped" -> AiTheme.tokens.secondaryText
    else -> ThemeTokens.danger
}

/** How an added message fared: read, taken but not read yet, or not taken and why. */
@Composable
internal fun sayFate(note: DelegationNote): Pair<String, Color> {
    val t = AiTheme.tokens
    return when {
        note.taken == false -> stringResource(
            when (note.reason) {
                "ended" -> R.string.dlg_notTaken_ended
                "unsupported" -> R.string.dlg_notTaken_unsupported
                "unreachable" -> R.string.dlg_notTaken_unreachable
                else -> R.string.dlg_notTaken
            },
        ) to ThemeTokens.danger
        note.readAt != null -> stringResource(R.string.dlg_read, Times.parse(note.readAt)?.let { Times.ago(it) } ?: note.readAt) to ThemeTokens.success
        else -> stringResource(R.string.dlg_taken) to t.secondaryText
    }
}

/** "Full" beside a name that runs with Full permission: no approval before any command. */
@Composable
internal fun FullMark() {
    Text(
        stringResource(R.string.full_mark), fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = ThemeTokens.danger,
        modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(ThemeTokens.danger.copy(alpha = 0.12f)).padding(horizontal = 5.dp, vertical = 1.dp),
    )
}

/**
 * One delegation as a step of the delegator's conversation (src/web/ChatWork.tsx `DelegationStep`):
 * who it went to, its state, the brief, each added message and how it fared, the stop, the result,
 * and the delegate's conversation one tap away. Without [delegation] it is read by [id] (a restored transcript).
 */
@Composable
internal fun DelegationCard(
    delegation: DelegationView?,
    id: Long?,
    fetch: (suspend (Long) -> DelegationView?)?,
    open: ((DelegationView) -> Unit)?,
) {
    val t = AiTheme.tokens
    var fetched by remember(id) { mutableStateOf<DelegationView?>(null) }
    var err by remember(id) { mutableStateOf<String?>(null) }
    if (delegation == null && id != null && fetch != null) {
        LaunchedEffect(id) {
            try {
                fetched = fetch(id)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                err = dev.aispace.android.live.HubStore.message(e)
            }
        }
    }
    // The stream's event names the delegate before its conversation exists, and no later event says
    // when it does: while running without one, the delegation is read again until it has one, for Open.
    val live = delegation ?: fetched
    if (live != null && !live.ended && live.to.session == null && id != null && fetch != null) {
        LaunchedEffect(id) {
            while (true) {
                delay(3000)
                val next = runCatching { fetch(id) }.getOrNull() ?: continue
                fetched = next
                if (next.ended || next.to.session != null) break
            }
        }
    }
    val d = when {
        delegation == null -> fetched
        fetched != null && delegation.to.session == null && fetched!!.to.session != null -> delegation.copy(to = fetched!!.to)
        else -> delegation
    }
    val tone = Color(0xFF8B5CF6)
    WorkCard(tone, waiting = d?.state == "waiting", fill = 0.06f, edge = 0.3f) {
        if (d == null) {
            WorkHead(Icons.Outlined.AssignmentInd, tone, stringResource(R.string.dlg_label, (id ?: "?").toString()), "", t.secondaryText)
            Text(err?.let { stringResource(R.string.dlg_unavailable, it) } ?: stringResource(R.string.dlg_loading), fontSize = 12.sp, color = t.secondaryText)
            return@WorkCard
        }
        val who = d.to.title.ifEmpty { d.to.role.ifEmpty { d.to.agent } }
        WorkHead(Icons.Outlined.AssignmentInd, tone, stringResource(R.string.dlg_to, who), delegationStateText(d.state), delegationStateColor(d.state))
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            val bits = listOfNotNull(
                d.to.machine.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.dlg_onMachine, it) },
                "#${d.id}" + (d.continued?.let { " · " + stringResource(R.string.dlg_continued, it.toString()) } ?: ""),
            )
            Text(bits.joinToString(" · "), fontSize = 11.sp, color = t.secondaryText)
            if (d.permission == Permission.Full) FullMark()
        }
        val brief = d.notes.firstOrNull { it.kind == "brief" }
        val stop = d.notes.firstOrNull { it.kind == "stop" }
        val result = d.notes.lastOrNull { it.kind == "result" }
        brief?.let { Fold(stringResource(R.string.dlg_brief), it.text) }
        for (n in d.notes.filter { it.kind == "say" }) {
            val (fate, color) = sayFate(n)
            SteerLine(n.text, who = stringResource(R.string.dlg_added), fate = fate to color)
        }
        if (!d.ended && d.unreachableSince != null) {
            Text(stringResource(R.string.dlg_unreachable, d.to.machine, Times.parse(d.unreachableSince)?.let { Times.ago(it) } ?: d.unreachableSince), fontSize = 12.sp, color = ThemeTokens.warning)
        }
        for (a in d.asking) Text(a, fontSize = 13.sp, color = t.text)
        stop?.let {
            val words = stringResource(if (it.reason == "person") R.string.dlg_stoppedByYou else if (it.reason == "delegator") R.string.dlg_stoppedByDelegator else R.string.dlg_stopNote)
            Text(words + if (it.text.isNotEmpty()) " · ${it.text}" else "", fontSize = 12.sp, color = t.secondaryText)
        }
        result?.let { Fold(stringResource(R.string.dlg_result), it.text, markdown = true) }
        if (d.delivered == "held") Text(stringResource(R.string.dlg_held), fontSize = 12.sp, color = t.secondaryText)
        if (open != null && d.to.session != null) {
            Text(
                stringResource(R.string.dlg_open) + " ›", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.link,
                modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { open(d) }.padding(vertical = 4.dp),
            )
        }
    }
}

/** A delegation's result as the delegator's conversation received it: folded to its header, the reply one tap away. */
@Composable
internal fun DelegationResultCard(text: String) {
    val t = AiTheme.tokens
    val head = DelegationRules.parseResultHeader(text)
    val body = DelegationRules.resultBody(text)
    val tone = Color(0xFF8B5CF6)
    var open by remember(text) { mutableStateOf(false) }
    WorkCard(tone, waiting = false, fill = 0f, edge = 0f) {
        Box(Modifier.fillMaxWidth().clickable { open = !open }) {
            WorkHead(
                Icons.Outlined.AssignmentInd, tone,
                stringResource(R.string.dlg_resultOf, (head?.first ?: "?").toString(), head?.second ?: ""),
                head?.third?.let { delegationStateText(it) } ?: "", head?.third?.let { delegationStateColor(it) } ?: t.secondaryText,
            )
        }
        if (open) MarkdownText(body, t.text)
    }
}
