package dev.aispace.android.core

import org.json.JSONObject

// The built-in sign-in's account rows (docs/auth.md, src/web/Auth.tsx `AccountSettings`).

/**
 * `GET /api/auth/session`: who signs this Space's browsers in. Under `external` the answer is only
 * `{mode}`; under `builtin` it also says whether an owner exists and whether this request is signed in.
 */
data class AuthState(val mode: String, val initialized: Boolean? = null, val signedIn: Boolean? = null) {
    /** The panel shows its account rows only to a signed-in session under the built-in sign-in. */
    val offersAccount: Boolean get() = mode == "builtin" && signedIn == true

    companion object : JsonReader<AuthState> {
        override fun from(o: JSONObject): AuthState? {
            return AuthState(o.str("mode") ?: return null, o.bool("initialized"), o.bool("signedIn"))
        }
    }
}

/** One live session of `GET /api/auth/sessions`; [current] is the one the request came from, this phone's. */
data class AuthSession(
    val id: Long,
    val createdAt: String? = null,
    val expiresAt: String? = null,
    val lastSeenAt: String? = null,
    val userAgent: String = "",
    val current: Boolean = false,
) {
    companion object : JsonReader<AuthSession> {
        override fun from(o: JSONObject): AuthSession? {
            return AuthSession(
                id = o.long("id") ?: return null,
                createdAt = o.str("createdAt"),
                expiresAt = o.str("expiresAt"),
                lastSeenAt = o.str("lastSeenAt"),
                userAgent = o.str("userAgent") ?: "",
                current = o.bool("current") ?: false,
            )
        }
    }
}

/** What an account change came to, for the line under the rows. */
sealed class AccountNotice {
    /** The password was changed; [revoked] other sessions were signed out. */
    data class Changed(val revoked: Int) : AccountNotice()

    /** 401 from the password route: the current password was not the owner's. */
    data object WrongCurrent : AccountNotice()

    /** The Space wants a sign-in first (its gate's 401, a redirect, an access layer). */
    data object SignInNeeded : AccountNotice()

    /** Too many attempts (429). */
    data object Limited : AccountNotice()

    /** Refused with the Space's own words: a new password too short or too long, no such session. */
    data class Refused(val message: String) : AccountNotice()
}

object AccountRules {
    /** The server's minimum (src/space/auth/service.ts `PASSWORD_MIN`); the panel's Save waits for it. */
    const val PASSWORD_MIN = 8

    fun canChange(current: String, next: String): Boolean = current.isNotEmpty() && next.length >= PASSWORD_MIN

    /**
     * An answer of the account routes: null for a success (a password change's is [AccountNotice.Changed]).
     * The password route answers a wrong current password with its own 401; the gate's 401 for a
     * missing session carries `auth` (`signed-out`, `uninitialized`), which is a sign-in instead.
     */
    fun notice(status: Int, body: String): AccountNotice? {
        val o = Json.obj(body)
        val error = o?.str("error")
        return when {
            status in 200..299 -> o?.int("revoked")?.let { AccountNotice.Changed(it) }
            status in 300..399 -> AccountNotice.SignInNeeded
            status == 401 -> if (o == null || o.has("auth") || error == null) AccountNotice.SignInNeeded else AccountNotice.WrongCurrent
            status == 429 -> AccountNotice.Limited
            // 403 from the password route names what to do instead; without words it is the access layer.
            status == 403 -> error?.let { AccountNotice.Refused(it) } ?: AccountNotice.SignInNeeded
            else -> AccountNotice.Refused(error ?: SpaceApi.reason(status))
        }
    }
}
