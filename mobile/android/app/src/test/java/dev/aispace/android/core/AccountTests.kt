package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The built-in sign-in's answers (src/space/auth/api.ts) and the account rows' rules. */
class AccountTests {
    @Test fun readsTheModeAndOffersTheRowsOnlyToASignedInBuiltinSession() {
        val external = Hub.decode("""{"ok":true,"mode":"external"}""", AuthState)
        assertEquals(AuthState("external"), external)
        assertFalse(external.offersAccount)
        assertFalse(Hub.decode("""{"ok":true,"mode":"builtin","initialized":true,"signedIn":false}""", AuthState).offersAccount)
        val builtin = Hub.decode("""{"ok":true,"mode":"builtin","initialized":true,"signedIn":true,"session":{"id":3,"current":true}}""", AuthState)
        assertTrue(builtin.offersAccount)
    }

    @Test fun readsTheSessionsWithThisOneMarked() {
        val sessions = Hub.rows(
            "sessions",
            """{"ok":true,"sessions":[
              {"id":7,"createdAt":"2026-12-01T00:00:00.000Z","expiresAt":"2026-12-31T00:00:00.000Z","lastSeenAt":"2026-12-08T01:00:00.000Z","userAgent":"Mozilla/5.0 (Macintosh)","current":false},
              {"id":9,"createdAt":"2026-12-08T00:00:00.000Z","expiresAt":"2027-01-07T00:00:00.000Z","lastSeenAt":"2026-12-08T02:00:00.000Z","userAgent":"","current":true},
              {"userAgent":"no id"}
            ]}""",
            AuthSession,
        )
        assertEquals(listOf(7L, 9L), sessions.map { it.id })
        assertEquals(listOf(false, true), sessions.map { it.current })
        assertEquals("2026-12-08T01:00:00.000Z", sessions[0].lastSeenAt)
        assertEquals("", sessions[1].userAgent)
    }

    @Test fun saveWaitsForBothFieldsAndTheServersMinimum() {
        assertFalse(AccountRules.canChange("", "long enough"))
        assertFalse(AccountRules.canChange("old", "1234567"))
        assertTrue(AccountRules.canChange("old", "12345678"))
    }

    @Test fun mapsTheRoutesAnswers() {
        assertEquals(AccountNotice.Changed(2), AccountRules.notice(200, """{"ok":true,"revoked":2}"""))
        assertNull(AccountRules.notice(200, """{"ok":true}"""))
        // The password route's own 401 is the wrong current password; the gate's carries `auth`.
        assertEquals(AccountNotice.WrongCurrent, AccountRules.notice(401, """{"ok":false,"error":"wrong current password"}"""))
        assertEquals(AccountNotice.SignInNeeded, AccountRules.notice(401, """{"ok":false,"error":"sign in","auth":"signed-out"}"""))
        assertEquals(AccountNotice.SignInNeeded, AccountRules.notice(401, "<html>"))
        assertEquals(AccountNotice.SignInNeeded, AccountRules.notice(302, ""))
        assertEquals(
            AccountNotice.Refused("password must be at least 8 characters"),
            AccountRules.notice(400, """{"ok":false,"error":"password must be at least 8 characters"}"""),
        )
        assertEquals(AccountNotice.Limited, AccountRules.notice(429, """{"ok":false,"error":"too many"}"""))
        assertEquals(
            AccountNotice.Refused("change the password from a signed-in session, or with `space auth reset-password` on the server"),
            AccountRules.notice(403, """{"ok":false,"error":"change the password from a signed-in session, or with `space auth reset-password` on the server"}"""),
        )
        assertEquals(AccountNotice.SignInNeeded, AccountRules.notice(403, ""))
        assertEquals(AccountNotice.Refused("no such live session"), AccountRules.notice(404, """{"ok":false,"error":"no such live session"}"""))
        assertEquals(AccountNotice.Refused("internal server error"), AccountRules.notice(500, ""))
    }
}
