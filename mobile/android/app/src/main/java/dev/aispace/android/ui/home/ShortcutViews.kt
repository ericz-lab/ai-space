@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)

package dev.aispace.android.ui.home

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.JSONValue
import dev.aispace.android.core.ShortcutAction
import dev.aispace.android.core.ShortcutDates
import dev.aispace.android.core.ShortcutResult
import dev.aispace.android.core.ShortcutRules
import dev.aispace.android.core.ShortcutRun
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.Times
import dev.aispace.android.live.ShortcutExecution
import dev.aispace.android.live.zone
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import java.text.SimpleDateFormat
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/*
 * One action's form, its run and its result (src/web/ActionRunner.tsx), shared by universal search
 * and the Shortcuts page so both validate, preview and show results the same way. A read runs on its
 * button, a write on Create, a task on Run, with no second prompt; the submission carries a request
 * id, so a second tap answers the first run instead of running twice.
 */

/**
 * An action's form and its run in a sheet: the title, then [ShortcutForm]. [autoRun] runs a read
 * whose required inputs are filled at once, as the command box does for what it resolved; a model's
 * suggestion never runs by itself.
 */
@Composable
internal fun ShortcutActionSheet(
    api: SpaceApi,
    action: ShortcutAction,
    args: Map<String, JSONValue>,
    scope: CoroutineScope,
    autoRun: Boolean,
    open: (String) -> Unit,
    onOpenTasks: (() -> Unit)?,
    onRun: (ShortcutRun) -> Unit = {},
    done: () -> Unit,
) {
    val t = AiTheme.tokens
    // The run belongs to [scope]: closing the sheet does not abandon an accepted write.
    val execution = remember(action, args) { ShortcutExecution(api, action, args, scope, onRun = onRun) }
    LaunchedEffect(execution) { if (autoRun && action.effect == "read" && execution.canSubmit) execution.submit() }
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(action.displayTitle(), style = HomeType.headline, color = t.text, modifier = Modifier.weight(1f))
            TextButton(onClick = done) { Text(stringResource(R.string.omnibox_done)) }
        }
        action.displayDescription()?.let { Text(it, style = HomeType.subheadline, color = t.secondaryText) }
        ShortcutForm(execution, action, open, onOpenTasks)
    }
}

/** The inputs, where a write goes and the zone dates read in, the button, and the run's card. */
@Composable
internal fun ShortcutForm(execution: ShortcutExecution, action: ShortcutAction, open: (String) -> Unit, onOpenTasks: (() -> Unit)?) {
    val t = AiTheme.tokens
    if (!action.available) Text(stringResource(R.string.sc_unavailable, action.reason ?: ""), style = HomeType.subheadline, color = ThemeTokens.danger)
    for (input in action.inputs) InputField(execution, action, input, enabled = execution.editable)
    val zoned = action.inputs.any { it.type in setOf("date", "time", "period") }
    val destination = if (action.effect == "write") stringResource(R.string.sc_destination, action.peer?.let { "${action.app} · $it" } ?: action.app) else null
    val tz = if (zoned) stringResource(R.string.sc_timezone, execution.timezone) else null
    val meta = listOfNotNull(destination, tz).joinToString(" · ")
    if (meta.isNotEmpty()) Text(meta, style = HomeType.caption, color = t.secondaryText)
    val run = execution.run
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (execution.offersSubmit) {
            val running = execution.busy || run?.status == "running"
            val label = when {
                running -> R.string.omnibox_running
                execution.hasSubmitted && run == null -> R.string.omnibox_retry
                action.effect == "write" -> R.string.omnibox_create
                action.effect == "run" -> R.string.omnibox_run
                else -> R.string.sc_show
            }
            Button(onClick = { execution.submit() }, enabled = execution.canSubmit) { Text(stringResource(label)) }
        }
        if (run != null && run.status != "running") {
            OutlinedButton(onClick = { execution.reset() }, enabled = !execution.busy) { Text(stringResource(R.string.sc_again)) }
        }
        if (execution.busy || run?.status == "running") CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = t.secondaryText)
    }
    execution.error?.let { Text(it, style = HomeType.subheadline, color = ThemeTokens.danger) }
    if (run != null) ShortcutRunCard(run, action, execution, open, onOpenTasks)
}

