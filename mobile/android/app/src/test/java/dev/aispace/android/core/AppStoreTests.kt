package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The App Store's reading of `/api/app-catalog` and its rules, as Store.tsx and AppCatalog.tsx have them. */
class AppStoreTests {
    @Test fun aLostAnswerIsJudgedByTheCatalog() {
        assertTrue(StoreRules.answerLost(524, "A timeout occurred"))
        assertTrue(StoreRules.answerLost(502, "<html>bad gateway</html>"))
        assertFalse(StoreRules.answerLost(502, """{"ok":false,"error":"bad signature"}"""))
        assertFalse(StoreRules.answerLost(409, "conflict"))
        val view = StoreView.from(org.json.JSONObject(VIEW))!!
        assertFalse(StoreRules.landed(view.apps.first { it.name == "notes" }, "install"))
        assertTrue(StoreRules.landed(view.apps.first { it.name == "clock" }, "install"))
        assertFalse(StoreRules.landed(view.apps.first { it.name == "clock" }, "upgrade"))
        assertFalse(StoreRules.landed(null, "install"))
    }

    companion object {
        private const val PUB = """{"id":"ericz-lab","name":"Eric Z Lab","keyId":"abcdef0123456789abcdef","url":"https://ericz.example","trusted":true}"""
        const val VIEW = """{"ok":true,"git":true,
          "sources":[{"url":"https://store.example/catalog.json","ok":true,"fetchedAt":"2026-12-08T01:00:00.000Z","apps":4},
                     {"url":"https://other.example/catalog.json","ok":false,"stale":true,"error":"timeout","fetchedAt":"2026-12-07T01:00:00.000Z"}],
          "apps":[
            {"name":"notes","title":{"en":"Notes","zh":"笔记"},"description":{"en":"Write things down","zh":"记下来"},"publisher":$PUB,
             "needs":["model"],"downloads":12345,"latest":{"version":"1.2.0","tag":"notes-v1.2.0","sourcePackage":true},"state":"available"},
            {"name":"clock","title":{"en":"Clock"},"description":{"en":"Time"},"publisher":$PUB,"recommended":true,
             "latest":{"version":"0.3.0","tag":"clock-v0.3.0"},"installed":{"version":"0.2.0","origin":"package","source":"modified"},"state":"update"},
            {"name":"draft","title":{"en":"Draft"},"publisher":$PUB,"state":"unreleased"},
            {"name":"broken","title":{"en":"No publisher"},"state":"available"},
            {"name":"old","title":{"en":"Old"},"publisher":$PUB,"installed":{"version":"0.1.0","origin":"local"},"state":"legacy"}
          ]}"""
    }

    private val view = Hub.decode(VIEW, StoreView)

    @Test fun readsTheCatalogAndSkipsAnAppItCannotRead() {
        assertEquals(listOf("notes", "clock", "draft", "old"), view.apps.map { it.name })
        assertTrue(view.git)
        val notes = view.app("notes")!!
        assertEquals("笔记", notes.displayTitle("zh"))
        assertEquals("Write things down", notes.description.pick("en"))
        assertEquals(12345L, notes.downloads)
        assertTrue(notes.latest!!.sourcePackage)
        assertTrue(notes.publisher.trusted)
        assertEquals("Clock", view.app("clock")!!.displayTitle("zh"))
        assertEquals(listOf("clock"), view.updates.map { it.name })
        assertEquals(listOf("https://other.example/catalog.json"), view.broken.map { it.url })
        assertEquals("2026-12-07T01:00:00.000Z", view.readAt)
        assertNull(StoreView.from(Json.obj("""{"ok":false,"error":"no"}""")!!))
    }

    @Test fun eachTabListsItsAppsAndTheSearchNarrowsThem() {
        assertEquals(listOf("clock", "notes", "draft", "old"), StoreRules.tabApps(view.apps, StoreTab.Discover).map { it.name })
        assertEquals(listOf("clock", "old"), StoreRules.tabApps(view.apps, StoreTab.Installed).map { it.name })
        assertEquals(listOf("clock"), StoreRules.tabApps(view.apps, StoreTab.Updates).map { it.name })
        assertEquals(listOf("notes"), StoreRules.tabApps(view.apps, StoreTab.Discover, "记下").map { it.name })
        assertEquals(listOf("notes"), StoreRules.tabApps(view.apps, StoreTab.Discover, "WRITE down").map { it.name })
        assertEquals(4, StoreRules.tabApps(view.apps, StoreTab.Discover, "eric z").size)
        assertTrue(StoreRules.tabApps(view.apps, StoreTab.Installed, "notes").isEmpty())
        assertTrue(StoreRules.canBatch(view.apps))
        assertFalse(StoreRules.canBatch(view.apps.filter { it.state != "available" }))
    }

    @Test fun aCardsButtonFollowsTheAppsState() {
        assertEquals(StoreButton.Install, StoreRules.button(view.app("notes")!!, git = true, canOpen = false))
        assertEquals(StoreButton.Update, StoreRules.button(view.app("clock")!!, git = true, canOpen = true))
        assertEquals(StoreButton.FromSource, StoreRules.button(view.app("draft")!!, git = true, canOpen = false))
        assertEquals(StoreButton.Unreleased, StoreRules.button(view.app("draft")!!, git = false, canOpen = false))
        assertEquals(StoreButton.Legacy, StoreRules.button(view.app("old")!!, git = true, canOpen = true))
        val installed = view.app("clock")!!.copy(state = "installed")
        assertEquals(StoreButton.Open, StoreRules.button(installed, git = false, canOpen = true))
        assertEquals(StoreButton.Installed, StoreRules.button(installed, git = false, canOpen = false))
    }

