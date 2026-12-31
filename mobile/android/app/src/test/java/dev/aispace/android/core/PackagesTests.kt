package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Packages page's shapes and rules (src/web/Packages.tsx, src/space/packages/panel.ts). */
class PackagesTests {
    @Test fun readsTheCatalogueWithProcessesAndWhatCanBeShared() {
        val c = Hub.decode(
            """
            {"ok":true,"spaceId":"abc","apps":[
              {"app":"clock","title":"Clock","version":"1.2.0","operationId":"op1","page":true,"state":"running",
               "runtime":{"state":"running","kind":"process","mode":"background","declaredMode":"on-demand","pid":42,"startedAt":"2026-12-08T01:00:00.000Z"},
               "offline":{"features":["read"],"online":[]},"sourceIncluded":true,"url":"/_space/apps/clock"},
              {"app":"docs","title":"Docs","version":"0.1.0","state":"static","runtime":{"state":"static","kind":"static"}},
              {"title":"no app"}
            ],
            "shareable":[{"app":"clock","title":"Clock","page":true},{"app":"api","title":"API","page":false}],
            "remotes":[{"connectionId":"c1","spaceId":"zzz","available":false,"apps":[]}]}
            """.trimIndent(),
            PackageCatalogue,
        )
        val clock = c.apps!![0]
        assertEquals(listOf("clock", "docs"), c.apps!!.map { it.app })
        assertTrue(clock.hasProcess && clock.isRunning && clock.canStart)
        assertEquals(42, clock.runtime?.pid)
        assertEquals("on-demand", clock.runtime?.declaredMode)
        assertEquals(listOf("read"), clock.offline?.features)
        assertEquals(true, clock.sourceIncluded)
        assertFalse(c.apps!![1].hasProcess)
        assertEquals(listOf("clock" to true, "api" to false), c.grantable.map { it.app to it.page })
        // An older Space sends no `shareable`: its packages are offered.
        assertEquals(listOf("clock", "docs"), c.copy(shareable = null).grantable.map { it.app })
        assertFalse(PackageApp("x", state = "paused").canStart)
        assertFalse(PackageApp("x", state = "archived").canStart)
        assertTrue(PackageApp("x", state = "starting").isRunning)
    }

    @Test fun readsAConnectionsGrantsAndPath() {
        val link = Hub.decode(
            """{"id":"c1","remoteSpaceId":"abcdef0123","direction":"outgoing","url":"http://100.64.0.2:8700","apps":["clock"],"enabled":true,"connected":true,
                "scopes":["panel","tasks"],"fullTrust":false,"alias":null,"remoteName":"seoul","peer":{"name":"seoul","state":"peer"},
                "mesh":{"node":"seoul","path":"relay"},"fallback":"https://seoul.example.com","via":"fallback"}""",
            SpaceLink,
        )
        assertEquals("seoul", link.name)
        assertTrue(link.grants("tasks"))
        assertFalse(link.grants("terminal"))
        assertTrue(link.copy(fullTrust = true).grants("terminal"))
        assertEquals("relay", link.mesh?.path)
        assertEquals("seoul.example.com", link.fallbackHost)
        assertNull(link.copy(via = "endpoint").fallbackHost)
    }

