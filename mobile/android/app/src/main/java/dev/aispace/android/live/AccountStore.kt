package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.AccountNotice
import dev.aispace.android.core.AccountRules
import dev.aispace.android.core.AuthSession
import dev.aispace.android.core.AuthState
import dev.aispace.android.core.Hub
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/**
 * Settings › Account under the built-in sign-in (docs/auth.md#the-panel): the mode, this Space's
 * live sessions, changing the password and signing one session out. Under `external`, or when the
 * mode cannot be read, [offered] is false and the section stays as it was (as `loadAuth` counts a
 * failure as external). Passwords are arguments of [changePassword] only: sent once, never kept.
 */
class AccountStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    var auth by mutableStateOf<AuthState?>(null)
        private set
    var sessions by mutableStateOf<List<AuthSession>>(emptyList())
        private set

    /** What the last change came to, until the next one. */
    var notice by mutableStateOf<AccountNotice?>(null)

    /** The session being signed out, while it is. */
    var revoking by mutableStateOf<Long?>(null)
        private set

    val offered: Boolean get() = auth?.offersAccount == true

    override suspend fun load() {
        try {
            val state = Hub.decode(api.text("/api/auth/session"), AuthState)
            auth = state
            sessions = if (state.offersAccount) Hub.rows("sessions", api.text("/api/auth/sessions"), AuthSession) else emptyList()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            auth = null
            sessions = emptyList()
            throw e
        }
    }

    /** `POST /api/auth/password {current, next}`; true when it was changed (every other session then ends). */
    suspend fun changePassword(current: String, next: String): Boolean {
        if (!AccountRules.canChange(current, next)) return false
        notice = null
        var changed = false
        save {
            val a = api.answer("POST", "/api/auth/password", JSONObject().put("current", current).put("next", next))
            val n = AccountRules.notice(a.status, a.body)
            notice = n
            changed = n is AccountNotice.Changed
        }
        if (changed) refresh()
        return changed
    }

    /** `DELETE /api/auth/sessions/:id`, then the list again whatever came of it, as the panel does. */
    suspend fun revoke(id: Long) {
        if (revoking != null) return
        revoking = id
        notice = null
        try {
            save {
                val a = api.answer("DELETE", "/api/auth/sessions/$id", JSONObject())
                notice = AccountRules.notice(a.status, a.body)
            }
        } finally {
            revoking = null
        }
        refresh()
    }

    companion object {
        /**
         * `POST /api/auth/logout`: ends this phone's session on the Space before its cookies are
         * cleared. Best effort and short: the phone signs out whatever the answer (under `external`
         * the route answers 404, and the access layer's sign-in is the browser's).
         */
        suspend fun logOut(api: SpaceApi, timeoutMs: Long = 5_000): Boolean = try {
            withTimeoutOrNull(timeoutMs) { api.answer("POST", "/api/auth/logout", JSONObject()).status in 200..299 } ?: false
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            false
        }
    }
}
