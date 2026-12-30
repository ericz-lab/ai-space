package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.URI

internal const val PAIRING_CODE = "Zk3_9xQ-1aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567"
internal const val PAIRING_HOST = "abcdefghij234567abcd.relay.example.com"

class PairingLinkTests {
    private fun refusal(text: String): PairingRefusal? = try {
        PairingLink.parse(text)
        null
    } catch (e: PairingLinkException) {
        e.refusal
    }

    @Test fun theLinkOfTheCodeIsTaken() {
        val link = PairingLink.parse("  https://$PAIRING_HOST:8443/pair#$PAIRING_CODE\n")
        assertEquals(URI("https://$PAIRING_HOST:8443/"), link.space)
        assertEquals(PAIRING_CODE, link.code)
        assertEquals("https://$PAIRING_HOST/", PairingLink.parse("HTTPS://${PAIRING_HOST.uppercase()}/pair#$PAIRING_CODE").space.toString())
        assertEquals("https://$PAIRING_HOST/", PairingLink.parse("https://$PAIRING_HOST:443/pair#$PAIRING_CODE").space.toString())
    }

    @Test fun whatItPrintsAsHoldsNoCode() {
        assertEquals("pairing with $PAIRING_HOST", "${PairingLink.parse("https://$PAIRING_HOST/pair#$PAIRING_CODE")}")
        // A failure is logged sooner or later: it holds nothing of what was scanned either.
        try { PairingLink.parse("https://$PAIRING_HOST/pair?x#$PAIRING_CODE"); fail() } catch (e: PairingLinkException) {
            assertFalse(e.toString().contains(PAIRING_CODE))
            assertNull(e.cause)
        }
    }

    @Test fun anythingElseIsNoSuchLink() {
        val h = PAIRING_HOST
        val c = PAIRING_CODE
        for (text in listOf(
            "", "hello", "https://$h/", "https://$h/pair/x#$c", "https://$h/pair/#$c", "https://$h//pair#$c",
            "https://$h/pair?x=1#$c", "https://me@$h/pair#$c", "https://me:pw@$h/pair#$c",
            "https://localhost/pair#$c", "https:///pair#$c", "https://exämple.com/pair#$c", "https://-a.example.com/pair#$c",
            "https://a..example.com/pair#$c", "https://$h:0/pair#$c", "https://$h:99999/pair#$c",
            "aispace://$h/pair#$c", "javascript:alert(1)//pair#$c", "WIFI:S:home;T:WPA;P:secret;;",
            "https://$h/%70air#$c", "https://$h/pair#$c" + "x".repeat(600),
        )) assertEquals(text, PairingRefusal.Other, refusal(text))
    }

    @Test fun aHalfOrInsecureLinkIsNamedAsSuch() {
        assertEquals(PairingRefusal.Insecure, refusal("http://$PAIRING_HOST/pair#$PAIRING_CODE"))
        for (end in listOf("", "#", "#short", "#$PAIRING_CODE%20", "#$PAIRING_CODE=", "#" + "a".repeat(65)))
            assertEquals(end, PairingRefusal.Incomplete, refusal("https://$PAIRING_HOST/pair$end"))
    }

    @Test fun aClaimIsLongNewAndOfTheFormTheSpaceTakes() {
        val made = List(50) { PairingClaim.make() }
        assertEquals(50, made.toSet().size)
        assertTrue(made.all { it.length == 44 && PairingLink.isSecret(it) })
    }
}

class PairingAnswerTests {
    @Test fun theAnswersOfTheEntry() {
        assertEquals(PairingAnswer.Number("0427"), PairingAnswer.claim(200, """{"ok":true,"number":"0427"}"""))
        assertEquals(PairingAnswer.Over, PairingAnswer.claim(410, """{"ok":false,"error":"expired"}"""))
        assertEquals(PairingAnswer.Away, PairingAnswer.claim(502, "bad gateway"))
        for (odd in listOf("""{"ok":true,"number":"42"}""", """{"ok":true,"number":"12a4"}""", """{"ok":true}""", """{"ok":false,"number":"0427"}""", "<html>"))
            assertEquals(odd, PairingAnswer.Other, PairingAnswer.claim(200, odd))
        assertEquals(PairingAnswer.Other, PairingAnswer.claim(404, ""))
        assertEquals(PairingAnswer.Waiting, PairingAnswer.wait(200, """{"ok":true,"state":"claimed"}"""))
        assertEquals(PairingAnswer.Approved, PairingAnswer.wait(200, """{"ok":true,"state":"approved"}"""))
        assertEquals(PairingAnswer.Refused, PairingAnswer.wait(200, """{"ok":true,"state":"refused"}"""))
        assertEquals(PairingAnswer.Over, PairingAnswer.wait(200, """{"ok":true,"state":"expired"}"""))
        assertEquals(PairingAnswer.Other, PairingAnswer.wait(200, """{"ok":true,"state":"new"}"""))
        assertEquals(PairingAnswer.Away, PairingAnswer.wait(503, ""))
    }