    @Test fun theDetailsOfferWhatTheStateAllows() {
        val notes = StoreRules.choices(view.app("notes")!!, git = true)
        assertTrue(notes.install && notes.withSourceChoice && notes.fromSource)
        assertFalse(notes.update || notes.remove || notes.rebuild)
        val clock = StoreRules.choices(view.app("clock")!!, git = false)
        assertTrue(clock.update && clock.replaceUpdate && clock.rebuild && clock.remove)
        assertFalse(clock.install || clock.fromSource)
        assertTrue(StoreRules.choices(view.app("clock")!!, git = true).fromSource)
        val old = StoreRules.choices(view.app("old")!!, git = false)
        assertTrue(old.legacy && old.remove)
        assertFalse(old.rebuild)
    }

    @Test fun theFirstUseCardOffersOnlyToASpaceWithNoCatalogApp() {
        assertEquals(0, StoreRules.welcomeOffers(view))
        val fresh = view.copy(apps = view.apps.filter { it.installed == null })
        assertEquals(1, StoreRules.welcomeOffers(fresh))
        assertEquals(0, StoreRules.welcomeOffers(null))
    }

    @Test fun countsAndSizesReadAsTheStoreShowsThem() {
        assertNull(StoreRules.downloads(null))
        assertNull(StoreRules.downloads(0))
        assertEquals("9,999", StoreRules.downloads(9_999, "en"))
        assertEquals("12.3K", StoreRules.downloads(12_345, "en"))
        assertEquals("1.2万", StoreRules.downloads(12_345, "zh"))
        assertEquals("2M", StoreRules.downloads(2_000_000, "en"))
        assertEquals("1.5亿", StoreRules.downloads(150_000_000, "zh"))
        assertEquals("1.5 MB", StoreRules.mb(1_572_864))
        assertEquals("20 MB", StoreRules.mb(20_971_520))
        assertEquals("abcdef0123456789", StoreRules.shortKey("abcdef0123456789abcdef"))
        assertEquals("/api/app-catalog/my%20app/install", StoreRules.changePath("my app", "install"))
    }

    @Test fun readsProgressAndRefusals() {
        val p = StoreProgress.of("""{"progress":[{"app":"x","stage":"build"},{"app":"notes","kind":"install","stage":"download","received":512,"total":1024}]}""", "notes")!!
        assertEquals(50, p.percent)
        assertNull(StoreProgress(app = "x", kind = "install", stage = "verify", total = 10).percent)
        assertNull(StoreProgress.of("""{"progress":[]}""", "notes"))

        assertNull(StoreRefusal.of(200, """{"ok":true}"""))
        val trust = StoreRefusal.of(409, """{"ok":false,"error":"not trusted","code":"trust-required","publisher":$PUB}""")!!
        assertEquals("trust-required", trust.code)
        assertEquals("Eric Z Lab", trust.publisher?.name)
        assertEquals("bad", StoreRefusal.of(200, """{"ok":false,"error":"bad"}""")?.error)
        assertNotNull(StoreRefusal.of(502, "<html>"))

        assertEquals("""{"withSource":true}""", StoreRequest(withSource = true).json().toString())
        val again = StoreRequest(from = "source", replaceSource = true, trust = true).json()
        assertEquals("source", again.getString("from"))
        assertTrue(again.getBoolean("replaceSource") && again.getBoolean("trust"))
    }

    @Test fun theAddAppDialogsRules() {
        assertTrue(AppForms.validName("my-app"))
        assertFalse(AppForms.validName("-x"))
        assertFalse(AppForms.validName("My App"))
        assertEquals("cafe-notes", AppForms.slug("Café  Notes!"))
        assertEquals("", AppForms.slug("记账"))
        assertTrue(AppForms.validLink(" https://x.example"))
        assertFalse(AppForms.validLink("x.example"))
        val body = AppForms.createBody(" tally ", "", " Count things ")
        assertEquals("tally", body.getString("name"))
        assertFalse(body.has("title"))
        assertEquals("Count things", body.getString("description"))
        assertEquals(
            CreatedApp("tally", "0.1.0", "/w/apps/tally", "Count things"),
            AppForms.created("""{"ok":true,"dir":"/w/apps/tally","build":{"app":"tally","version":"0.1.0"}}""", " Count things"),
        )
        assertNull(AppForms.created("""{"ok":true}""", "x"))
        assertEquals("docs", AppForms.linkedApp("""{"ok":true,"app":{"id":"docs"}}"""))
        assertEquals("/api/apps/notes", AppForms.uninstallPath("notes", null))
        assertEquals("/api/peers/seoul/apps/notes", AppForms.uninstallPath("notes", "seoul"))
        assertTrue(AppForms.isPackageRefusal(409, "use the package lifecycle API to uninstall this application"))
        assertFalse(AppForms.isPackageRefusal(404, "package lifecycle"))
        assertEquals("/api/panel/packages/apps/notes", AppForms.packagePath("notes"))
    }
}
