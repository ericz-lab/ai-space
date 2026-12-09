package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** Settings → Gateway's shapes and rules (the cases of src/web/GatewaySettings.test.tsx that are not layout). */
class GatewayTests {
    companion object {
        const val DS = """{"name":"ds","preset":"deepseek","label":"DeepSeek","messages":"https://api.deepseek.com/anthropic","auth":"bearer",
            "key":{"state":"workspace","last4":"abcd","page":true,"variable":"SPACE_GATEWAY_DS_KEY"},"disabled":false,
            "models":["deepseek-v4-pro","x-tts"],"kinds":{"deepseek-v4-pro":"text","x-tts":"tts"},"kindSet":[],
            "serves":{"text":true,"asr":"its transcription is /v1/tools/asr","tts":"its speech is /v1/tools/tts","image":"the vendor documents none"},
            "usedBy":{"groups":["fast"],"tiers":["advanced"],"emptied":[]},
            "prices":{"deepseek-v4-pro":{"input":1.32,"output":3.96,"cacheRead":0.044,"source":"models.dev deepseek"},"x-tts":null}}"""
        const val MINIMAX = """{"name":"minimax","label":"MiniMax","messages":"https://api.minimax.io/anthropic","auth":"bearer","hasList":true,"defaults":["MiniMax-M3"],
            "sites":{"intl":{"messages":"https://api.minimax.io/anthropic"},"cn":{"messages":"https://api.minimaxi.com/anthropic"}},
            "openaiOffer":{"intl":"https://api.minimax.io/v1","cn":"https://api.minimaxi.com/v1","note":"pictures only","source":"https://platform.minimax.io/docs"}}"""
        const val INFO = """{"ok":true,"file":"/w/gateway.yaml","exists":true,"answers":true,"providers":[$DS],
            "groups":{"fast":["ds/deepseek-v4-pro","glm/b"]},"tiers":{"basic":"fast","advanced":"ds/deepseek-v4-pro","image":"oa/old"},
            "models":["fast","ds/deepseek-v4-pro","glm/b","oa/gpt-image-1"],"imageModels":["oa/gpt-image-1"],"textModels":["fast","ds/deepseek-v4-pro","glm/b"],
            "asrModels":[],"ttsModels":[],"presets":[$MINIMAX],"runtimes":[{"runtime":"gw","kind":"claude-code","models":{},"loaded":false}],"offer":{"claude":true},
            "pricing":{"file":"/w/p.yaml","modelWatch":{"syncedAt":"2026-12-01T10:20:30.000Z","needsRate":true,"sources":[{"id":"a","name":"ark","site":"x","currency":"CNY","skipped":{"per-call":2}}]}}}"""
        const val SPEECH = """{"ok":true,"file":"/w/providers.yaml","exists":true,"source":"file",
            "custom":[{"name":"voice-studio","kind":"voice-studio","serves":{"asr":true,"tts":true,"live":true},"machine":"","located":true,"testable":true}],
            "order":{"asr":[{"provider":"voice-studio"},{"gateway":"oa","model":"whisper-1"}],"tts":[{"gateway":"oa","model":"tts-1","voice":"nova"}]},
            "live":["voice-studio"],
            "providers":[{"name":"oa","label":"OpenAI","serves":{"asr":true,"tts":true,"image":true},"asrModels":["whisper-1"],"ttsModels":["tts-1","tts-2"],"imageModels":["gpt-image-1"],"voices":{"tts-1":["alloy","nova"],"tts-2":["echo"]}},
                         {"name":"mm","label":"MiniMax","serves":{"asr":true,"tts":true,"image":"no openai base"},"asrModels":["asr-1.0"],"ttsModels":["speech-2.8-hd"],"imageModels":[],"voices":{"speech-2.8-hd":["English_Graceful_Lady"]},"voicesOpen":true},
                         {"name":"off","label":"Off","off":"no key","serves":{"asr":true,"tts":true,"image":true},"asrModels":["a"],"ttsModels":["t"],"imageModels":[],"voices":{}}]}"""
    }