    @Test fun onlyACredentialForThisHostAloneIsOne() {
        val space = URI("https://$PAIRING_HOST:8443/")
        fun found(header: String, at: String = "https://$PAIRING_HOST:8443/pair/wait") = DeviceCredential.find(listOf("other=1; Path=/", header), URI(at), space)
        val whole = "__Host-space_device=1.abc; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax"
        val c = found(whole)
        assertEquals("1.abc", c?.value)
        assertEquals(whole, c?.setCookie)
        assertFalse("$c".contains("1.abc"))
        assertNull(found(whole, "https://other.relay.example.com:8443/pair/wait"))
        for (odd in listOf(
            "other=1.abc; Path=/; HttpOnly; Secure", "__Host-space_device=1.abc; Path=/; Secure", "__Host-space_device=1.abc; Path=/; HttpOnly",
            "__Host-space_device=; Path=/; HttpOnly; Secure", "__Host-space_device=1.abc; Path=/; HttpOnly; Secure; Domain=relay.example.com",
            "__Host-space_device=1.abc; Path=/pair; HttpOnly; Secure",
        )) assertNull(odd, found(odd))
    }
}

class PairedSpaceTests {
    private fun u(s: String) = URI(s)
    private val paired = Connection(name = "My computer", url = u("https://$PAIRING_HOST:8443/"), isDefault = true, isPaired = true)

    @Test fun aPairedSpaceHasItsOwnNamesAndNoOthers() {
        // What the Space says of its pages and domain widens nothing.
        val hosts = SpaceHosts.of(paired, Fixture.catalogue.copy(domain = "example.com"))
        assertTrue(hosts.contains(u("https://$PAIRING_HOST:8443/api/apps")))
        assertTrue(hosts.contains(u("https://clock-0123456789abcdef.$PAIRING_HOST:8443/x")))
        for (other in listOf(
            "https://clock-0123456789abcdef.$PAIRING_HOST/", "http://clock-0123456789abcdef.$PAIRING_HOST:8443/",
            "https://a.b.$PAIRING_HOST:8443/", "https://.$PAIRING_HOST:8443/", "https://zzzzzzzzzz234567abcd.relay.example.com:8443/",
            "https://clock-0123456789abcdef.zzzzzzzzzz234567abcd.relay.example.com:8443/", "https://relay.example.com:8443/",
            "https://x$PAIRING_HOST:8443/", "https://todo.example.com/", "https://me@clock-0123456789abcdef.$PAIRING_HOST:8443/",
            "https://$PAIRING_HOST.evil.org:8443/",
        )) assertFalse(other, hosts.contains(u(other)))
        // One saved by its address keeps the rule it had.
        assertTrue(SpaceHosts.of(paired.copy(url = u("https://space.example.com/"), isPaired = false), Fixture.catalogue).contains(u("https://todo.example.com/")))
    }

    @Test fun thePagesScriptRunsOnTheSpacesNamesAlone() {
        assertEquals(setOf("https://$PAIRING_HOST:8443", "https://*.$PAIRING_HOST:8443"), WeakNetwork.scriptOrigins(paired.url))
        assertEquals(setOf("https://$PAIRING_HOST", "https://*.$PAIRING_HOST"), WeakNetwork.scriptOrigins(u("https://$PAIRING_HOST/")))
    }

    @Test fun aDeviceThatIsNotLetInIsKnownByTheEntrysWord() {
        val said = """{"ok":false,"auth":"unpaired","error":"connect this device first"}"""
        assertEquals(SpaceState.Unpaired, SpaceCheck.classify(401, "application/json", said))
        assertEquals(SpaceState.AuthenticationRequired, SpaceCheck.classify(401, "application/json", """{"ok":false}"""))
        assertEquals(SpaceState.AuthenticationRequired, SpaceCheck.classify(403, "application/json", said))
        assertTrue(SpaceCheck.isPairingPage(u("https://$PAIRING_HOST:8443/pair"), paired.url))
        assertFalse(SpaceCheck.isPairingPage(u("https://$PAIRING_HOST:8443/pairs"), paired.url))
        assertFalse(SpaceCheck.isPairingPage(u("https://x.$PAIRING_HOST:8443/pair"), paired.url))
    }

    @Test fun theNameOfAComputer() {
        assertEquals("My computer", ConnectionRules.freeName("My computer", listOf("Home")))
        assertEquals("My computer 3", ConnectionRules.freeName("My computer", listOf("My computer", "My computer 2")))
    }

    @Test fun aSavedSpaceKeepsThatItIsPaired() {
        val file = java.io.File.createTempFile("spaces", ".json").also { it.delete() }
        try {
            val store = ConnectionStore(file)
            val id = java.util.UUID.randomUUID()
            store.add("", paired.url, id = id, isPaired = true)
            val typed = store.add("Home", u("https://space.example.com/"))
            assertFalse(typed.isPaired)
            store.setPaired(typed.id)
            assertEquals(listOf(id, typed.id), ConnectionStore(file).connections.value.map { it.id })
            assertTrue(ConnectionStore(file).connections.value.all { it.isPaired })
            // Removed: nothing of it stays, and the next one is the Space the app opens.
            store.remove(id)
            assertFalse(file.readText().contains(PAIRING_HOST))
            assertEquals(typed.id, ConnectionStore(file).defaultConnection?.id)
            // A file of before pairing says nothing of it.
            file.writeText(file.readText().replace(Regex(",\\s*\"isPaired\": true"), "").replace(Regex("\"isPaired\": true,\\s*"), ""))
            assertFalse(file.readText().contains("isPaired"))
            assertEquals(listOf(false), ConnectionStore(file).connections.value.map { it.isPaired })
        } finally {
            file.delete()
        }
    }
}