@Composable
private fun InputField(execution: ShortcutExecution, action: ShortcutAction, input: ShortcutAction.Input, enabled: Boolean) {
    val context = LocalContext.current
    val label = action.label(input) + if (input.required == true) " *" else ""
    val value = execution.values[input.name] ?: ""
    fun set(v: String) {
        execution.values = execution.values + (input.name to v)
    }
    when (input.type) {
        "choice", "task", "period" -> {
            var expanded by remember { mutableStateOf(false) }
            val options: List<Pair<String, String>> = if (input.type == "period") {
                val labels = mapOf(
                    "today" to stringResource(R.string.sc_period_today),
                    "tomorrow" to stringResource(R.string.sc_period_tomorrow),
                    "this-week" to stringResource(R.string.sc_period_this_week),
                    "next-week" to stringResource(R.string.sc_period_next_week),
                    "this-month" to stringResource(R.string.sc_period_this_month),
                    "last-7-days" to stringResource(R.string.sc_period_last_7_days),
                )
                // A range the sentence named stays offered, as it was read.
                val listed = ShortcutDates.periods.map { it to (labels[it] ?: it) }
                if (value.isNotEmpty() && value !in ShortcutDates.periods) listOf(value to value) + listed else listed
            } else {
                (input.options ?: emptyList()).map { it.value to action.optionLabel(it) }
            }
            val shown = options.firstOrNull { it.first == value }?.second ?: ""
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                ExposedDropdownMenuBox(expanded = expanded, onExpandedChange = { if (enabled) expanded = it }) {
                    OutlinedTextField(
                        value = shown,
                        onValueChange = {},
                        readOnly = true,
                        enabled = enabled,
                        label = { Text(label) },
                        placeholder = { Text(stringResource(R.string.omnibox_choose)) },
                        trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded) },
                        modifier = Modifier.fillMaxWidth().menuAnchor(),
                    )
                    ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                        if (input.required != true) DropdownMenuItem(text = { Text("—") }, onClick = { set(""); expanded = false })
                        for ((v, text) in options) {
                            DropdownMenuItem(text = { Text(text) }, onClick = { set(v); expanded = false })
                        }
                    }
                }
                Resolved(input.type, value, execution.timezone)
            }
        }
        "date", "time" -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            OutlinedTextField(
                value = value, onValueChange = { set(it.trim()) }, enabled = enabled, singleLine = true, label = { Text(label) },
                placeholder = if (input.type == "date") ({ Text(stringResource(R.string.sc_date_hint)) }) else null,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    enabled = enabled,
                    onClick = {
                        val zone = TimeZone.getTimeZone(execution.timezone)
                        val calendar = Calendar.getInstance(zone).apply { time = calendarValue(input.type, value, zone) }
                        if (input.type == "date") {
                            DatePickerDialog(context, { _, y, m, d ->
                                set(String.format(Locale.ROOT, "%04d-%02d-%02d", y, m + 1, d))
                            }, calendar.get(Calendar.YEAR), calendar.get(Calendar.MONTH), calendar.get(Calendar.DAY_OF_MONTH)).show()
                        } else {
                            TimePickerDialog(context, { _, h, min ->
                                set(String.format(Locale.ROOT, "%02d:%02d", h, min))
                            }, calendar.get(Calendar.HOUR_OF_DAY), calendar.get(Calendar.MINUTE), android.text.format.DateFormat.is24HourFormat(context)).show()
                        }
                    },
                ) { Text(stringResource(if (input.type == "date") R.string.omnibox_choose_date else R.string.omnibox_choose_time)) }
                Resolved(input.type, value, execution.timezone)
            }
        }
        else -> OutlinedTextField(
            value = value,
            onValueChange = ::set,
            enabled = enabled,
            singleLine = input.type != "text",
            label = { Text(label) },
            keyboardOptions = KeyboardOptions(
                keyboardType = if (input.type == "number") KeyboardType.Decimal else KeyboardType.Text,
                autoCorrectEnabled = input.type == "text",
            ),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

/** How a relative date or period reads in the run's zone, under its field. */
@Composable
private fun Resolved(type: String, value: String, zone: String) {
    val shown = remember(type, value, zone) { ShortcutDates.resolved(type, value, zone) }
    if (shown.isNotEmpty() && shown != value) {
        Text(shown, style = HomeType.caption.copy(fontWeight = FontWeight.Medium), color = AiTheme.tokens.accent)
    }
}

/** A date or time field's value as a moment for its picker, in the run's zone; now when it is not one. */
private fun calendarValue(type: String, value: String, zone: TimeZone): Date {
    if (type == "date" && value in setOf("today", "tomorrow", "yesterday")) {
        val calendar = Calendar.getInstance(zone)
        calendar.add(Calendar.DAY_OF_MONTH, if (value == "tomorrow") 1 else if (value == "yesterday") -1 else 0)
        return calendar.time
    }
    val format = SimpleDateFormat(if (type == "date") "yyyy-MM-dd" else "HH:mm", Locale.ROOT).apply {
        timeZone = zone
        isLenient = false
    }
    return try {
        format.parse(value) ?: Date()
    } catch (e: Exception) {
        Date()
    }
}

/** A run's state as a small coloured label: running, done, failed, unknown. */
@Composable
internal fun RunStatusBadge(status: String) {
    val (text, color) = when (status) {
        "running" -> stringResource(R.string.sc_status_running) to ThemeTokens.warning
        "ok" -> stringResource(R.string.sc_status_ok) to ThemeTokens.success
        "unknown" -> stringResource(R.string.sc_status_unknown) to ThemeTokens.warning
        else -> stringResource(R.string.sc_status_error) to ThemeTokens.danger
    }
    Text(
        text, style = HomeType.caption, fontWeight = FontWeight.SemiBold, color = color, maxLines = 1,
        modifier = Modifier.clip(RoundedCornerShape(50)).background(color.copy(alpha = 0.14f)).padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

/**
 * A run's card (ActionRunner.tsx `RunCard`): its result, why it failed, or that a write's answer
 * was lost; Retry where the run can be sent again safely, through [execution].
 */
@Composable
internal fun ShortcutRunCard(run: ShortcutRun, action: ShortcutAction?, execution: ShortcutExecution?, open: (String) -> Unit, onOpenTasks: (() -> Unit)?) {
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (run.status == "running" && run.result == null) Text(stringResource(R.string.sc_status_running), style = HomeType.subheadline, color = t.secondaryText)
        run.result?.let { ShortcutResultView(it, run.timezone, open, onOpenTasks) }
        if (run.status == "error" && !(run.result?.kind == "task" && run.result.error != null)) {
            run.error?.let { Text(it, style = HomeType.subheadline, color = ThemeTokens.danger) }
        }
        if (run.status == "unknown") {
            val app = action?.app?.takeIf { it.isNotEmpty() } ?: run.action.substringBefore('/')
            val safe = if (action?.idempotent == true) " " + stringResource(R.string.sc_unknown_safe) else ""
            Text(stringResource(R.string.sc_unknown, app) + safe, style = HomeType.subheadline, color = ThemeTokens.danger)
            run.error?.let { Text(it, style = HomeType.caption, color = t.secondaryText) }
        }
        if (execution != null && ShortcutRules.retryable(run, action)) {
            OutlinedButton(onClick = { execution.retry() }, enabled = execution.canRetry) { Text(stringResource(R.string.sc_retry)) }
        }
    }
}

/** A moment as a date and time in [zone] (a run's own zone, else the phone's). */
private fun whenText(iso: String, zone: String?): String? {
    val instant = Times.parse(iso) ?: return null
    val z = try { ZoneId.of(zone ?: zone()) } catch (e: Exception) { ZoneId.systemDefault() }
    return DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withZone(z).format(instant)
}

/**
 * A run's or a preview's result, by its kind (ActionRunner.tsx `Result`): one value with Copy, the
 * items a write created, a list with times and links, or a task's run.
 */
@Composable
internal fun ShortcutResultView(result: ShortcutResult, timezone: String?, open: (String) -> Unit, onOpenTasks: (() -> Unit)? = null) {
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when (result.kind) {
            "value" -> ValueResult(result, timezone)
            "receipt" -> {
                Text(stringResource(R.string.sc_created), style = HomeType.subheadline, fontWeight = FontWeight.SemiBold, color = t.text)
                for (item in result.items ?: emptyList()) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        ItemTitle(item, open)
                        Text(listOfNotNull(item.id?.let { "#$it" }, item.detail).joinToString(" · "), style = HomeType.caption, color = t.secondaryText)
                    }
                }
            }
            "task" -> {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    result.task?.let { Text(it, style = HomeType.headline, color = t.text) }
                    result.status?.let { RunStatusBadge(it) }
                }
                val line = listOfNotNull(result.startedAt?.let { whenText(it, timezone) }, result.runId?.let { stringResource(R.string.sc_task_run, it.toString()) }).joinToString(" · ")
                if (line.isNotEmpty()) Text(line, style = HomeType.caption, color = t.secondaryText)
                if (onOpenTasks != null) {
                    Text(
                        stringResource(R.string.sc_open_tasks), style = HomeType.subheadline.copy(textDecoration = TextDecoration.Underline),
                        color = ThemeTokens.link, modifier = Modifier.clickable(onClick = onOpenTasks),
                    )
                }
                result.error?.let { Text(it, style = HomeType.subheadline, color = ThemeTokens.danger) }
                result.output?.let {
                    SelectionContainer {
                        Text(
                            it, style = HomeType.caption.copy(fontFamily = FontFamily.Monospace), color = t.text,
                            modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(t.text.copy(alpha = 0.05f)).padding(8.dp),
                        )
                    }
                }
            }
            else -> {
                val items = result.items ?: emptyList()
                if (items.isEmpty()) Text(stringResource(R.string.sc_no_items), style = HomeType.subheadline, color = t.secondaryText)
                for (item in items) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        // A wall clock from another zone says which; an all-day date has none.
                        val at = item.at?.let { whenText(it, timezone) }
                            ?: listOfNotNull(item.date, item.time, item.timezone?.takeIf { item.time != null && it != (timezone ?: zone()) }).joinToString(" ").ifEmpty { null }
                        at?.let { Text(it, style = HomeType.caption, color = t.secondaryText) }
                        ItemTitle(item, open)
                        val source = listOfNotNull(item.tag, item.source).joinToString(" · ")
                        if (source.isNotEmpty()) Text(source, style = HomeType.caption, color = t.secondaryText)
                        item.detail?.let { Text(it, style = HomeType.subheadline, color = t.text) }
                    }
                }
                result.asOf?.let { whenText(it, timezone) }?.let { Text(stringResource(R.string.sc_as_of, it), style = HomeType.caption, color = t.secondaryText) }
            }
        }
    }
}

