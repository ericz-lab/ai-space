package dev.aispace.android.ui.hub

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Lang
import dev.aispace.android.core.Member
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.Permission
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.delegation
import dev.aispace.android.live.DelegateConversation
import dev.aispace.android.live.HubStore
import dev.aispace.android.ui.orders.Avatar
import dev.aispace.android.ui.orders.DelegateThread
import dev.aispace.android.ui.orders.HeadTitle
import dev.aispace.android.ui.orders.ListNote
import dev.aispace.android.ui.orders.OrdersHead
import dev.aispace.android.ui.orders.Quiet
import dev.aispace.android.ui.orders.rememberInFront
import dev.aispace.android.ui.theme.AiTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * A delegation opened from the agent chat (docs/orders.md#in-the-chat-view): drawn as the Orders
 * desk draws it, the delegate's own conversation with its running turn, approvals, the lines added
 * to it, the result, and Stop (`POST /api/delegations/:id/stop`). The delegation is read again every
 * 3 s while it runs and the page is in front.
 */
@Composable
internal fun ChatDelegationPage(api: SpaceApi, id: Long, chatAgent: String, chatTitle: String, members: List<Member>) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    val inFront = rememberInFront()
    val t = AiTheme.tokens
    var d by remember(id) { mutableStateOf<DelegationView?>(null) }
    var err by remember(id) { mutableStateOf<String?>(null) }
    var stopping by remember(id) { mutableStateOf(false) }
    var reads by remember(id) { mutableStateOf(0) }
    val conv = remember(id) { DelegateConversation(api, scope, id) }
    LaunchedEffect(id, inFront, reads) {
        while (inFront) {
            try {
                d = api.delegation(id)
                if (d?.ended == true) stopping = false
                err = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                err = HubStore.message(e)
            }
            if (d?.ended == true) break
            delay(3000)
        }
    }
    val shown = d
    LaunchedEffect(inFront, shown?.state, shown?.to?.runId, shown?.to?.session) {
        if (inFront) shown?.let { conv.load(it) { reads += 1 } } else conv.run.pause()
    }
    DisposableEffect(conv) { onDispose { conv.run.pause() } }
    Column(
        Modifier.fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars).only(WindowInsetsSides.Bottom)),
    ) {
        if (shown == null) {
            OrdersHead(onBack = { nav.back() }) { HeadTitle(stringResource(R.string.dlg_label, id.toString())) }
            ListNote(err?.let { stringResource(R.string.dlg_unavailable, it) } ?: stringResource(R.string.dlg_loading))
            return@Column
        }
        val lang = Lang.current
        val name = OrdersRules.delegateLabel(lang, members, shown)
        // Who gave the brief: this chat's agent when it delegated, else the Director or the agent named.
        val delegator = when (shown.fromAgent) {
            chatAgent -> chatTitle
            OrdersRules.DIRECTOR_AGENT -> stringResource(R.string.dlg_director)
            else -> shown.fromAgent
        }
        val stopFailed = stringResource(R.string.dlg_stopFailed, "%s")
        val stopIt: () -> Unit = {
            stopping = true
            err = null
            scope.launch {
                try {
                    api.send("POST", "/api/delegations/${shown.id}/stop", JSONObject())
                    reads += 1
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    stopping = false
                    err = stopFailed.replace("%s", HubStore.message(e))
                }
            }
        }
        OrdersHead(onBack = { nav.back() }) {
            Avatar(name, 26.dp)
            Column(Modifier.weight(1f, fill = false)) {
                Text(stringResource(R.string.dlg_label, shown.id.toString()), fontSize = 11.sp, color = t.secondaryText, maxLines = 1)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    HeadTitle(name, Modifier.weight(1f, fill = false))
                    Text(delegationStateText(shown.state), fontSize = 11.sp, color = delegationStateColor(shown.state))
                    if (shown.permission == Permission.Full) FullMark()
                }
            }
        }
        DelegateThread(api, shown, conv, name, delegator, stopping, stopIt, err) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) { Quiet(stringResource(R.string.orders_delegationEnded)) }
        }
    }
}
