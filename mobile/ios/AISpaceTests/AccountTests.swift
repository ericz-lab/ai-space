import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// Settings › Account under built-in sign-in, against scripted answers of the auth routes.
@MainActor
struct AccountTests {
    static let sessions = #"{"ok":true,"sessions":[{"id":1,"createdAt":"2026-12-01T00:00:00Z","lastSeenAt":"2026-12-08T09:00:00Z","userAgent":"AI Space iOS","current":true},{"id":2,"lastSeenAt":"2026-12-07T09:00:00Z","userAgent":"","current":false}]}"#

    @Test func onlyBuiltInAndSignedInOffersTheAccount() {
        #expect(AuthState(mode: "builtin", signedIn: true).offersAccount)
        #expect(!AuthState(mode: "builtin", signedIn: false).offersAccount)
        #expect(!AuthState(mode: "external").offersAccount)
        #expect(PasswordRules.ready(current: "x", next: "12345678"))
        #expect(!PasswordRules.ready(current: "x", next: "1234567"))
        #expect(!PasswordRules.ready(current: "", next: "12345678"))
    }

    @Test func sessionRows() throws {
        let rows = try Hub.rows(AuthSession.self, "sessions", from: Data(Self.sessions.utf8))
        #expect(rows[0].note() == "this session")
        #expect(rows[1].client == "Unknown client")
        #expect(rows[1].note(format: { _ in "Dec 7" }) == "last seen Dec 7")
    }

    @Test func externalModeLoadsNoSessions() async {
        let s = ScriptedSpace()
        s.gets["/api/auth/session"] = #"{"ok":true,"mode":"external"}"#
        let store = AccountStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        #expect(store.auth?.offersAccount == false)
        #expect(s.reads == ["/api/auth/session"])
    }

    @Test func changesThePasswordAndRevokesASession() async {
        let s = ScriptedSpace()
        s.gets["/api/auth/session"] = #"{"ok":true,"mode":"builtin","initialized":true,"signedIn":true}"#
        s.gets["/api/auth/sessions"] = Self.sessions
        s.answers["/api/auth/password"] = [(401, #"{"ok":false,"error":"wrong current password"}"#), (200, #"{"ok":true,"revoked":1}"#)]
        let store = AccountStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        #expect(store.sessions.count == 2)
        store.changing = true
        store.current = "old"
        store.next = "short"
        #expect(!store.canSave)
        await store.changePassword()
        #expect(s.sent.isEmpty)
        store.next = "new-password"
        await store.changePassword()
        #expect(store.message == "wrong current password (HTTP 401)")
        #expect(store.changing && store.current == "old")
        await store.changePassword()
        #expect(s.sent.last?.body["next"] as? String == "new-password")
        #expect(store.message == "Password changed.")
        #expect(!store.changing && store.current.isEmpty && store.next.isEmpty)

        await store.revoke(store.sessions[0])
        #expect(s.writes.last == "POST /api/auth/password")
        await store.revoke(store.sessions[1])
        #expect(s.writes.last == "DELETE /api/auth/sessions/2")
    }
}