    @Test fun bodiesKeepTheServersOrderAndSendTheDeclaredModeAsDefault() {
        assertEquals(listOf("panel", "tasks", "manage"), Packages.scopes(listOf("manage", "panel"), "tasks", true))
        assertEquals(listOf("manage"), Packages.scopes(listOf("manage", "panel"), "panel", false))
        assertEquals(listOf("panel", "tasks", "memory"), Packages.scopes(listOf("panel", "memory"), "tasks", true))
        assertEquals(listOf("a", "b"), Packages.apps(listOf("a"), "b", true))
        assertEquals(listOf("a"), Packages.apps(listOf("a", "b"), "b", false))
        assertEquals("default", Packages.modeBody("on-demand", "on-demand").getString("mode"))
        assertEquals("background", Packages.modeBody("background", "on-demand").getString("mode"))
        assertEquals("""{"action":"stop"}""", Packages.actionBody("stop").toString())
        assertEquals("""{"alias":"seoul"}""", Packages.aliasBody("  seoul ").toString())
        assertEquals("""{"alias":null}""", Packages.aliasBody("  ").toString())
        val out = Packages.connectionBody(" abc ", true, " https://hub.example ", " HUB_TOKEN ")
        assertEquals("abc", out.getString("remoteSpaceId"))
        assertEquals("outgoing", out.getString("direction"))
        assertEquals("https://hub.example", out.getString("url"))
        assertEquals("HUB_TOKEN", out.getString("tokenEnv"))
        assertEquals(0, out.getJSONArray("apps").length())
        val inc = Packages.connectionBody("abc", false, "x", "y")
        assertEquals("incoming", inc.getString("direction"))
        assertFalse(inc.has("url") || inc.has("tokenEnv"))
        assertEquals("tok", Packages.invite("""{"ok":true,"token":"tok"}"""))
        assertNull(Packages.invite("""{"ok":true}"""))
        assertEquals(
            mapOf("idempotency-key" to "k", "x-space-allow-unsigned" to "true", "x-space-upgrade" to "true"),
            Packages.uploadHeaders("k", upgrade = true, unsigned = true),
        )
        assertEquals(mapOf("idempotency-key" to "k"), Packages.uploadHeaders("k", upgrade = false, unsigned = false))
        assertEquals("/api/panel/packages/apps/my%20app/runtime", Packages.runtimePath("my app"))
        assertEquals("/api/panel/connections/c1", Packages.connectionPath("c1"))
    }

    @Test fun readsUploadsLifecycleRefusalsAndRetainedVersions() {
        val ok = PackageUpload.of(200, """{"ok":true,"operation":{"id":"k","state":"installed"}}""")
        assertTrue(ok.settled)
        assertNull(ok.error)
        val installing = PackageUpload.of(202, """{"ok":true,"operation":{"id":"k","state":"installing"}}""")
        assertFalse(installing.settled)
        assertNull(installing.error)
        assertEquals("signature required", PackageUpload.of(409, """{"ok":false,"operation":{"state":"failed","error":"signature required"}}""").error)
        assertEquals("send the package as application/octet-stream", PackageUpload.of(415, """{"ok":false,"error":"send the package as application/octet-stream"}""").error)
        assertEquals("app not installed", PackageUpload.of(409, """{"ok":false,"change":{"state":"failed","error":"app not installed"}}""").error)
        assertEquals("request too large", PackageUpload.of(413, "").error)

        assertNull(Packages.refusal(200, """{"ok":true,"change":{"state":"done"}}"""))
        assertEquals("busy", Packages.refusal(409, """{"ok":false,"change":{"state":"failed","error":"busy"}}"""))
        assertEquals("conflict", Packages.refusal(409, """{"ok":false}"""))

        val ops = Hub.rows(
            "operations",
            """{"ok":true,"operations":[{"id":"a","app":"clock","version":"1.0.0","state":"retired"},{"id":"b","app":"clock","version":"1.1.0","state":"installed"},{"id":"c","app":"docs","state":"retired"}]}""",
            PackageOperation,
        )
        assertEquals(listOf("a"), Packages.retained(ops, "clock").map { it.id })
        val changes = listOf(PackageOperation("u", state = "pending"))
        assertEquals("b", Packages.find(PendingPackage("b", upgrade = false), ops, changes)?.id)
        assertEquals("pending", Packages.find(PendingPackage("u", upgrade = true), ops, changes)?.state)
        assertNull(Packages.find(PendingPackage("u", upgrade = false), ops, changes))
        assertTrue(changes[0].isMoving)
    }

    @Test fun aPickedFileIsReadNoFurtherThanOneBytePastTheLimit() {
        var served = 0L
        // An endless file of unknown size: reading it whole would never end.
        val endless = object : java.io.InputStream() {
            override fun read(): Int = 0.also { served++ }
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                served += len
                return len
            }
        }
        assertEquals(1001, Packages.readCapped(endless, limit = 1000).size)
        assertEquals(1001L, served)
        assertEquals(10, Packages.readCapped(java.io.ByteArrayInputStream(ByteArray(10)), limit = 1000).size)
        assertEquals(1000, Packages.readCapped(java.io.ByteArrayInputStream(ByteArray(1000)), limit = 1000).size)
    }
}