    private val info = Hub.decode(INFO, GatewayInfo)
    private val ds = info.providers.single()
    private val preset = info.presets.single()
    private val speech = Hub.decode(SPEECH, SpeechInfo)

    @Test fun readsTheSectionWithKeysOnlyAsTheirStateAndLastFour() {
        assertTrue(info.exists && info.answers && info.editable)
        assertEquals("workspace", ds.key.state)
        assertEquals("…abcd", Gateway.last4(ds.key))
        assertEquals(setOf(GatewayKind.Text), ds.can)
        assertEquals("its speech is /v1/tools/tts", ds.why[GatewayKind.Tts])
        assertEquals(listOf("fast"), ds.usedByGroups)
        assertEquals(listOf("advanced"), ds.usedByTiers)
        assertEquals(listOf("ds/deepseek-v4-pro", "glm/b"), info.groups["fast"])
        // The old picture tier is read, and only shown as ignored.
        assertEquals("oa/old", info.tiers["image"])
        assertEquals(listOf("gw"), info.runtimes.map { it.runtime })
        assertFalse(info.runtimes.single().loaded)
        assertEquals(listOf("per-call"), info.watch?.skipped)
        assertTrue(info.watch?.needsRate == true)
        // A file the page cannot edit, or a space with no gateway: nothing is changed here.
        assertFalse(info.copy(readOnly = "one line").editable)
        assertFalse(info.copy(unavailable = "not on loopback").editable)
    }

    @Test fun aProvidersStateBasesAndModels() {
        assertEquals(Gateway.State.On, Gateway.state(ds))
        assertEquals(Gateway.State.TurnedOff, Gateway.state(ds.copy(disabled = true, off = "turned off")))
        assertEquals(Gateway.State.Off("no key"), Gateway.state(ds.copy(off = "no key")))
        assertEquals(Gateway.State.Resting("quota", "2026-12-08T10:10:00Z"), Gateway.state(ds.copy(restingUntil = "2026-12-08T10:10:00Z", restingKind = "quota")))
        assertEquals("messages https://api.deepseek.com/anthropic", Gateway.bases(ds.messages, ds.openai))
        assertEquals("deepseek-v4-pro, x-tts (text to speech)", Gateway.modelSummary(ds) { if (it == GatewayKind.Tts) "text to speech" else it.wire })
        val many = ds.copy(models = (1..8).map { "m$it" }, kinds = emptyMap())
        assertEquals("m1, m2, m3, m4, m5, m6, …", Gateway.modelSummary(many) { it.wire })
        // A key from the environment is not replaced here, and removing never deletes it.
        val env = ds.copy(key = GatewayKey("environment", "wxyz", false, "DEEPSEEK_API_KEY"))
        assertFalse(Gateway.canReplaceKey(env))
        assertFalse(Gateway.deletesKeyByDefault(env))
        assertTrue(Gateway.deletesKeyByDefault(ds))
        assertFalse(Gateway.deletesKeyByDefault(ds.copy(key = GatewayKey("workspace", null, false, "MY_KEY"))))
    }

    @Test fun backInIsCountedAsThePanelCountsIt() {
        val now = Instant.parse("2026-12-08T10:00:00Z")
        assertEquals("in 10 min", Gateway.untilTime("2026-12-08T10:10:00Z", now, "en"))
        assertEquals("now", Gateway.untilTime("2026-12-08T10:00:10Z", now, "en"))
        assertEquals("in 3 h", Gateway.untilTime("2026-12-08T13:00:00Z", now, "en"))
        assertEquals("2 天后", Gateway.untilTime("2026-12-10T10:00:00Z", now, "zh"))
    }