@Composable
private fun ItemTitle(item: ShortcutResult.Item, open: (String) -> Unit) {
    val url = item.url
    if (url != null) {
        Text(
            item.title, style = HomeType.body.copy(textDecoration = TextDecoration.Underline), color = ThemeTokens.link,
            modifier = Modifier.clickable { open(url) },
        )
    } else {
        Text(item.title, style = HomeType.body, color = AiTheme.tokens.text)
    }
}

/** One big value with Copy, its detail, and where and when it came from (ActionRunner.tsx `ValueCard`). */
@Composable
private fun ValueResult(result: ShortcutResult, timezone: String?) {
    val t = AiTheme.tokens
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(0) }
    LaunchedEffect(copied) {
        if (copied > 0) {
            delay(1200)
            copied = 0
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        SelectionContainer(Modifier.weight(1f, fill = false)) {
            Text(result.text ?: result.value?.compact ?: "", style = HomeType.title3, fontWeight = FontWeight.SemiBold, color = t.text)
        }
        Text(
            stringResource(if (copied > 0) R.string.sc_copied else R.string.sc_copy),
            style = HomeType.subheadline, color = t.accent,
            modifier = Modifier.clickable {
                clipboard.setText(AnnotatedString(result.value?.compact ?: result.text ?: ""))
                copied += 1
            },
        )
    }
    result.detail?.let { Text(it, style = HomeType.subheadline, color = t.text) }
    val parts = listOfNotNull(
        result.source?.let { stringResource(R.string.sc_source, it) },
        result.asOf?.let { whenText(it, timezone) }?.let { stringResource(R.string.sc_as_of, it) },
        if (result.stale == true) stringResource(R.string.sc_stale) else null,
    )
    if (parts.isNotEmpty()) Text(parts.joinToString(" · "), style = HomeType.caption, color = t.secondaryText)
}
