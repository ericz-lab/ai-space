package dev.aispace.android.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.AccountNotice
import dev.aispace.android.core.AccountRules
import dev.aispace.android.core.AuthSession
import dev.aispace.android.core.ISO8601
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.live.AccountStore
import dev.aispace.android.live.LoaderStatus
import dev.aispace.android.ui.home.HomeType
import dev.aispace.android.ui.hub.dateTime
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * The account rows of the built-in sign-in (src/web/Auth.tsx `AccountSettings`): change password,
 * the live sessions with their last activity, signing one out. The fields' text lives here only
 * while the form is open and is dropped once the change went through or the form closes; nothing
 * of it is saved with the screen's state.
 */
internal class AccountSection(val store: AccountStore, val scope: CoroutineScope) {
    var changing by mutableStateOf(false)
    var current by mutableStateOf("")
    var next by mutableStateOf("")

    fun toggle() {
        changing = !changing
        if (!changing) clear()
    }

    fun clear() {
        current = ""
        next = ""
    }

    fun submit() {
        val (c, n) = current to next
        scope.launch {
            if (store.changePassword(c, n)) {
                changing = false
                clear()
            }
        }
    }
}

/** The account rows' store for this Space, read again whenever the catalogue's state moves (a sign-in, a sign-out). */
@Composable
internal fun rememberAccountSection(api: SpaceApi, status: LoaderStatus): AccountSection {
    val scope = rememberCoroutineScope()
    val section = remember(api) { AccountSection(AccountStore(api, scope), scope) }
    LaunchedEffect(section, status) { section.store.refresh() }
    return section
}

/** Under the Account section's own card, only for a signed-in session under `SPACE_AUTH=builtin`. */
internal fun LazyListScope.builtinAccount(section: AccountSection) {
    val store = section.store
    if (!store.offered) return
    val rows = buildList {
        add(SettingsRow("change-password", onClick = { section.toggle() }, content = {
            val t = AiTheme.tokens
            Icon(Icons.Outlined.Key, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
            Text(stringResource(R.string.account_change_password), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
            Icon(
                if (section.changing) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null, tint = t.secondaryText.copy(alpha = 0.5f), modifier = Modifier.size(18.dp),
            )
        }))
        if (section.changing) add(SettingsRow("password-form", content = { PasswordForm(section) }))
        if (store.notice != null || store.saveError != null) add(SettingsRow("account-notice", content = { NoticeLine(store) }))
    }
    card("account-password", spaced = true, rows = rows)
    card(
        "account-sessions",
        spaced = true,
        subhead = { stringResource(R.string.account_sessions, store.sessions.size) },
        rows = store.sessions.map { s -> SettingsRow("session-${s.id}", content = { SessionRow(store, s, section.scope) }) },
    )
}

@Composable
private fun androidx.compose.foundation.layout.RowScope.PasswordForm(section: AccountSection) {
    val busy = section.store.isSaving
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = section.current, onValueChange = { section.current = it },
            label = { Text(stringResource(R.string.account_current)) },
            singleLine = true, enabled = !busy,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = section.next, onValueChange = { section.next = it },
            label = { Text(stringResource(R.string.account_new)) },
            singleLine = true, enabled = !busy,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            modifier = Modifier.fillMaxWidth(),
        )
        Text(stringResource(R.string.account_change_help), style = HomeType.footnote, color = AiTheme.tokens.secondaryText)
        TextButton(
            onClick = { section.submit() },
            enabled = !busy && AccountRules.canChange(section.current, section.next),
            modifier = Modifier.align(Alignment.End),
        ) { Text(stringResource(R.string.account_save)) }
    }
}

@Composable
private fun NoticeLine(store: AccountStore) {
    val notice = store.notice
    val text = when (notice) {
        is AccountNotice.Changed -> stringResource(R.string.account_changed)
        AccountNotice.WrongCurrent -> stringResource(R.string.account_wrong_current)
        AccountNotice.SignInNeeded -> stringResource(R.string.hub_error_sign_in)
        AccountNotice.Limited -> stringResource(R.string.account_limited)
        is AccountNotice.Refused -> notice.message
        null -> store.saveError?.let { stringResource(R.string.settings_not_saved, it) } ?: ""
    }
    Text(
        text, style = HomeType.footnote,
        color = if (notice is AccountNotice.Changed) AiTheme.tokens.secondaryText else ThemeTokens.danger,
    )
}

@Composable
private fun androidx.compose.foundation.layout.RowScope.SessionRow(store: AccountStore, s: AuthSession, scope: CoroutineScope) {
    val t = AiTheme.tokens
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(s.userAgent.ifEmpty { stringResource(R.string.account_unknown_client) }, style = HomeType.body, color = t.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
        val detail = if (s.current) stringResource(R.string.account_this_session)
        else s.lastSeenAt?.let { ISO8601.parse(it) }?.let { stringResource(R.string.account_last_seen, dateTime(it)) }
        if (detail != null) Text(detail, style = HomeType.caption, color = t.secondaryText, maxLines = 1)
    }
    if (!s.current) {
        TextButton(onClick = { scope.launch { store.revoke(s.id) } }, enabled = store.revoking == null) {
            Text(stringResource(R.string.account_revoke), color = ThemeTokens.danger)
        }
    }
}