    @Test fun addingAPresetNeedsAFreeNameAndAKeyACustomOneABase() {
        assertEquals("zai-2", Gateway.freeName("zai", listOf("zai")))
        assertEquals("zai-3", Gateway.freeName("zai", listOf("zai", "zai-2")))
        val add = Gateway.NewProvider(preset, "minimax", models = preset.defaults)
        assertTrue(add.ready(emptyList(), hasKey = true))
        assertFalse(add.ready(emptyList(), hasKey = false))
        assertFalse(add.ready(listOf("minimax"), hasKey = true))
        assertFalse(add.copy(name = "Bad Name").ready(emptyList(), hasKey = true))
        val custom = Gateway.NewProvider(null, "local")
        assertFalse(custom.ready(emptyList(), hasKey = false))
        assertTrue(custom.copy(openai = "http://127.0.0.1:8000/v1").ready(emptyList(), hasKey = false))

        val body = add.copy(models = listOf("MiniMax-M3", "speech-2.8-hd"), kinds = mapOf("speech-2.8-hd" to GatewayKind.Tts, "gone" to GatewayKind.Asr)).addBody(" sk-secret ")
        assertEquals("minimax", body.getString("preset"))
        assertEquals("minimax", body.getString("name"))
        assertEquals("sk-secret", body.getString("key"))
        assertFalse(body.has("auth"))
        assertEquals(listOf("MiniMax-M3", "speech-2.8-hd"), (0 until body.getJSONArray("models").length()).map { body.getJSONArray("models").getString(it) })
        // Kinds of the chosen models only.
        assertJson("""{"speech-2.8-hd":"tts"}""", body.getJSONObject("kinds"))
        // No key typed: none sent; a custom one names its key header.
        val bare = custom.copy(openai = " http://127.0.0.1:8000/v1 ", auth = "x-api-key").addBody("  ")
        assertFalse(bare.has("key"))
        assertFalse(bare.has("preset"))
        assertEquals("x-api-key", bare.getString("auth"))
        assertEquals("http://127.0.0.1:8000/v1", bare.getString("openai"))
        // The list asks with the same bases and key; a provider in the file by name.
        assertJson("""{"preset":"minimax","key":"k"}""", add.target("k"))
        assertJson("""{"provider":"ds"}""", Gateway.modelsBody("ds"))
    }

    @Test fun aVendorWithTwoSitesAndTheBaseItsPresetLeavesOut() {
        val sites = preset.sites
        assertEquals(GatewaySite.Intl, Gateway.siteOf(sites, preset.messages))
        assertEquals(GatewaySite.Cn, Gateway.siteOf(sites, "https://api.minimaxi.com/anthropic/"))
        assertNull(Gateway.siteOf(sites, "https://elsewhere/anthropic"))
        assertNull(Gateway.siteOf(null, preset.messages))
        // The preset's own site needs no override; the other one is written as the base.
        assertEquals("", Gateway.siteBase(preset, GatewaySite.Intl))
        assertEquals("https://api.minimaxi.com/anthropic", Gateway.siteBase(preset, GatewaySite.Cn))
        // Offered for the provider's site, and not once it is the current base.
        assertEquals("https://api.minimaxi.com/v1", Gateway.offerBase(preset, GatewaySite.Cn, ""))
        assertEquals("https://api.minimax.io/v1", Gateway.offerBase(preset, GatewaySite.Intl, ""))
        assertNull(Gateway.offerBase(preset, GatewaySite.Cn, "https://api.minimaxi.com/v1"))
        assertNull(Gateway.offerBase(preset.copy(openai = "https://x/v1"), GatewaySite.Cn, ""))
        // Only a China base: used whatever the site, and said to be on the other site.
        val zhipu = Hub.decode(
            """{"name":"zhipu","label":"Zhipu","messages":"https://open.bigmodel.cn/api/anthropic","auth":"bearer","hasList":false,"defaults":[],
                "openaiOffer":{"cn":"https://open.bigmodel.cn/api/paas/v4","note":"speech and pictures","source":"https://docs.z.ai/devpack/faq"}}""",
            GatewayPreset,
        )
        assertEquals("https://open.bigmodel.cn/api/paas/v4", Gateway.offerBase(zhipu, null, ""))
        assertEquals("https://open.bigmodel.cn/api/paas/v4", Gateway.offerBase(zhipu, GatewaySite.Intl, ""))
        assertTrue(Gateway.offerElsewhere(zhipu, GatewaySite.Intl))
        assertFalse(Gateway.offerElsewhere(zhipu, null))
        assertTrue("zhipu" in Gateway.OFFER_NOTES)
        assertJson("""{"openai":"https://api.minimaxi.com/v1"}""", Gateway.openaiBody("https://api.minimaxi.com/v1"))
    }

