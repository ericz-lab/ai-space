import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// Settings → Gateway: the section's shapes and rules (GatewayModels) and its stores against scripted answers.
@MainActor
struct GatewayTests {
    static let gateway = #"""
    {"file":"/w/gateway.yaml","exists":true,"answers":true,"problem":null,
     "providers":[
       {"name":"ds","preset":"deepseek","label":"DeepSeek","messages":"https://api.deepseek.com/anthropic","key":{"state":"workspace","last4":"abcd","page":true,"variable":"SPACE_GATEWAY_DS_KEY"},
        "models":["deepseek-chat","deepseek-reasoner"],"prices":{"deepseek-chat":{"input":0.27,"output":1.1},"deepseek-reasoner":null},
        "serves":{"text":true,"asr":"no transcription","tts":"no speech","image":"no OpenAI-style base"},"usedBy":{"groups":["cheap"],"tiers":["basic"]}},
       {"name":"zp","preset":"zhipu","label":"Zhipu","messages":"https://open.bigmodel.cn/api/anthropic","openai":"https://open.bigmodel.cn/api/paas/v4","key":{"state":"environment","last4":"9xyz","variable":"ZP_KEY"},
        "disabled":true,"models":["glm-4.6","cogview-4"],"kinds":{"cogview-4":"image"},"imageOffer":["cogview-3-flash"],
        "serves":{"text":true,"asr":true,"tts":true,"image":true},"resting":{"until":"2026-12-08T10:00:00Z","kind":"credit"}},
       {"name":"broken"}
     ],
     "groups":{"cheap":["ds/deepseek-chat","zp/glm-4.6"]},
     "tiers":{"basic":"cheap","advanced":null,"image":"zp/cogview-4"},
     "models":["cheap","ds/deepseek-chat","ds/deepseek-reasoner","zp/glm-4.6","zp/cogview-4"],
     "textModels":["cheap","ds/deepseek-chat","ds/deepseek-reasoner","zp/glm-4.6"],"imageModels":["zp/cogview-4"],
     "presets":[
       {"name":"deepseek","label":"DeepSeek","messages":"https://api.deepseek.com/anthropic","defaults":["deepseek-chat"],"hasList":true},
       {"name":"zhipu","label":"Zhipu","messages":"https://open.bigmodel.cn/api/anthropic","defaults":["glm-4.6"],
        "sites":{"intl":{"messages":"https://api.z.ai/api/anthropic"},"cn":{"messages":"https://open.bigmodel.cn/api/anthropic"}},
        "openaiOffer":{"cn":"https://open.bigmodel.cn/api/paas/v4","intl":"https://api.z.ai/api/paas/v4","note":"n","source":"https://docs.example"}}
     ],
     "runtimes":[{"runtime":"gw","kind":"claude-code","models":{"basic":"cheap"},"loaded":false}],
     "offer":{"claude":true},
     "pricing":{"modelWatch":{"syncedAt":"2026-12-01T08:30:00Z","needsRate":true}}}
    """#

    @Test func testsWaitLongerThanTheSessionsSilence() {
        #expect(GatewayTimeouts.of("/api/model/gateway/image/test") == 150)
        #expect(GatewayTimeouts.of("/api/model/gateway/speech/test") == 150)
        #expect(GatewayTimeouts.of("/api/model/gateway/providers/ds/test") == 150)
        #expect(GatewayTimeouts.of("/api/model/gateway/providers/ds?key=keep") == nil)
        #expect(GatewayTimeouts.of("/api/model/gateway/tiers") == nil)
    }

    @Test func decodesTheSectionAndSkipsABrokenProvider() throws {
        let g = try Hub.decode(GatewayInfo.self, from: Data(Self.gateway.utf8))
        #expect(g.providers.map(\.name) == ["ds", "zp"])
        #expect(g.tiers == ["basic": "cheap", "image": "zp/cogview-4"])
        #expect(g.editable)
        #expect(g.groupNames == ["cheap"])
        #expect(g.preset("zhipu")?.sites?["intl"]?.messages == "https://api.z.ai/api/anthropic")
        #expect(g.runtimes.first?.loaded == false)
        let ds = g.providers[0]
        #expect(ds.serves(.text) == .yes)
        #expect(ds.serves(.image)?.reason == "no OpenAI-style base")
        #expect(g.providers[1].kind(of: "cogview-4") == .image)
        #expect(g.providers[1].kind(of: "glm-4.6") == .text)
    }

    @Test func readOnlyOrUnavailableIsNotEditable() throws {
        let g = try Hub.decode(GatewayInfo.self, from: Data(#"{"file":"f","exists":true,"readOnly":"not yaml","text":"x: [","answers":false}"#.utf8))
        #expect(!g.editable)
        #expect(g.text == "x: [")
    }

    @Test func stateKeyAndModelLines() throws {
        let g = try Hub.decode(GatewayInfo.self, from: Data(Self.gateway.utf8))
        let ds = g.providers[0], zp = g.providers[1]
        #expect(GatewayRules.state(ds, until: { $0 }) == "On")
        #expect(GatewayRules.tone(ds) == .ok)
        #expect(GatewayRules.state(zp, until: { _ in "10:00" }) == "Turned off")
        var resting = zp
        resting.disabled = nil
        #expect(GatewayRules.state(resting, until: { _ in "10:00" }) == "Resting (out of credit), back 10:00")
        #expect(GatewayRules.tone(resting) == .neutral)
        #expect(GatewayRules.keyText(ds) == "Key set …abcd")
        #expect(GatewayRules.keyText(zp) == "Key set by the environment (ZP_KEY) …9xyz; change it there")
        #expect(GatewayRules.modelsLine(zp) == "2 models: glm-4.6, cogview-4 (pictures)")
        #expect(GatewayRules.bases(zp) == "messages https://open.bigmodel.cn/api/anthropic · openai https://open.bigmodel.cn/api/paas/v4")
        let prices = GatewayRules.priceLines(ds)
        #expect(prices.first == "deepseek-chat $0.27 / $1.1")
        #expect(prices.contains { $0.hasPrefix("No price: deepseek-reasoner") })
    }

    @Test func sitesNamesAndTypedModels() {
        let sites = ["intl": GatewayPreset.Site(messages: "https://a/x"), "cn": GatewayPreset.Site(messages: "https://b/x")]
        #expect(GatewayRules.siteOf(sites, "https://b/x/") == "cn")
        #expect(GatewayRules.siteOf(sites, "https://c") == nil)
        #expect(GatewayRules.freeName("ds", taken: ["ds", "ds-2"]) == "ds-3")
        #expect(GatewayRules.validName("my-gw", taken: []))
        #expect(!GatewayRules.validName("My", taken: []))
        #expect(!GatewayRules.validName("ds", taken: ["ds"]))
        #expect(GatewayRules.typedModels("a-1, b/c  ,,  -bad x@y") == ["a-1", "b/c", "x@y"])
        #expect(GatewayKind.text.next == .asr && GatewayKind.image.next == .text)
    }

    @Test func offerBaseFollowsTheSite() {
        let offer = GatewayPreset.Offer(intl: nil, cn: "https://cn/v4", note: "n", source: "s")
        #expect(GatewayRules.offerBase(offer, site: "cn", current: "")?.base == "https://cn/v4")
        #expect(GatewayRules.offerBase(offer, site: "intl", current: "")?.elsewhere == true)
        #expect(GatewayRules.offerBase(offer, site: "cn", current: "https://cn/v4") == nil)
    }

    @Test func addProviderDraftBodies() throws {
        let g = try Hub.decode(GatewayInfo.self, from: Data(Self.gateway.utf8))
        var d = GatewayProviderDraft(presets: g.presets, taken: ["ds"])
        #expect(d.preset == "deepseek" && d.name == "deepseek" && d.models == ["deepseek-chat"])
        #expect(!d.ready(taken: ["ds"]))
        d.key = " sk-1 "
        #expect(d.ready(taken: ["ds"]))
        d.kinds = ["deepseek-chat": .text, "other": .image]
        let body = d.body
        #expect(body["preset"] as? String == "deepseek")
        #expect(body["key"] as? String == "sk-1")
        #expect(body["kinds"] as? [String: String] == ["deepseek-chat": "text"])
        #expect(body["auth"] == nil)

        d.pick("zhipu", presets: g.presets, taken: [])
        d.pickSite("intl", preset: g.preset("zhipu")!)
        #expect(d.messages == "https://api.z.ai/api/anthropic")
        d.pickSite("cn", preset: g.preset("zhipu")!)
        #expect(d.messages == "")

        d.pick("", presets: g.presets, taken: [])
        #expect(d.isCustom && d.name == "")
        d.name = "local"
        #expect(!d.ready(taken: []))
        d.openai = "http://127.0.0.1:8080/v1"
        #expect(d.ready(taken: []))
        #expect(d.connection["auth"] as? String == "bearer")
        #expect(d.connection["key"] as? String == "sk-1")
    }

    @Test func editDraftSendsOnlyChangedBases() throws {
        let g = try Hub.decode(GatewayInfo.self, from: Data(Self.gateway.utf8))
        var d = GatewayEditDraft(g.providers[1])
        #expect(d.kinds == ["cogview-4": .image])
        var body = d.body(for: g.providers[1])
        #expect(body["messages"] == nil && body["openai"] == nil)
        d.openai = ""
        body = d.body(for: g.providers[1])
        #expect(body["openai"] as? String == "")
    }

    @Test func modelChoiceTakesTheVendorsKindsButKeepsTheOwners() {
        var c = GatewayModelChoice(selected: ["x"], kinds: ["a": .tts])
        c.take(GatewayModelList(source: "vendor", models: ["a", "b"], kinds: ["a": "asr", "b": "image"]))
        #expect(c.all == ["a", "b", "x"])
        #expect(c.kind("a") == .tts && c.kind("b") == .image)
        c.toggle("a")
        c.toggle("x")
        #expect(c.selected == ["a"])
        c.addTyped("y z, a")
        #expect(c.selected == ["a", "y", "z"])
        c.cycleKind("y")
        #expect(c.kind("y") == .asr)
        #expect(c.note == "2 models from the vendor. Tick the ones to offer.")
    }

    @Test func groupsDraftRules() {
        var d = GatewayGroupsDraft(["b": ["m1", "m2"], "a": ["m3"]])
        #expect(d.order == ["a", "b"])
        d.move("b", 0, by: 1)
        #expect(d.groups["b"] == ["m2", "m1"])
        d.move("b", 1, by: 1)
        #expect(d.groups["b"] == ["m2", "m1"])
        #expect(!d.canAdd("a") && !d.canAdd("Bad") && d.canAdd("c"))
        d.add("c")
        #expect(d.hasEmpty && d.order == ["a", "b", "c"])
        d.addMember("c", "m1")
        d.addMember("c", "m1")
        #expect(d.groups["c"] == ["m1"] && !d.hasEmpty)
        d.removeMember("b", "m1")
        d.drop("a")
        #expect(d.changed(from: ["b": ["m1", "m2"], "a": ["m3"]]))
        #expect(GatewayGroupsDraft.inUse("cheap", tiers: ["basic": "cheap"]))
    }

    @Test func tierDraftSendsTheFourTiersOnly() {
        var t = GatewayTierDraft(["basic": "cheap", "image": "zp/cogview-4"])
        #expect(!t.changed(from: ["basic": "cheap"]))
        t.set("advanced", " ds/deepseek-reasoner ")
        t.set("basic", "")
        #expect(t.changed(from: ["basic": "cheap"]))
        let body = t.body
        #expect(Set(body.keys) == Set(GatewayRules.tiers))
        #expect(body["advanced"] as? String == "ds/deepseek-reasoner")
        #expect(body["basic"] is NSNull)
        #expect(GatewayTierDraft.stale("gone", offered: ["a"], running: true))
        #expect(!GatewayTierDraft.stale("gone", offered: ["a"], running: false))
    }

    // MARK: Speech

    static let speech = #"""
    {"file":"/w/providers.yaml","exists":true,
     "custom":[{"name":"voice-studio","kind":"speech-server","serves":{"asr":true,"tts":true,"live":false},"machine":"david","testable":true}],
     "order":{"asr":[{"provider":"voice-studio"}],"tts":[{"gateway":"zp","model":"glm-tts","voice":"tongtong"},{"provider":"voice-studio"}]},
     "live":[],
     "providers":[{"name":"zp","label":"Zhipu","serves":{"asr":true,"tts":true},"asrModels":["glm-asr"],"ttsModels":["glm-tts","glm-tts-2"],"voices":{"glm-tts":["tongtong","xiaochen"],"glm-tts-2":["v2"]}},
                  {"name":"ds","serves":{"asr":"no","tts":"no"}}]}
    """#

    @Test func speechOrdersDecodeAndEdit() throws {
        let s = try Hub.decode(GatewaySpeechInfo.self, from: Data(Self.speech.utf8))
        #expect(s.order.asr == [.provider("voice-studio")])
        #expect(s.order.tts.first == .gateway(name: "zp", model: "glm-tts", voice: "tongtong"))
        #expect(s.speechProviders.map(\.name) == ["zp"])
        #expect(s.custom.first?.whereText == "On david")
        var o = s.order
        #expect(s.addable(.asr, to: o).map(\.key) == ["g:zp"])
        o.asr.append(s.addable(.asr, to: o)[0].item)
        #expect(o.asr.last == .gateway(name: "zp", model: "glm-asr", voice: nil))
        o.patch(.tts, 0, model: "glm-tts-2", voices: s.gateway("zp")!.voices)
        #expect(o.tts[0] == .gateway(name: "zp", model: "glm-tts-2", voice: "v2"))
        o.move(.tts, 0, by: 1)
        #expect(o.tts.map(\.name) == ["voice-studio", "zp"])
        o.remove(.asr, at: 0)
        let json = o.json(dryRun: true)
        #expect(json["dryRun"] as? Bool == true)
        #expect((json["asr"] as? [[String: Any]])?.first?["gateway"] as? String == "zp")
        o.patch(.asr, 0, model: "")
        #expect(!o.complete)
    }

    @Test func speechTestBodies() throws {
        let s = try Hub.decode(GatewaySpeechInfo.self, from: Data(Self.speech.utf8))
        let tts = s.testBody(.tts, custom: nil, gateway: "zp", order: s.order, clip: nil)
        #expect(tts?["provider"] as? String == "zp" && tts?["model"] as? String == "glm-tts" && tts?["voice"] as? String == "tongtong")
        #expect(s.testBody(.asr, custom: "voice-studio", gateway: nil, order: s.order, clip: nil) == nil)
        let asr = s.testBody(.asr, custom: "voice-studio", gateway: nil, order: s.order, clip: "QUJD")
        #expect(asr?["speech"] as? String == "voice-studio" && asr?["audio"] as? String == "QUJD")
    }

    // MARK: magpie

    @Test func magpieStates() throws {
        func m(_ json: String) throws -> MagpieInfo { try JSONDecoder().decode(MagpieInfo.self, from: Data(json.utf8)) }
        #expect(try m(#"{"url":"http://127.0.0.1:7000","running":false}"#).state == .absent)
        #expect(try m(#"{"bin":"/b","url":"u","running":false}"#).state == .down)
        #expect(try m(#"{"url":"u","running":true,"models":[]}"#).state == .noModels)
        #expect(try m(#"{"url":"u","running":true,"models":["a"],"suggested":{"basic":"a","advanced":null}}"#).suggested == ["basic": "a"])
        #expect(try m(#"{"url":"u","running":true,"models":["a"],"runtimes":["mp"],"pins":[{"runtime":"mp","models":{"basic":"a"}}]}"#).state == .used)
        let inv = InventoryGateways.decode(Data(#"{"machines":[],"gatewayRuntimes":["gw"],"magpie":{"url":"u","running":true,"runtimes":["mp"]}}"#.utf8))
        #expect(inv.through == ["gw", "mp"])
        #expect(InventoryGateways.decode(Data("{}".utf8)).through.isEmpty)
    }

    // MARK: Stores

    @Test func storeAddsTestsAndRemovesAProviderAndReadsAgain() async throws {
        let s = ScriptedSpace()
        s.gets["/api/model/gateway"] = Self.gateway
        let store = GatewayStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        #expect(store.info?.providers.count == 2)

        var d = GatewayProviderDraft(presets: store.info!.presets, taken: ["ds", "zp"])
        d.key = "sk-secret"
        #expect(await store.add(d))
        #expect(s.writes == ["POST /api/model/gateway/providers"])
        #expect(s.sent[0].body["key"] as? String == "sk-secret")
        #expect(store.status == "Added deepseek; the gateway uses it now.")
        #expect(s.reads.count == 2)

        s.answers["/api/model/gateway/providers/ds/test"] = [(200, #"{"results":[{"base":"messages","ok":true,"ms":120,"detail":"deepseek-chat"},{"base":"openai","ok":false,"ms":30,"error":"401"}]}"#)]
        await store.test(store.info!.providers[0])
        #expect(store.tests["ds"]?.map(\.ok) == [true, false])

        #expect(await store.remove(store.info!.providers[0], deleteKey: true))
        #expect(s.writes.last == "DELETE /api/model/gateway/providers/ds?key=delete")
        #expect(store.tests["ds"] == nil)
    }

    @Test func storeShowsTheRoutesRefusalAndKeepsTheKeyOutOfIt() async {
        let s = ScriptedSpace()
        s.gets["/api/model/gateway"] = Self.gateway
        s.answers["/api/model/gateway/providers/ds/key"] = [(400, #"{"error":"the key is empty"}"#)]
        s.answers["/api/model/gateway/providers/ds"] = [(401, #"{"error":"unauthorized"}"#)]
        let store = GatewayStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        let ds = store.info!.providers[0]
        #expect(!(await store.replaceKey(ds, key: "   ")))
        #expect(s.sent.isEmpty)
        #expect(!(await store.replaceKey(ds, key: "sk-new")))
        #expect(store.failure == "the key is empty (HTTP 400)")
        #expect(store.status == nil)
        await store.setDisabled(ds, true)
        #expect(store.failure == "unauthorized (HTTP 401)")
        #expect(s.sent.last?.body["disabled"] as? Bool == true)
    }

    @Test func storeSavesGroupsTiersRuntimeAndPictures() async {
        let s = ScriptedSpace()
        s.gets["/api/model/gateway"] = Self.gateway
        s.answers["/api/model/gateway/runtimes"] = [(200, #"{"runtime":"gateway","applied":true}"#)]
        s.answers["/api/model/gateway/image/test"] = [(200, #"{"ms":900,"image":"iVBORw==","type":"image/png","served":"zp/cogview-4"}"#), (200, #"{"ms":5,"failed":true,"error":"no credit"}"#)]
        let store = GatewayStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        await store.saveGroups(["cheap": ["zp/glm-4.6"]])
        #expect(store.card == .groups)
        #expect(s.sent.last?.body["groups"] as? [String: [String]] == ["cheap": ["zp/glm-4.6"]])
        var t = GatewayTierDraft(store.info!.tiers)
        t.set("junior", "ds/deepseek-chat")
        await store.saveTiers(t)
        #expect(s.writes.last == "PUT /api/model/gateway/tiers")
        #expect((s.sent.last?.body["tiers"] as? [String: Any])?["image"] == nil)
        await store.addRuntime()
        #expect(store.status == "Added runtime gateway; it answers now (gateway/basic … gateway/advanced).")
        #expect(await store.addImageModel(store.info!.providers[1], "cogview-3-flash"))
        #expect(s.sent.last?.body["kinds"] as? [String: String] == ["cogview-3-flash": "image"])
        #expect(s.sent.last?.body["models"] as? [String] == ["glm-4.6", "cogview-4", "cogview-3-flash"])
        await store.testImage("zp/cogview-4")
        #expect(store.picture?.served == "zp/cogview-4")
        await store.testImage("zp/cogview-4")
        #expect(store.picture == nil && store.pictureError == "no credit")
    }

    @Test func speechStorePreviewsSavesAndTests() async {
        let s = ScriptedSpace()
        s.gets["/api/model/gateway/speech"] = Self.speech
        s.answers["/api/model/gateway/speech"] = [(200, #"{"after":{"asr":["voice-studio"],"tts":["voice-studio","zp"]}}"#), (200, #"{"applied":true}"#)]
        s.answers["/api/model/gateway/speech/test"] = [(200, #"{"audio":"UklGRg==","contentType":"audio/wav","ms":300}"#), (200, #"{"text":"hello","ms":210}"#)]
        let store = GatewaySpeechStore(api: s.api, fetch: s.fetch, send: s.send, sleep: { _ in })
        await store.refresh()
        #expect(!store.changed)
        store.draft.move(.tts, 0, by: 1)
        await store.settled()
        #expect(store.after?.tts == ["voice-studio", "zp"])
        #expect(s.sent.first?.body["dryRun"] as? Bool == true)
        await store.save()
        #expect(s.sent.last?.body["dryRun"] == nil)
        #expect(store.status == "Saved providers.yaml; speech uses it now.")

        await store.test(.tts, gateway: "zp")
        #expect(store.clip?.by == "zp")
        await store.test(.asr, custom: "voice-studio")
        #expect(s.sent.last?.body["audio"] as? String == "UklGRg==")
        #expect(store.heard == "Heard: “hello” (210 ms)")
    }

    @Test func magpieStoreAddsAndSavesPins() async {
        let s = ScriptedSpace()
        s.gets["/api/model/inventory"] = #"{"machines":[],"magpie":{"url":"u","running":true,"models":["a","g1"],"groups":["g1"],"suggested":{"basic":"g1"},"adds":"claude-code"}}"#
        s.answers["/api/model/runtimes"] = [(200, #"{"runtime":"magpie"}"#)]
        s.answers["/api/model/runtimes/models"] = [(400, #"{"error":"unknown runtime"}"#)]
        let store = MagpieStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        #expect(store.magpie?.state == .up)
        await store.add(GatewayTierDraft(store.magpie!.suggested))
        #expect(s.sent.last?.body["kind"] as? String == "magpie")
        #expect(s.sent.last?.body["models"] as? [String: String] == ["basic": "g1"])
        #expect(store.status == "Added as runtime magpie. Restart ai-space to offer it.")
        await store.save("magpie", GatewayTierDraft(["basic": "a"]))
        #expect(store.saveError == "unknown runtime (HTTP 400)")
    }
}
