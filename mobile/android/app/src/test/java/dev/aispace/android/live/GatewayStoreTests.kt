package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.Gateway
import dev.aispace.android.core.GatewayTests
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpeechItem
import dev.aispace.android.core.SpeechRole
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.Collections

/** Settings → Gateway's store against scripted answers: each route's method, path and body, refusals, and the key never kept. */
class GatewayStoreTests {
    private lateinit var server: MockWebServer

    /** "METHOD path" and the body of every request, in order. */
    private val requests: MutableList<Pair<String, String>> = Collections.synchronizedList(ArrayList())

    /** Answers by "METHOD path"; anything else is a 404. */
    private val answers = HashMap<String, MockResponse>()

    private val ok = """{"ok":true}"""

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val key = "${request.method} ${request.path}"
                requests.add(key to request.body.readUtf8())
                return answers[key]?.clone() ?: MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
            }
        }
        server.start()
        answers["GET /api/model/gateway"] = MockResponse().setBody(GatewayTests.INFO)
        answers["GET /api/model/gateway/speech"] = MockResponse().setBody(GatewayTests.SPEECH)
        answers["GET /api/model/inventory"] = MockResponse().setBody(
            """{"ok":true,"machines":[],"magpie":{"bin":"b","url":"http://127.0.0.1:8080","running":true,"models":["glm","fast"],"groups":["fast"],"runtimes":[],"pins":[],"suggested":{"basic":"fast"},"adds":"claude-code"}}""",
        )
    }

    @After fun stop() = server.shutdown()

    private fun store(scope: CoroutineScope) = GatewayStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)

    private fun sent(key: String): JSONObject = JSONObject(requests.last { it.first == key }.second)

    private fun writes() = requests.filter { !it.first.startsWith("GET ") }.map { it.first }

    @Test fun readsTheSectionItsSpeechGroupAndMagpieTogether() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        assertTrue(s.loaded)
        assertEquals(listOf("ds"), s.info?.providers?.map { it.name })
        assertEquals(listOf("voice-studio", "oa"), s.draft?.asr?.map { it.name })
        assertEquals("http://127.0.0.1:8080", s.magpie?.url)
        assertFalse(s.speechChanged)
        scope.cancel()
    }

    @Test fun aSpeechGroupThatCannotBeReadLeavesTheRestShown() = runBlocking {
        answers["GET /api/model/gateway/speech"] = MockResponse().setResponseCode(500).setBody("""{"ok":false,"error":"providers.yaml does not parse"}""")
        answers.remove("GET /api/model/inventory")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        assertNull(s.error)
        assertNotNull(s.info)
        assertEquals("providers.yaml does not parse (HTTP 500)", s.speechError)
        assertNull(s.magpie)
        scope.cancel()
    }

    @Test fun addingAProviderSendsTheKeyOnceAndKeepsItNowhere() = runBlocking {
        answers["POST /api/model/gateway/providers"] = MockResponse().setBody("""{"ok":true,"provider":"minimax","created":false}""")
        answers["POST /api/model/gateway/models"] = MockResponse().setBody("""{"ok":true,"source":"vendor","models":["MiniMax-M3","speech-2.8-hd"],"defaults":[],"kinds":{"speech-2.8-hd":"tts"}}""")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        val preset = s.info!!.presets.single()
        val draft = Gateway.NewProvider(preset, "minimax", models = listOf("MiniMax-M3"))
        val secret = "sk-test-0123456789abcdef"
        val list = s.fetchModels(draft.target(secret))
        assertEquals(listOf("MiniMax-M3", "speech-2.8-hd"), list.models)
        assertEquals(secret, sent("POST /api/model/gateway/models").getString("key"))
        assertTrue(s.addProvider(draft, secret))
        val body = sent("POST /api/model/gateway/providers")
        assertEquals("minimax", body.getString("name"))
        assertEquals("minimax", body.getString("preset"))
        assertEquals(secret, body.getString("key"))
        // Read again after the change.
        assertTrue(requests.indexOfLast { it.first == "GET /api/model/gateway" } > requests.indexOfFirst { it.first == "POST /api/model/gateway/providers" })
        assertNull(s.saveError)
        assertEquals(GatewayStore.Card.Providers, s.where)
        assertNoKey(s, secret)
        scope.cancel()
    }

    @Test fun aRefusalIsShownInTheGroupThatAskedAndTheKeyIsStillNotKept() = runBlocking {
        answers["POST /api/model/gateway/providers"] = MockResponse().setResponseCode(409).setBody("""{"ok":false,"error":"SPACE_GATEWAY_DS_KEY is set by the environment ai-space runs in"}""")
        answers["PUT /api/model/gateway/providers/ds/key"] = MockResponse().setResponseCode(401).setBody("""{"ok":false,"error":"unauthorized"}""")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        val secret = "sk-refused-0123456789"
        assertFalse(s.addProvider(Gateway.NewProvider(null, "ds2", openai = "http://127.0.0.1:9/v1"), secret))
        assertEquals("SPACE_GATEWAY_DS_KEY is set by the environment ai-space runs in (HTTP 409)", s.saveError)
        assertEquals(GatewayStore.Card.Providers, s.where)
        assertNull(s.status)
        val ds = s.info!!.providers.single()
        assertFalse(s.replaceKey(ds, secret))
        assertEquals("""{"key":"$secret"}""", requests.last().second)
        // 401: the session is gone.
        assertNotNull(s.saveError)
        assertNoKey(s, secret)
        scope.cancel()
    }

    @Test fun editingTogglingRemovingAndTestingAProvider() = runBlocking {
        answers["PUT /api/model/gateway/providers/ds"] = MockResponse().setBody("""{"ok":true,"provider":"ds"}""")
        answers["PUT /api/model/gateway/providers/ds/key"] = MockResponse().setBody("""{"ok":true,"provider":"ds","key":{"state":"workspace","last4":"wxyz","page":true}}""")
        answers["DELETE /api/model/gateway/providers/ds?key=delete"] = MockResponse().setBody("""{"ok":true,"provider":"ds","keyDeleted":true}""")
        answers["POST /api/model/gateway/providers/ds/test"] = MockResponse().setBody(
            """{"ok":true,"provider":"ds","results":[{"base":"messages","ok":true,"ms":420,"detail":"deepseek-v4-pro"},{"base":"openai","ok":false,"ms":80,"status":401,"error":"401 invalid key"}]}""",
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        val ds = s.info!!.providers.single()
        assertTrue(s.editProvider(ds, Gateway.editBody(ds, listOf("deepseek-v4-pro"), ds.kinds, ds.messages!!, "https://api.deepseek.com/v1")))
        val edit = sent("PUT /api/model/gateway/providers/ds")
        assertEquals("https://api.deepseek.com/v1", edit.getString("openai"))
        assertFalse(edit.has("messages"))
        assertTrue(s.toggle(ds))
        assertEquals("""{"disabled":true}""", requests.last { it.first == "PUT /api/model/gateway/providers/ds" }.second)
        assertTrue(s.useOffer(ds, "https://api.deepseek.com/v1"))
        assertEquals("https://api.deepseek.com/v1", sent("PUT /api/model/gateway/providers/ds").getString("openai"))
        assertTrue(s.replaceKey(ds, " new-key-0123456789 "))
        assertEquals("new-key-0123456789", sent("PUT /api/model/gateway/providers/ds/key").getString("key"))
        s.test(ds)
        assertEquals(listOf(true, false), s.tests["ds"]?.map { it.ok })
        assertEquals("401 invalid key", s.tests["ds"]?.get(1)?.error)
        assertTrue(s.remove(ds, deleteKey = true))
        assertNull(s.tests["ds"])
        assertEquals(
            listOf(
                "PUT /api/model/gateway/providers/ds", "PUT /api/model/gateway/providers/ds", "PUT /api/model/gateway/providers/ds",
                "PUT /api/model/gateway/providers/ds/key", "POST /api/model/gateway/providers/ds/test", "DELETE /api/model/gateway/providers/ds?key=delete",
            ),
            writes(),
        )
        assertNoKey(s, "new-key-0123456789")
        scope.cancel()
    }

    @Test fun aTestThatIsRefusedIsOneFailedResult() = runBlocking {
        answers["POST /api/model/gateway/providers/ds/test"] = MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"no provider ds"}""")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        s.test(s.info!!.providers.single())
        assertEquals("no provider ds (HTTP 404)", s.tests["ds"]?.single()?.error)
        assertTrue(s.testing.isEmpty())
        scope.cancel()
    }

    @Test fun testsAndModelListsWaitPastAnOrdinaryCallsSilence() = runBlocking {
        // The Space answers a vendor's test, a model list and a picture only when they are done.
        val late = java.util.concurrent.TimeUnit.MILLISECONDS
        answers["POST /api/model/gateway/providers/ds/test"] = MockResponse().setHeadersDelay(600, late).setBody("""{"ok":true,"results":[{"base":"https://api.deepseek.com","ok":true,"ms":1}]}""")
        answers["POST /api/model/gateway/models"] = MockResponse().setHeadersDelay(600, late).setBody("""{"ok":true,"source":"vendor","models":["a"]}""")
        answers["POST /api/model/gateway/image/test"] = MockResponse().setHeadersDelay(600, late).setBody("""{"ok":true,"ms":900,"type":"image/png","image":"iVBORw0K"}""")
        answers["GET /api/slow-probe"] = MockResponse().setHeadersDelay(600, late).setBody("{}")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val api = SpaceApi(server.url("/").toUri(), CookieSource.none, quietMs = 200)
        // An ordinary read gives up after the silence it allows.
        try {
            api.text("/api/slow-probe")
            fail("an ordinary read times out")
        } catch (e: java.io.IOException) {
        }
        val s = GatewayStore(api, scope)
        s.refresh()
        s.test(s.info!!.providers.single())
        assertEquals(true, s.tests["ds"]?.single()?.ok)
        s.fetchModels(JSONObject().put("provider", "ds"))
        s.testImage("oa/gpt-image-1")
        assertEquals("iVBORw0K", s.picture?.image)
        scope.cancel()
    }

    @Test fun groupsTiersTheRuntimeAndPictures() = runBlocking {
        answers["PUT /api/model/gateway/groups"] = MockResponse().setResponseCode(409).setBody("""{"ok":false,"error":"tier basic uses that group; pick another model for it first"}""")
        answers["PUT /api/model/gateway/tiers"] = MockResponse().setBody("""{"ok":true,"tiers":{},"applied":true}""")
        answers["POST /api/model/gateway/runtimes"] = MockResponse().setBody("""{"ok":true,"runtime":"claude-gw","kind":"claude-code","applied":true}""")
        answers["PUT /api/model/gateway/providers/ds"] = MockResponse().setBody(ok)
        answers["POST /api/model/gateway/image/test"] = MockResponse().setBody("""{"ok":true,"ms":900,"type":"image/png","image":"iVBORw0K","served":"oa/gpt-image-1"}""")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        assertFalse(s.saveGroups(emptyMap()))
        assertEquals(GatewayStore.Card.Groups, s.where)
        assertEquals("tier basic uses that group; pick another model for it first (HTTP 409)", s.saveError)
        assertEquals("""{"groups":{}}""", requests.last().second)
        assertTrue(s.saveTiers(mapOf("basic" to "glm/b", "advanced" to "")))
        assertNull(s.saveError)
        assertEquals(GatewayStore.Card.Tiers, s.where)
        assertEquals("""{"tiers":{"basic":"glm/b"}}""", requests.first { it.first == "PUT /api/model/gateway/tiers" }.second)
        assertTrue(s.addRuntime())
        assertEquals("""{"kind":"claude-code"}""", sent("POST /api/model/gateway/runtimes").toString())
        val ds = s.info!!.providers.single()
        assertTrue(s.addImageModel(ds, "gpt-image-2"))
        assertEquals(GatewayStore.Card.Image, s.where)
        assertEquals("image", sent("PUT /api/model/gateway/providers/ds").getJSONObject("kinds").getString("gpt-image-2"))
        s.testImage("oa/gpt-image-1")
        assertEquals("""{"model":"oa/gpt-image-1"}""", sent("POST /api/model/gateway/image/test").toString())
        assertEquals("iVBORw0K", s.picture?.image)
        assertEquals("oa/gpt-image-1", s.picture?.model)
        // A vendor's refusal comes back as a failed test, not an error of the page.
        answers["POST /api/model/gateway/image/test"] = MockResponse().setBody("""{"ok":true,"ms":30,"failed":true,"error":"401 invalid key"}""")
        s.testImage("oa/gpt-image-1")
        assertNull(s.picture)
        assertEquals("401 invalid key", s.pictureError)
        scope.cancel()
    }

    @Test fun theSpeechOrderIsPreviewedThenSavedAndTestedWithItsClip() = runBlocking {
        answers["PUT /api/model/gateway/speech"] = MockResponse().setBody("""{"ok":true,"dryRun":true,"after":{"asr":["gw-oa-asr","voice-studio"],"tts":["gw-oa-tts"],"live":[]}}""")
        answers["POST /api/model/gateway/speech/test"] = MockResponse().setBody("""{"ok":true,"role":"tts","ms":640,"text":"Hello from ai-space.","contentType":"audio/mpeg","audio":"SUQzBA=="}""")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        val order = s.draft!!
        s.edit(order.with(SpeechRole.Asr, Gateway.moved(order.asr, 0, 1)))
        assertTrue(s.speechChanged)
        var waited = 0
        while (s.after == null && waited++ < 100) delay(20)
        assertEquals(listOf("gw-oa-asr", "voice-studio"), s.after?.asr)
        val dry = sent("PUT /api/model/gateway/speech")
        assertTrue(dry.getBoolean("dryRun"))
        assertEquals("oa", dry.getJSONArray("asr").getJSONObject(0).getString("gateway"))
        // An incomplete order is not previewed.
        val before = requests.size
        s.edit(order.with(SpeechRole.Asr, listOf(SpeechItem.Via("oa", ""))))
        delay(400)
        assertEquals(before, requests.size)
        assertNull(s.after)
        // Back to the saved order: nothing to save.
        s.cancelSpeech()
        assertFalse(s.speechChanged)

        s.edit(order.with(SpeechRole.Tts, listOf(SpeechItem.Via("oa", "tts-1", "alloy"))))
        answers["PUT /api/model/gateway/speech"] = MockResponse().setBody("""{"ok":true,"after":{"asr":[],"tts":[],"live":[]},"applied":true,"created":false}""")
        assertTrue(s.saveSpeech())
        val saved = requests.last { it.first == "PUT /api/model/gateway/speech" }.second
        assertFalse(JSONObject(saved).has("dryRun"))
        assertEquals("alloy", JSONObject(saved).getJSONArray("tts").getJSONObject(0).getString("voice"))
        assertEquals(GatewayStore.Card.Speech, s.where)

        s.testSpeech(SpeechRole.Tts, gateway = "oa")
        assertEquals("SUQzBA==", s.clip?.audio)
        assertEquals("audio/mpeg", s.clip?.type)
        answers["POST /api/model/gateway/speech/test"] = MockResponse().setBody("""{"ok":true,"role":"asr","ms":300,"text":"Hello from ai-space."}""")
        s.testSpeech(SpeechRole.Asr, custom = "voice-studio")
        val asr = sent("POST /api/model/gateway/speech/test")
        assertEquals("voice-studio", asr.getString("speech"))
        assertEquals("SUQzBA==", asr.getString("audio"))
        assertEquals("Hello from ai-space.", s.heard?.text)
        answers["POST /api/model/gateway/speech/test"] = MockResponse().setBody("""{"ok":true,"role":"tts","ms":20,"failed":true,"error":"402 out of credit"}""")
        s.testSpeech(SpeechRole.Tts, gateway = "mm")
        assertEquals("402 out of credit", s.speechTestError)
        assertNull(s.speechTesting)
        scope.cancel()
    }

    @Test fun magpieIsAddedAsARuntimeAndItsPinsSaved() = runBlocking {
        answers["POST /api/model/runtimes"] = MockResponse().setBody("""{"ok":true,"runtime":"magpie","kind":"claude-code","restart":true}""")
        answers["PUT /api/model/runtimes/models"] = MockResponse().setResponseCode(400).setBody("""{"ok":false,"error":"magpie does not offer x; check again and pick one of its models"}""")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val s = store(scope)
        s.refresh()
        assertTrue(s.addMagpie(s.magpie!!.suggested))
        assertEquals(JSONObject("""{"kind":"magpie","models":{"basic":"fast"}}""").toMap(), sent("POST /api/model/runtimes").toMap())
        assertFalse(s.saveMagpie("magpie", mapOf("basic" to "x")))
        assertEquals(GatewayStore.Card.Magpie, s.where)
        assertEquals("magpie does not offer x; check again and pick one of its models (HTTP 400)", s.saveError)
        assertEquals("magpie", sent("PUT /api/model/runtimes/models").getString("runtime"))
        scope.cancel()
    }

    /** No property of the store holds the key, nor does anything it shows. */
    private fun assertNoKey(s: GatewayStore, key: String) {
        var c: Class<*>? = s.javaClass
        while (c != null && c != Any::class.java) {
            for (f in c.declaredFields) {
                f.isAccessible = true
                val v = f.get(s)
                assertFalse("${f.name} holds the key", v?.toString()?.contains(key) == true)
            }
            c = c.superclass
        }
    }
}