    @Test fun editingSendsTheModelsTheirKindsAndOnlyTheBasesThatChanged() {
        val same = Gateway.editBody(ds, listOf("deepseek-v4-pro"), ds.kinds, ds.messages!!, "")
        assertFalse(same.has("messages"))
        assertFalse(same.has("openai"))
        assertJson("""{"deepseek-v4-pro":"text"}""", same.getJSONObject("kinds"))
        val moved = Gateway.editBody(ds, ds.models, ds.kinds, "", " https://api.deepseek.com/v1 ")
        assertEquals("", moved.getString("messages"))
        assertEquals("https://api.deepseek.com/v1", moved.getString("openai"))
        assertJson("""{"disabled":true}""", Gateway.toggleBody(ds))
        assertJson("""{"disabled":false}""", Gateway.toggleBody(ds.copy(disabled = true)))
        assertJson("""{"key":"new"}""", Gateway.keyBody(" new "))
        assertEquals("/api/model/gateway/providers/ds?key=delete", Gateway.removePath("ds", true))
        assertEquals("/api/model/gateway/providers/ds?key=keep", Gateway.removePath("ds", false))
        assertEquals("/api/model/gateway/providers/ds/key", Gateway.keyPath("ds"))
        assertEquals("/api/model/gateway/providers/ds/test", Gateway.testPath("ds"))
    }

    @Test fun theModelChooserTicksTypesAndMarksKinds() {
        assertEquals(listOf("a/b-1", "glm-5.4", "x@y"), Gateway.typedIds(" a/b-1, glm-5.4  x@y,,-bad ü"))
        assertEquals(listOf("a", "b"), Gateway.toggle(listOf("a"), "b"))
        assertEquals(listOf("b"), Gateway.toggle(listOf("a", "b"), "a"))
        assertEquals(listOf("v1", "v2", "typed"), Gateway.allModels(listOf("v1", "v2"), listOf("v2", "typed")))
        // A kind's chip moves text → speech to text → text to speech → pictures → text.
        assertEquals(listOf(GatewayKind.Asr, GatewayKind.Tts, GatewayKind.Image, GatewayKind.Text), GatewayKind.entries.map { it.next })
        // What the vendor's list says, unless the owner already set it.
        assertEquals(
            mapOf("whisper-1" to GatewayKind.Asr, "chat" to GatewayKind.Image),
            Gateway.mergeKinds(mapOf("whisper-1" to GatewayKind.Asr, "chat" to GatewayKind.Text), mapOf("chat" to GatewayKind.Image)),
        )
        val list = Hub.decode("""{"ok":true,"source":"defaults","models":["glm-5.4"],"defaults":["glm-5.4"],"kinds":{},"error":"401 unauthorized"}""", GatewayModelList)
        assertFalse(list.fromVendor)
        assertEquals("401 unauthorized", list.error)
    }

    @Test fun pricesEachModelsFiguresAndThoseWithout() {
        val words = object : Gateway.PriceWords {
            override fun perImage(v: String) = "$v per picture"
            override fun perMinute(v: String) = "$v per minute"
            override fun perMillionChars(v: String) = "$v per million characters"
        }
        val (priced, unpriced) = Gateway.priced(ds)
        assertEquals("deepseek-v4-pro", priced.single().first)
        assertEquals("$1.32 / $3.96", Gateway.figures(priced.single().second, "$", words))
        assertEquals("$0.044", Gateway.money(priced.single().second.cacheRead!!))
        assertEquals(listOf("x-tts"), unpriced)
        assertEquals("$0.0060 per minute", Gateway.figures(GatewayPrice(perMinute = 0.006), "$", words))
        assertEquals("$5 / $40, $0.04 per picture", Gateway.figures(GatewayPrice(input = 5.0, output = 40.0, perImage = 0.04), "$", words))
        assertEquals("¥0.8", Gateway.money(0.8, "¥"))
        assertEquals("$0", Gateway.money(0.0))
        assertEquals("$12.3457", Gateway.money(12.345678))
        assertEquals("2026-12-01 10:20 UTC", Gateway.utc("2026-12-01T10:20:30.000Z"))
        // With no prices sent, every model is unpriced.
        assertEquals(ds.models, Gateway.priced(ds.copy(prices = null)).second)
    }

    @Test fun groupsTheirOrderWhatTheyTakeAndWhenTheyCanBeSaved() {
        assertEquals(listOf("ds/deepseek-v4-pro", "glm/b", "oa/gpt-image-1"), Gateway.groupCandidates(info))
        assertEquals(listOf("b", "a", "c"), Gateway.moved(listOf("a", "b", "c"), 1, -1))
        assertEquals(listOf("a", "c", "b"), Gateway.moved(listOf("a", "b", "c"), 1, 1))
        assertEquals(listOf("a", "b"), Gateway.moved(listOf("a", "b"), 0, -1))
        // A tier uses it: it cannot be removed here.
        assertTrue(Gateway.groupInUse("fast", info.tiers))
        assertFalse(Gateway.groupInUse("slow", info.tiers))
        assertTrue(Gateway.newGroupOk("slow", info.groups))
        assertFalse(Gateway.newGroupOk("fast", info.groups))
        assertFalse(Gateway.newGroupOk("Fast", info.groups))
        assertTrue(Gateway.groupsHaveEmpty(info.groups + ("new" to emptyList())))
        assertJson("""{"groups":{"fast":["glm/b"]}}""", Gateway.groupsBody(mapOf("fast" to listOf("glm/b"))))
    }

    @Test fun tiersPickFromTheTextModelsGroupsFirstAndSaveTheFourOnly() {
        val list = Gateway.textPickList(info)
        assertEquals(listOf("fast"), list.groupChoices)
        assertEquals(listOf("ds/deepseek-v4-pro", "glm/b"), list.modelChoices)
        assertTrue(list.stale("ds/gone"))
        assertFalse(list.stale("glm/b"))
        assertFalse(list.copy(running = false).stale("ds/gone"))
        val start = info.tiers
        assertFalse(Gateway.tiersChanged(start, start))
        val picked = start + ("junior" to "glm/b") - "advanced"
        assertTrue(Gateway.tiersChanged(picked, start))
        // The picture tier is never sent; a cleared tier is left out.
        assertJson("""{"tiers":{"basic":"fast","junior":"glm/b"}}""", Gateway.tiersBody(picked))
        assertFalse(Gateway.tiersSavable(start, start, list, mustChange = true, needOne = false, typed = true))
        assertTrue(Gateway.tiersSavable(picked, start, list.copy(running = false), mustChange = true, needOne = false, typed = true))
        // magpie: nothing can be picked while it does not answer, and its API runtime needs a tier.
        assertFalse(Gateway.tiersSavable(picked, start, list.copy(running = false), mustChange = false, needOne = false, typed = false))
        assertFalse(Gateway.tiersSavable(emptyMap(), emptyMap(), list, mustChange = false, needOne = true, typed = false))
        assertJson("""{"kind":"magpie","models":{"basic":"fast"}}""", Gateway.magpieAddBody(mapOf("basic" to "fast")))
        val save = Gateway.magpieSaveBody("magpie", mapOf("basic" to "glm"))
        assertEquals("magpie", save.getString("runtime"))
        assertEquals("", save.getJSONObject("models").getString("advanced"))
        assertEquals("glm", save.getJSONObject("models").getString("basic"))
    }

    @Test fun claudeCodeThroughTheGatewayIsOfferedOnce() {
        assertFalse(Gateway.offersClaude(info))
        assertTrue(Gateway.offersClaude(info.copy(runtimes = emptyList())))
        assertFalse(Gateway.offersClaude(info.copy(runtimes = emptyList(), offerClaude = false)))
        assertJson("""{"kind":"claude-code"}""", Gateway.runtimeBody())
    }

    @Test fun magpiesRowAbsentDownUpOrUsed() {
        fun m(json: String) = MagpieInfo.inInventory("""{"ok":true,"machines":[],"magpie":$json}""")!!
        assertEquals(MagpieInfo.State.Absent, m("""{"url":"http://127.0.0.1:8080","running":false,"models":[],"groups":[],"configured":false,"runtimes":[],"pins":[],"suggested":{},"adds":"claude-code"}""").state)
        assertEquals(MagpieInfo.State.Down, m("""{"bin":"/usr/bin/magpie","url":"u","running":false,"models":[],"groups":[],"runtimes":[],"pins":[],"suggested":{}}""").state)
        assertEquals(MagpieInfo.State.NoModels, m("""{"bin":"b","url":"u","running":true,"models":[],"groups":[],"pins":[]}""").state)
        val up = m("""{"bin":"b","url":"u","running":true,"models":["glm","fast"],"groups":["fast"],"pins":[],"suggested":{"basic":"fast"},"adds":"anthropic-api"}""")
        assertEquals(MagpieInfo.State.Up, up.state)
        assertEquals(mapOf("basic" to "fast"), up.suggested)
        assertEquals(listOf("fast"), up.pickList.groupChoices)
        val used = m("""{"url":"u","running":true,"models":["glm"],"groups":[],"runtimes":["magpie"],"pins":[{"runtime":"magpie","kind":"claude-code","models":{"basic":"glm"},"loaded":true}]}""")
        assertEquals(MagpieInfo.State.Used, used.state)
        assertEquals(mapOf("basic" to "glm"), used.pins.single().models)
        assertNull(MagpieInfo.inInventory("""{"ok":true,"machines":[]}"""))
    }

    @Test fun theCliPageNamesTheRuntimesThroughAGateway() {
        assertEquals(
            listOf("claude-gw", "magpie"),
            Gateway.through("""{"ok":true,"machines":[],"gatewayRuntimes":["claude-gw"],"magpie":{"url":"u","running":true,"runtimes":["magpie"],"pins":[]}}"""),
        )
        assertEquals(emptyList<String>(), Gateway.through("""{"ok":true,"machines":[]}"""))
        assertEquals(emptyList<String>(), Gateway.through("not json"))
    }

    @Test fun picturesAddAModelAndTestTheOnePicked() {
        val body = Gateway.imageModelBody(ds, "MiniMax-H3-Image")
        assertEquals(3, body.getJSONArray("models").length())
        assertJson("""{"MiniMax-H3-Image":"image"}""", body.getJSONObject("kinds"))
        assertEquals("a", Gateway.imagePick(listOf("a", "b"), null))
        assertEquals("b", Gateway.imagePick(listOf("a", "b"), "b"))
        assertEquals("a", Gateway.imagePick(listOf("a", "b"), "gone"))
        assertEquals("", Gateway.imagePick(emptyList(), "gone"))
        assertJson("""{"model":"oa/gpt-image-1"}""", Gateway.imageTestBody("oa/gpt-image-1"))
        val p = Hub.decode("""{"name":"oa","models":["gpt-image-1","dall-e-3","chat"],"kinds":{"gpt-image-1":"image","dall-e-3":"image"},"serves":{"text":true,"image":true},"imageOffer":["gpt-image-2"]}""", GatewayProvider)
        assertEquals(2, p.imageCount)
        assertTrue(GatewayKind.Image in p.can)
        // A kind the Space leaves out cannot.
        assertFalse(GatewayKind.Asr in p.can)
        assertEquals(listOf("gpt-image-2"), p.imageOffer)
    }

    @Test fun theSpeechGroupOrdersWhatCanJoinThemAndTheirBodies() {
        assertEquals(listOf(SpeechItem.Own("voice-studio"), SpeechItem.Via("oa", "whisper-1")), speech.order.asr)
        assertEquals(listOf("voice-studio"), speech.live)
        assertTrue(speech.custom.single().live)
        // Off providers are not offered.
        assertEquals(listOf("oa", "mm"), Gateway.speechProviders(speech).map { it.name })
        // ASR: voice-studio and oa are in it; mm can join with its first model. TTS: voice-studio and mm.
        assertEquals(listOf("g:mm"), Gateway.addable(speech, speech.order, SpeechRole.Asr).map { it.key })
        val tts = Gateway.addable(speech, speech.order, SpeechRole.Tts)
        assertEquals(listOf("p:voice-studio", "g:mm"), tts.map { it.key })
        assertEquals(SpeechItem.Via("mm", "speech-2.8-hd", "English_Graceful_Lady"), tts[1].item)
        // A gateway item without a model is not complete; a new TTS model takes its first voice.
        assertFalse(Gateway.complete(speech.order.with(SpeechRole.Asr, listOf(SpeechItem.Via("oa", "")))))
        assertTrue(Gateway.complete(speech.order))
        val patched = Gateway.patch(speech, speech.order, SpeechRole.Tts, 0, model = "tts-2")
        assertEquals(SpeechItem.Via("oa", "tts-2", "echo"), patched.tts[0])
        assertEquals(SpeechItem.Via("oa", "tts-1", "my-voice"), Gateway.patch(speech, speech.order, SpeechRole.Tts, 0, voice = "my-voice").tts[0])
        assertEquals(listOf(SpeechItem.Via("oa", "whisper-1"), SpeechItem.Own("voice-studio")), Gateway.moved(speech.order.asr, 0, 1))

        val body = Gateway.speechBody(speech.order, dryRun = true)
        assertEquals(true, body.getBoolean("dryRun"))
        assertJsonArray("""[{"provider":"voice-studio"},{"gateway":"oa","model":"whisper-1"}]""", body.getJSONArray("asr"))
        assertJson("""{"gateway":"oa","model":"tts-1","voice":"nova"}""", body.getJSONArray("tts").getJSONObject(0))
        assertFalse(Gateway.speechBody(speech.order).has("dryRun"))
        val chains = Hub.decode("""{"ok":true,"dryRun":true,"after":{"asr":["voice-studio","gw-oa-asr"],"tts":[],"live":[]}}""", SpeechChains)
        assertEquals(listOf("voice-studio", "gw-oa-asr"), chains.asr)
    }

    @Test fun aSpeechTestNamesTheModelAndVoiceOfItsOrderAndSendsTheClipToTranscribe() {
        val tts = Gateway.speechTestBody(SpeechRole.Tts, speech, speech.order, null, "oa", null)!!
        assertJson("""{"role":"tts","provider":"oa","model":"tts-1","voice":"nova"}""", tts)
        // Not in the order: its first model and documented voice.
        val mm = Gateway.speechTestBody(SpeechRole.Tts, speech, speech.order, null, "mm", null)!!
        assertEquals("speech-2.8-hd", mm.getString("model"))
        assertEquals("English_Graceful_Lady", mm.getString("voice"))
        val asr = Gateway.speechTestBody(SpeechRole.Asr, speech, speech.order, null, "oa", "UklGRg==")!!
        assertEquals("whisper-1", asr.getString("model"))
        assertEquals("UklGRg==", asr.getString("audio"))
        assertFalse(asr.has("voice"))
        val own = Gateway.speechTestBody(SpeechRole.Tts, speech, speech.order, "voice-studio", null, "clip")!!
        assertJson("""{"role":"tts","speech":"voice-studio"}""", own)
        assertNull(Gateway.speechTestBody(SpeechRole.Tts, speech, speech.order, null, "gone", null))
        val picture = Hub.decode("""{"ok":true,"ms":900,"type":"image/png","image":"iVBO","served":"oa/gpt-image-1"}""", MediaTest)
        assertEquals("iVBO", picture.data)
        assertEquals("image/png", picture.type)
        val failed = Hub.decode("""{"ok":true,"ms":12,"failed":true,"error":"401 invalid key"}""", MediaTest)
        assertTrue(failed.failed)
    }

    private fun assertJson(expected: String, actual: JSONObject) = assertEquals(JSONObject(expected).toMap(), actual.toMap())
    private fun assertJsonArray(expected: String, actual: JSONArray) = assertEquals(JSONArray(expected).toList(), actual.toList())
}
