package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.math.RoundingMode
import java.time.Duration
import java.time.Instant

/*
 * Settings → Gateway (docs/model-gateway.md#settings, src/web/GatewaySettings.tsx and
 * GatewayMedia.tsx): the built-in model gateway's providers, groups, tiers, speech orders and
 * pictures, a runtime through it, and magpie. Every route is the operator's
 * (src/space/gateway/settings.ts, settings-media.ts, src/space/model/inventory.ts):
 *
 *   GET    /api/model/gateway                          the section
 *   POST   /api/model/gateway/providers                {name, preset?, messages?, openai?, auth?, key?, models, kinds?}
 *   PUT    /api/model/gateway/providers/:name          {messages?, openai?, models?, kinds?, disabled?}
 *   PUT    /api/model/gateway/providers/:name/key      {key}
 *   DELETE /api/model/gateway/providers/:name?key=delete|keep
 *   POST   /api/model/gateway/providers/:name/test     {}
 *   POST   /api/model/gateway/models                   {provider} or {preset|messages|openai, auth?, key?}
 *   PUT    /api/model/gateway/groups                   {groups}
 *   PUT    /api/model/gateway/tiers                    {tiers}
 *   POST   /api/model/gateway/runtimes                 {kind: "claude-code"}
 *   GET    /api/model/gateway/speech, PUT {asr, tts, dryRun?}
 *   POST   /api/model/gateway/speech/test              {role, provider, model, voice?, audio?} or {role, speech, audio?}
 *   POST   /api/model/gateway/image/test               {model}
 *   POST   /api/model/runtimes                         {kind: "magpie", models}
 *   PUT    /api/model/runtimes/models                  {runtime, models}
 *
 * A key is only ever sent: the answers carry where it is set and its last four characters.
 */

/** What a gateway model is for (docs/model-gateway.md#kinds), in the order a click moves through. */
enum class GatewayKind(val wire: String) {
    Text("text"), Asr("asr"), Tts("tts"), Image("image");

    /** The kind one click on its chip moves to. */
    val next: GatewayKind get() = entries[(ordinal + 1) % entries.size]

    companion object {
        fun of(s: String?): GatewayKind? = entries.firstOrNull { it.wire == s }
    }
}

/** A provider's key as the page sees it: where it is set, never the key. */
data class GatewayKey(val state: String, val last4: String? = null, val page: Boolean = false, val variable: String? = null) {
    val fromEnvironment: Boolean get() = state == "environment"
    val inWorkspace: Boolean get() = state == "workspace"

    companion object : JsonReader<GatewayKey> {
        override fun from(o: JSONObject) = GatewayKey(o.str("state") ?: "none", o.str("last4"), o.bool("page") == true, o.str("variable"))
    }
}

/** A model's price, USD per million tokens or per unit; [needsRate]: printed in CNY with no rate set. */
data class GatewayPrice(
    val input: Double? = null,
    val output: Double? = null,
    val cacheRead: Double? = null,
    val cacheWrite: Double? = null,
    val longPrompt: Boolean = false,
    val perImage: Double? = null,
    val perMinute: Double? = null,
    val perMillionChars: Double? = null,
    val source: String = "",
    val checkedAt: String? = null,
    val currency: String? = null,
    val printed: GatewayPrice? = null,
    val needsRate: Boolean = false,
) {
    companion object : JsonReader<GatewayPrice> {
        override fun from(o: JSONObject): GatewayPrice = GatewayPrice(
            input = o.dbl("input"), output = o.dbl("output"), cacheRead = o.dbl("cacheRead"), cacheWrite = o.dbl("cacheWrite"),
            longPrompt = (o.arr("tiers")?.length() ?: 0) > 0,
            perImage = o.dbl("perImage"), perMinute = o.dbl("perMinute"), perMillionChars = o.dbl("perMillionChars"),
            source = o.str("source") ?: "", checkedAt = o.str("checkedAt"), currency = o.str("currency"),
            printed = o.obj("printed")?.let { from(it) }, needsRate = o.bool("needsRate") == true,
        )
    }
}

/** One provider of gateway.yaml (`GET /api/model/gateway`). */
data class GatewayProvider(
    val name: String,
    val preset: String? = null,
    val label: String? = null,
    val messages: String? = null,
    val openai: String? = null,
    val auth: String = "bearer",
    val key: GatewayKey = GatewayKey("none"),
    val disabled: Boolean = false,
    val off: String? = null,
    val restingUntil: String? = null,
    val restingKind: String? = null,
    val models: List<String> = emptyList(),
    val kinds: Map<String, GatewayKind> = emptyMap(),
    /** The kinds it can serve; the others are in [why]. */
    val can: Set<GatewayKind> = emptySet(),
    val why: Map<GatewayKind, String> = emptyMap(),
    /** Picture models the vendor documents that it does not list yet (only when it can draw). */
    val imageOffer: List<String> = emptyList(),
    /** null: the Space sent no prices; a model mapped to null has none. */
    val prices: Map<String, GatewayPrice?>? = null,
    val usedByGroups: List<String> = emptyList(),
    val usedByTiers: List<String> = emptyList(),
) {
    fun kind(model: String): GatewayKind = kinds[model] ?: GatewayKind.Text

    /** Its picture models: those whose kind is image. */
    val imageCount: Int get() = models.count { kinds[it] == GatewayKind.Image }

    companion object : JsonReader<GatewayProvider> {
        override fun from(o: JSONObject): GatewayProvider? {
            val name = o.str("name") ?: return null
            val (can, why) = serves(o.obj("serves"), GatewayKind.entries)
            val kinds = LinkedHashMap<String, GatewayKind>()
            o.obj("kinds")?.let { k -> for (m in k.keyList()) GatewayKind.of(k.opt(m) as? String)?.let { kinds[m] = it } }
            val prices = o.obj("prices")?.let { p ->
                val out = LinkedHashMap<String, GatewayPrice?>()
                for (m in p.keyList()) out[m] = (p.opt(m) as? JSONObject)?.let { GatewayPrice.from(it) }
                out
            }
            val used = o.obj("usedBy")
            return GatewayProvider(
                name = name, preset = o.str("preset"), label = o.str("label"), messages = o.str("messages"), openai = o.str("openai"),
                auth = o.str("auth") ?: "bearer", key = o.obj("key")?.let { GatewayKey.from(it) } ?: GatewayKey("none"),
                disabled = o.bool("disabled") == true, off = o.str("off"),
                restingUntil = o.obj("resting")?.str("until"), restingKind = o.obj("resting")?.str("kind"),
                models = o.strings("models") ?: emptyList(), kinds = kinds, can = can, why = why,
                imageOffer = o.strings("imageOffer") ?: emptyList(), prices = prices,
                usedByGroups = used?.strings("groups") ?: emptyList(), usedByTiers = used?.strings("tiers") ?: emptyList(),
            )
        }

        /** `serves`: per kind `true`, or why not; a kind the Space leaves out cannot. */
        internal fun <K> serves(o: JSONObject?, keys: List<K>, wire: (K) -> String = { (it as GatewayKind).wire }): Pair<Set<K>, Map<K, String>> {
            val can = LinkedHashSet<K>()
            val why = LinkedHashMap<K, String>()
            for (k in keys) {
                when (val v = o?.opt(wire(k))) {
                    true -> can.add(k)
                    is String -> why[k] = v
                    else -> why[k] = ""
                }
            }
            return can to why
        }
    }
}

enum class GatewaySite(val wire: String) { Intl("intl"), Cn("cn") }

/** A vendor ai-space knows: its bases, its documented models, its two sites, the OpenAI-style base it leaves out. */
data class GatewayPreset(
    val name: String,
    val label: String,
    val messages: String? = null,
    val openai: String? = null,
    val auth: String = "bearer",
    val hasList: Boolean = false,
    val defaults: List<String> = emptyList(),
    /** Each site's Messages base. */
    val sites: Map<GatewaySite, String?>? = null,
    val offer: OpenaiOffer? = null,
) {
    data class OpenaiOffer(val intl: String?, val cn: String?, val note: String, val source: String) {
        fun base(site: GatewaySite?): String? = when (site) {
            GatewaySite.Intl -> intl
            GatewaySite.Cn -> cn
            null -> null
        }
    }

    companion object : JsonReader<GatewayPreset> {
        override fun from(o: JSONObject): GatewayPreset? {
            val name = o.str("name") ?: return null
            val sites = o.obj("sites")?.let { s -> GatewaySite.entries.associateWith { s.obj(it.wire)?.str("messages") } }
            val offer = o.obj("openaiOffer")?.let { OpenaiOffer(it.str("intl"), it.str("cn"), it.str("note") ?: "", it.str("source") ?: "") }
            return GatewayPreset(
                name = name, label = o.str("label") ?: name, messages = o.str("messages"), openai = o.str("openai"),
                auth = o.str("auth") ?: "bearer", hasList = o.bool("hasList") == true, defaults = o.strings("defaults") ?: emptyList(),
                sites = sites, offer = offer,
            )
        }
    }
}

/** Model Watch's prices as Settings shows them. */
data class GatewayWatch(
    val syncedAt: String? = null,
    val rate: Double? = null,
    val rateFrom: String? = null,
    val rateError: String? = null,
    val needsRate: Boolean = false,
    /** Each source page: its name, currency and when it was checked. */
    val sources: List<Source> = emptyList(),
    /** Units of rows not used for costs. */
    val skipped: List<String> = emptyList(),
) {
    data class Source(val name: String, val currency: String, val checkedAt: String?)

    companion object : JsonReader<GatewayWatch> {
        override fun from(o: JSONObject): GatewayWatch {
            val sources = ArrayList<Source>()
            val skipped = LinkedHashSet<String>()
            o.arr("sources")?.let { a ->
                for (i in 0 until a.length()) {
                    val s = a.opt(i) as? JSONObject ?: continue
                    sources += Source(s.str("label") ?: s.str("name") ?: "", s.str("currency") ?: "", s.str("checkedAt"))
                    s.obj("skipped")?.keyList()?.let { skipped.addAll(it) }
                }
            }
            return GatewayWatch(
                syncedAt = o.str("syncedAt"), rate = o.obj("rate")?.dbl("usdPerCny"), rateFrom = o.obj("rate")?.str("from"),
                rateError = o.str("rateError"), needsRate = o.bool("needsRate") == true, sources = sources, skipped = skipped.toList(),
            )
        }
    }
}

/** A runtime through a gateway and its tier pins; [loaded] false until a restart. */
data class GatewayPins(val runtime: String, val kind: String, val models: Map<String, String>, val loaded: Boolean) {
    companion object : JsonReader<GatewayPins> {
        override fun from(o: JSONObject): GatewayPins? {
            val runtime = o.str("runtime") ?: return null
            return GatewayPins(runtime, o.str("kind") ?: "claude-code", Gateway.tiersOf(o.obj("models")), o.bool("loaded") != false)
        }
    }
}

/** The built-in model gateway's section (`GET /api/model/gateway`). */
data class GatewayInfo(
    val file: String = "",
    val exists: Boolean = false,
    val unavailable: String? = null,
    val readOnly: String? = null,
    val text: String? = null,
    val problem: String? = null,
    val answers: Boolean = false,
    val providers: List<GatewayProvider> = emptyList(),
    /** Each group's members in the order they are tried, groups in the file's order. */
    val groups: Map<String, List<String>> = emptyMap(),
    val tiers: Map<String, String> = emptyMap(),
    val models: List<String> = emptyList(),
    val imageModels: List<String> = emptyList(),
    val textModels: List<String> = emptyList(),
    val presets: List<GatewayPreset> = emptyList(),
    val watch: GatewayWatch? = null,
    val runtimes: List<GatewayPins> = emptyList(),
    val offerClaude: Boolean = false,
) {
    /** The page may change the file: it exists or can, and it is not one the page cannot edit. */
    val editable: Boolean get() = readOnly == null && unavailable == null

    fun provider(name: String): GatewayProvider? = providers.firstOrNull { it.name == name }
    fun preset(name: String?): GatewayPreset? = name?.let { n -> presets.firstOrNull { it.name == n } }

    companion object : JsonReader<GatewayInfo> {
        override fun from(o: JSONObject): GatewayInfo {
            val groups = LinkedHashMap<String, List<String>>()
            o.obj("groups")?.let { g -> for (k in g.keyList()) groups[k] = g.strings(k) ?: emptyList() }
            return GatewayInfo(
                file = o.str("file") ?: "", exists = o.bool("exists") == true, unavailable = o.str("unavailable"),
                readOnly = o.str("readOnly"), text = o.str("text"), problem = o.str("problem"), answers = o.bool("answers") == true,
                providers = Json.lossy(o.arr("providers"), GatewayProvider), groups = groups, tiers = Gateway.tiersOf(o.obj("tiers"), withImage = true),
                models = o.strings("models") ?: emptyList(), imageModels = o.strings("imageModels") ?: emptyList(),
                textModels = o.strings("textModels") ?: emptyList(), presets = Json.lossy(o.arr("presets"), GatewayPreset),
                watch = o.obj("pricing")?.obj("modelWatch")?.let { GatewayWatch.from(it) },
                runtimes = Json.lossy(o.arr("runtimes"), GatewayPins), offerClaude = o.obj("offer")?.bool("claude") == true,
            )
        }
    }
}

/** One base's test: [ok] in [ms], or why not. */
data class GatewayTest(val base: String, val ok: Boolean, val ms: Long, val error: String? = null, val detail: String? = null) {
    companion object : JsonReader<GatewayTest> {
        override fun from(o: JSONObject): GatewayTest? {
            val base = o.str("base") ?: return null
            return GatewayTest(base, o.bool("ok") == true, o.long("ms") ?: 0, o.str("error"), o.str("detail"))
        }
    }
}

/** A vendor's model list, or its documented models when it has none ([source] "defaults"). */
data class GatewayModelList(
    val source: String,
    val models: List<String>,
    val kinds: Map<String, GatewayKind> = emptyMap(),
    val error: String? = null,
) {
    val fromVendor: Boolean get() = source == "vendor"

    companion object : JsonReader<GatewayModelList> {
        override fun from(o: JSONObject): GatewayModelList {
            val kinds = LinkedHashMap<String, GatewayKind>()
            o.obj("kinds")?.let { k -> for (m in k.keyList()) GatewayKind.of(k.opt(m) as? String)?.let { kinds[m] = it } }
            return GatewayModelList(o.str("source") ?: "defaults", o.strings("models") ?: emptyList(), kinds, o.str("error"))
        }
    }
}

/** magpie on this machine (`GET /api/model/inventory` → `magpie`). */
data class MagpieInfo(
    val bin: String? = null,
    val url: String = "",
    val running: Boolean = false,
    val models: List<String> = emptyList(),
    val groups: List<String> = emptyList(),
    val error: String? = null,
    val runtimes: List<String> = emptyList(),
    val pins: List<GatewayPins> = emptyList(),
    val suggested: Map<String, String> = emptyMap(),
    /** What adding it makes: claude-code, or anthropic-api. */
    val adds: String = "claude-code",
) {
    enum class State { Absent, Down, NoModels, Up, Used }

    val state: State
        get() = when {
            pins.isNotEmpty() -> State.Used
            !running && bin == null -> State.Absent
            !running -> State.Down
            models.isEmpty() -> State.NoModels
            else -> State.Up
        }

    val pickList: Gateway.PickList get() = Gateway.PickList(models, groups, running)

    companion object : JsonReader<MagpieInfo> {
        override fun from(o: JSONObject): MagpieInfo = MagpieInfo(
            bin = o.str("bin"), url = o.str("url") ?: "", running = o.bool("running") == true,
            models = o.strings("models") ?: emptyList(), groups = o.strings("groups") ?: emptyList(), error = o.str("error"),
            runtimes = o.strings("runtimes") ?: emptyList(), pins = Json.lossy(o.arr("pins"), GatewayPins),
            suggested = Gateway.tiersOf(o.obj("suggested")), adds = o.str("adds") ?: "claude-code",
        )

        /** The inventory's magpie, or null when it names none. */
        fun inInventory(text: String): MagpieInfo? = Json.obj(text)?.obj("magpie")?.let { from(it) }
    }
}

// Speech

enum class SpeechRole(val wire: String) { Asr("asr"), Tts("tts") }

/** One place in an ASR or TTS order: a provider of providers.yaml by name, or a gateway provider with its model. */
sealed class SpeechItem {
    abstract val key: String
    abstract val name: String

    data class Own(val provider: String) : SpeechItem() {
        override val key get() = "p:$provider"
        override val name get() = provider
    }

    data class Via(val gateway: String, val model: String, val voice: String? = null) : SpeechItem() {
        override val key get() = "g:$gateway"
        override val name get() = gateway
    }

    fun toJson(): JSONObject = when (this) {
        is Own -> JSONObject().put("provider", provider)
        is Via -> JSONObject().put("gateway", gateway).put("model", model).also { if (voice != null) it.put("voice", voice) }
    }

    companion object : JsonReader<SpeechItem> {
        override fun from(o: JSONObject): SpeechItem? {
            o.str("provider")?.let { return Own(it) }
            val g = o.str("gateway") ?: return null
            return Via(g, o.str("model") ?: "", o.str("voice"))
        }
    }
}

data class SpeechOrder(val asr: List<SpeechItem> = emptyList(), val tts: List<SpeechItem> = emptyList()) {
    operator fun get(role: SpeechRole): List<SpeechItem> = if (role == SpeechRole.Asr) asr else tts
    fun with(role: SpeechRole, list: List<SpeechItem>): SpeechOrder = if (role == SpeechRole.Asr) copy(asr = list) else copy(tts = list)

    companion object : JsonReader<SpeechOrder> {
        override fun from(o: JSONObject) = SpeechOrder(Json.lossy(o.arr("asr"), SpeechItem), Json.lossy(o.arr("tts"), SpeechItem))
    }
}

/** A gateway provider as the Speech and Pictures groups offer it. */
data class MediaProvider(
    val name: String,
    val label: String,
    val off: String? = null,
    val can: Set<SpeechRole> = emptySet(),
    val asrModels: List<String> = emptyList(),
    val ttsModels: List<String> = emptyList(),
    val voices: Map<String, List<String>> = emptyMap(),
    /** Its documented voices are a few of many: another voice id may be typed. */
    val voicesOpen: Boolean = false,
) {
    fun models(role: SpeechRole): List<String> = if (role == SpeechRole.Asr) asrModels else ttsModels

    companion object : JsonReader<MediaProvider> {
        override fun from(o: JSONObject): MediaProvider? {
            val name = o.str("name") ?: return null
            val (can, _) = GatewayProvider.serves(o.obj("serves"), SpeechRole.entries) { it.wire }
            val voices = LinkedHashMap<String, List<String>>()
            o.obj("voices")?.let { v -> for (k in v.keyList()) voices[k] = v.strings(k) ?: emptyList() }
            return MediaProvider(
                name = name, label = o.str("label") ?: name, off = o.str("off"), can = can,
                asrModels = o.strings("asrModels") ?: emptyList(), ttsModels = o.strings("ttsModels") ?: emptyList(),
                voices = voices, voicesOpen = o.bool("voicesOpen") == true,
            )
        }
    }
}

/** A speech provider that is not the gateway's (providers.yaml), and where it is. */
data class SpeechCustom(
    val name: String,
    val kind: String,
    val asr: Boolean = false,
    val tts: Boolean = false,
    val live: Boolean = false,
    /** "" this machine, a peer's name, null unknown. */
    val machine: String? = null,
    val located: Boolean? = null,
    val off: String? = null,
    val testable: Boolean = false,
) {
    fun serves(role: SpeechRole): Boolean = if (role == SpeechRole.Asr) asr else tts

    companion object : JsonReader<SpeechCustom> {
        override fun from(o: JSONObject): SpeechCustom? {
            val s = o.obj("serves")
            return SpeechCustom(
                name = o.str("name") ?: return null, kind = o.str("kind") ?: "",
                asr = s?.bool("asr") == true, tts = s?.bool("tts") == true, live = s?.bool("live") == true,
                machine = o.str("machine"), located = o.bool("located"), off = o.str("off"), testable = o.bool("testable") == true,
            )
        }
    }
}

/** The Speech group (`GET /api/model/gateway/speech`). */
data class SpeechInfo(
    val file: String = "",
    val exists: Boolean = false,
    val readOnly: String? = null,
    val problem: String? = null,
    val custom: List<SpeechCustom> = emptyList(),
    val order: SpeechOrder = SpeechOrder(),
    /** Live's order, read-only; null when no provider can do live. */
    val live: List<String>? = null,
    val providers: List<MediaProvider> = emptyList(),
) {
    fun provider(name: String): MediaProvider? = providers.firstOrNull { it.name == name }
    fun custom(name: String): SpeechCustom? = custom.firstOrNull { it.name == name }

    companion object : JsonReader<SpeechInfo> {
        override fun from(o: JSONObject) = SpeechInfo(
            file = o.str("file") ?: "", exists = o.bool("exists") == true, readOnly = o.str("readOnly"), problem = o.str("problem"),
            custom = Json.lossy(o.arr("custom"), SpeechCustom), order = o.obj("order")?.let { SpeechOrder.from(it) } ?: SpeechOrder(),
            live = o.strings("live"), providers = Json.lossy(o.arr("providers"), MediaProvider),
        )
    }
}

/** What the ASR and TTS chains would be after saving (a dry run's `after`). */
data class SpeechChains(val asr: List<String>, val tts: List<String>) {
    companion object : JsonReader<SpeechChains> {
        override fun from(o: JSONObject): SpeechChains? {
            val a = o.obj("after") ?: return null
            return SpeechChains(a.strings("asr") ?: emptyList(), a.strings("tts") ?: emptyList())
        }
    }
}

/** The answer of a speech or picture test: base64 bytes, or why it failed. */
data class MediaTest(val failed: Boolean, val error: String?, val data: String?, val type: String?, val text: String?, val ms: Long, val served: String?) {
    companion object : JsonReader<MediaTest> {
        override fun from(o: JSONObject) = MediaTest(
            failed = o.bool("failed") == true, error = o.str("error"), data = o.str("audio") ?: o.str("image"),
            type = o.str("contentType") ?: o.str("type"), text = o.str("text"), ms = o.long("ms") ?: 0, served = o.str("served"),
        )
    }
}

object Gateway {
    const val PATH = "/api/model/gateway"
    const val PROVIDERS = "/api/model/gateway/providers"
    const val MODELS = "/api/model/gateway/models"
    const val GROUPS = "/api/model/gateway/groups"
    const val TIERS = "/api/model/gateway/tiers"
    const val RUNTIMES = "/api/model/gateway/runtimes"
    const val SPEECH = "/api/model/gateway/speech"
    const val SPEECH_TEST = "/api/model/gateway/speech/test"
    const val IMAGE_TEST = "/api/model/gateway/image/test"
    const val INVENTORY = "/api/model/inventory"
    const val MAGPIE_ADD = "/api/model/runtimes"
    const val MAGPIE_SAVE = "/api/model/runtimes/models"

    /** The four text tiers, in order; there is no picture tier. */
    val TIER_NAMES = listOf("basic", "junior", "intermediate", "advanced")

    private val NAME = Regex("^[a-z][a-z0-9-]{0,31}$")
    private val TYPED_ID = Regex("^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")

    fun provider(name: String) = "$PROVIDERS/${SpacePath.escape(name)}"
    fun keyPath(name: String) = "${provider(name)}/key"
    fun testPath(name: String) = "${provider(name)}/test"
    fun removePath(name: String, deleteKey: Boolean) = "${provider(name)}?key=${if (deleteKey) "delete" else "keep"}"

    /** The runtimes the inventory says take their tiers from a model gateway: the built-in one's, then magpie's. */
    fun through(inventory: String): List<String> {
        val o = Json.obj(inventory) ?: return emptyList()
        return ((o.strings("gatewayRuntimes") ?: emptyList()) + (o.obj("magpie")?.strings("runtimes") ?: emptyList())).distinct()
    }

    /** A tier map as the Space sends one: tier → model, the empty ones left out. */
    fun tiersOf(o: JSONObject?, withImage: Boolean = false): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        if (o == null) return out
        for (t in TIER_NAMES + (if (withImage) listOf("image") else emptyList())) o.str(t)?.takeIf { it.isNotEmpty() }?.let { out[t] = it }
        return out
    }

    // Providers

    /** A name for a provider or a group: lowercase letters, digits and -, starting with a letter. */
    fun nameOk(name: String): Boolean = NAME.matches(name)

    /** [base], or `base-2`, `base-3` … when it is taken. */
    fun freeName(base: String, taken: List<String>): String {
        var n = base
        var i = 2
        while (n in taken) n = "$base-${i++}"
        return n
    }

    /** Model ids typed by hand, separated by spaces or commas; anything that is not an id is dropped. */
    fun typedIds(text: String): List<String> = text.split(Regex("[\\s,]+")).map { it.trim() }.filter { TYPED_ID.matches(it) }

    /** Ticks or unticks a model. */
    fun toggle(selected: List<String>, model: String): List<String> = if (model in selected) selected - model else selected + model

    /** The vendor's list first, then the ticked ones it does not list. */
    fun allModels(list: List<String>?, selected: List<String>): List<String> = ((list ?: emptyList()) + selected).distinct()

    /** The kinds to send: those of the chosen models only. */
    fun kindsOf(models: List<String>, kinds: Map<String, GatewayKind>): Map<String, GatewayKind> =
        models.mapNotNull { m -> kinds[m]?.let { m to it } }.toMap(LinkedHashMap())

    /** What a vendor's list says each model is for, unless the owner already set it. */
    fun mergeKinds(listed: Map<String, GatewayKind>, owner: Map<String, GatewayKind>): Map<String, GatewayKind> = LinkedHashMap(listed).apply { putAll(owner) }

    private fun kindsJson(kinds: Map<String, GatewayKind>) = JSONObject().apply { for ((m, k) in kinds) put(m, k.wire) }

    /** The site a Messages base belongs to, when it is one of the vendor's two. */
    fun siteOf(sites: Map<GatewaySite, String?>?, messages: String?): GatewaySite? {
        if (sites == null || messages.isNullOrEmpty()) return null
        val m = messages.trimEnd('/')
        return GatewaySite.entries.firstOrNull { sites[it] == m }
    }

    /** In the add form: the base to write for a site, "" for the preset's own. */
    fun siteBase(p: GatewayPreset, site: GatewaySite): String {
        val b = p.sites?.get(site) ?: ""
        return if (b == p.messages) "" else b
    }

    /**
     * The OpenAI-style base a preset leaves out, offered for the provider's site (else the China,
     * then the international one), or null when there is none or it is already [current].
     */
    fun offerBase(p: GatewayPreset?, site: GatewaySite?, current: String): String? {
        val offer = p?.offer ?: return null
        if (p.openai != null) return null
        val base = offer.base(site) ?: offer.cn ?: offer.intl ?: return null
        return if (current.trim() == base) null else base
    }

    /** The offered base is on the vendor's other site. */
    fun offerElsewhere(p: GatewayPreset, site: GatewaySite?): Boolean = site != null && p.offer?.base(site) == null

    /** The add form, what the owner typed. The key is only passed through, never kept. */
    data class NewProvider(
        val preset: GatewayPreset?,
        val name: String,
        val messages: String = "",
        val openai: String = "",
        val auth: String = "bearer",
        val models: List<String> = emptyList(),
        val kinds: Map<String, GatewayKind> = emptyMap(),
    ) {
        val custom: Boolean get() = preset == null

        /** Add can be pressed: a free, valid name; a key for a preset, a base for a custom one. */
        fun ready(taken: List<String>, hasKey: Boolean): Boolean =
            nameOk(name) && name !in taken && (if (custom) messages.isNotBlank() || openai.isNotBlank() else hasKey)

        /** The bases, auth and key, as both the model list and the add send them. */
        fun target(key: String?): JSONObject = JSONObject().apply {
            if (preset != null) put("preset", preset.name) else put("auth", auth)
            messages.trim().takeIf { it.isNotEmpty() }?.let { put("messages", it) }
            openai.trim().takeIf { it.isNotEmpty() }?.let { put("openai", it) }
            key?.trim()?.takeIf { it.isNotEmpty() }?.let { put("key", it) }
        }

        fun addBody(key: String?): JSONObject = target(key).put("name", name).put("models", JSONArray(models)).put("kinds", kindsJson(kindsOf(models, kinds)))
    }

    /** The model list of a provider already in the file (the Space uses its stored key). */
    fun modelsBody(provider: String): JSONObject = JSONObject().put("provider", provider)

    /** An edit: the models and their kinds, and a base only when it changed ("" returns to the preset's). */
    fun editBody(p: GatewayProvider, models: List<String>, kinds: Map<String, GatewayKind>, messages: String, openai: String): JSONObject {
        val body = JSONObject().put("models", JSONArray(models)).put("kinds", kindsJson(kindsOf(models, kinds)))
        if (messages.trim() != (p.messages ?: "")) body.put("messages", messages.trim())
        if (openai.trim() != (p.openai ?: "")) body.put("openai", openai.trim())
        return body
    }

    fun toggleBody(p: GatewayProvider): JSONObject = JSONObject().put("disabled", !p.disabled)
    fun keyBody(key: String): JSONObject = JSONObject().put("key", key.trim())
    fun openaiBody(base: String): JSONObject = JSONObject().put("openai", base)

    /** A picture model added from the Pictures group: listed, its kind image. */
    fun imageModelBody(p: GatewayProvider, model: String): JSONObject =
        JSONObject().put("models", JSONArray(p.models + model)).put("kinds", JSONObject().put(model, GatewayKind.Image.wire))

    /** Removing: its page key is deleted by default; a key from the environment never. */
    fun deletesKeyByDefault(p: GatewayProvider): Boolean = p.key.inWorkspace && p.key.page

    /** Its key can be replaced here: not one the environment sets. */
    fun canReplaceKey(p: GatewayProvider): Boolean = !p.key.fromEnvironment

    sealed class State {
        data object On : State()
        data object TurnedOff : State()
        data class Off(val why: String) : State()
        data class Resting(val kind: String, val until: String) : State()
    }

    fun state(p: GatewayProvider): State = when {
        p.disabled -> State.TurnedOff
        p.off != null -> State.Off(p.off)
        p.restingUntil != null -> State.Resting(p.restingKind ?: "", p.restingUntil)
        else -> State.On
    }

    /** A resting kind the dictionaries name; any other is shown as sent. */
    val REST_KINDS = setOf("credit", "quota", "rate", "transport")

    /** Presets whose offer note is in the dictionaries; any other shows the note as sent. */
    val OFFER_NOTES = setOf("zhipu", "zai", "minimax", "ark", "ark-plan")

    /** "…abcd", or "" without the last four. */
    fun last4(k: GatewayKey): String = k.last4?.let { "…$it" } ?: ""

    /** "messages … · openai …". */
    fun bases(messages: String?, openai: String?): String =
        listOfNotNull(messages?.takeIf { it.isNotEmpty() }?.let { "messages $it" }, openai?.takeIf { it.isNotEmpty() }?.let { "openai $it" }).joinToString(" · ")

    /** The first six models, with their kind when it is not text; "…" after. */
    fun modelSummary(p: GatewayProvider, kindName: (GatewayKind) -> String): String =
        p.models.take(6).joinToString(", ") { m -> p.kind(m).let { if (it != GatewayKind.Text) "$m (${kindName(it)})" else m } } +
            if (p.models.size > 6) ", …" else ""

    /** A test that got no answer, as one failed result. */
    fun failedTest(error: String): List<GatewayTest> = listOf(GatewayTest("messages", false, 0, error))

    // Prices

    /** A price as the page writes it: small ones to two significant digits, the rest to four decimals. */
    fun money(n: Double, symbol: String = "$"): String {
        val d = BigDecimal(n.toString())
        val s = if (n > 0 && n < 0.01) {
            val whole = d.precision() - d.scale()
            d.setScale(2 - whole, RoundingMode.HALF_UP).toPlainString()
        } else {
            d.setScale(4, RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()
        }
        return "$symbol$s"
    }

    /** The words around a price's figures. */
    interface PriceWords {
        fun perImage(v: String): String
        fun perMinute(v: String): String
        fun perMillionChars(v: String): String
    }

    /** "$5 / $40, $0.04 per picture". */
    fun figures(v: GatewayPrice, symbol: String, words: PriceWords): String = listOfNotNull(
        if (v.input != null && v.output != null) "${money(v.input, symbol)} / ${money(v.output, symbol)}" else null,
        v.perImage?.let { words.perImage(money(it, symbol)) },
        v.perMinute?.let { words.perMinute(money(it, symbol)) },
        v.perMillionChars?.let { words.perMillionChars(money(it, symbol)) },
    ).joinToString(", ")

    /** The models with a price, and those without one. */
    fun priced(p: GatewayProvider): Pair<List<Pair<String, GatewayPrice>>, List<String>> {
        val rows = p.prices ?: p.models.associateWith { null }
        return rows.mapNotNull { (m, v) -> v?.let { m to it } } to rows.filter { it.value == null }.keys.toList()
    }

    /** A stored time as the page shows it: minutes, UTC. */
    fun utc(iso: String): String = "${iso.take(16).replace("T", " ")} UTC"

    /** "in 10 min" (src/web/api.ts `untilTime`). */
    fun untilTime(iso: String, now: Instant = Instant.now(), lang: String = Lang.current): String {
        val at = ISO8601.parse(iso) ?: return ""
        val ms = Duration.between(now, at).toMillis()
        val zh = lang == "zh"
        if (ms < 30_000) return if (zh) "现在" else "now"
        val m = Math.round(ms / 60_000.0)
        if (m < 1) return if (zh) "1 分钟内" else "in <1 min"
        if (m < 60) return if (zh) "$m 分钟后" else "in $m min"
        val h = Math.round(m / 60.0)
        if (h < 24) return if (zh) "$h 小时后" else "in $h h"
        val d = Math.round(h / 24.0)
        return if (zh) "$d 天后" else "in $d d"
    }

    // Groups

    /** What a group may take: the gateway's models that are not groups themselves. */
    fun groupCandidates(info: GatewayInfo): List<String> = info.models.filter { it !in info.groups }

    /** A member moved by [by] places. */
    fun <T> moved(list: List<T>, i: Int, by: Int): List<T> {
        val j = i + by
        if (i !in list.indices || j !in list.indices) return list
        val m = list.toMutableList()
        val x = m.removeAt(i)
        m.add(j, x)
        return m
    }

    /** A tier uses the group: it cannot be removed here. */
    fun groupInUse(name: String, tiers: Map<String, String>): Boolean = tiers.values.contains(name)

    fun newGroupOk(name: String, draft: Map<String, List<String>>): Boolean = nameOk(name) && name !in draft

    fun groupsHaveEmpty(draft: Map<String, List<String>>): Boolean = draft.values.any { it.isEmpty() }

    fun groupsBody(draft: Map<String, List<String>>): JSONObject =
        JSONObject().put("groups", JSONObject().apply { for ((g, m) in draft) put(g, JSONArray(m)) })

    // Tiers

    /** What a tier picker picks from: the routing groups marked, and whether the gateway answers. */
    data class PickList(val models: List<String>, val groups: List<String>, val running: Boolean) {
        /** Groups first, then the plain models. */
        val groupChoices: List<String> get() = models.filter { it in groups }
        val modelChoices: List<String> get() = models.filter { it !in groups }

        /** A saved value the list no longer has, while it answers. */
        fun stale(value: String?): Boolean = !value.isNullOrEmpty() && running && value !in models
    }

    /** The built-in gateway's text tiers pick from its text models, its groups of text models marked. */
    fun textPickList(info: GatewayInfo): PickList = PickList(info.textModels, info.groups.keys.filter { it in info.textModels }, info.answers)

    fun tiersChanged(picked: Map<String, String>, start: Map<String, String>): Boolean = TIER_NAMES.any { (picked[it] ?: "") != (start[it] ?: "") }

    /**
     * Save can be pressed: something changed ([mustChange]), a tier is set ([needOne]), and the
     * gateway answers unless an id may be typed.
     */
    fun tiersSavable(picked: Map<String, String>, start: Map<String, String>, list: PickList, mustChange: Boolean, needOne: Boolean, typed: Boolean): Boolean =
        (typed || list.running) && (!mustChange || tiersChanged(picked, start)) && (!needOne || TIER_NAMES.any { !picked[it].isNullOrEmpty() })

    /** The four text tiers as a body: set ones, an empty one cleared by leaving it out. */
    fun tiersJson(picked: Map<String, String>): JSONObject =
        JSONObject().apply { for (t in TIER_NAMES) picked[t]?.trim()?.takeIf { it.isNotEmpty() }?.let { put(t, it) } }

    fun tiersBody(picked: Map<String, String>): JSONObject = JSONObject().put("tiers", tiersJson(picked))

    fun runtimeBody(): JSONObject = JSONObject().put("kind", "claude-code")

    /** Claude Code through the gateway is offered once, when it is on this machine. */
    fun offersClaude(info: GatewayInfo): Boolean = info.offerClaude && info.runtimes.none { it.kind == "claude-code" }

    fun magpieAddBody(picked: Map<String, String>): JSONObject = JSONObject().put("kind", "magpie").put("models", tiersJson(picked))

    /** A magpie runtime's pins; "" clears a tier. */
    fun magpieSaveBody(runtime: String, picked: Map<String, String>): JSONObject =
        JSONObject().put("runtime", runtime).put("models", JSONObject().apply { for (t in TIER_NAMES) put(t, picked[t]?.trim() ?: "") })

    fun imageTestBody(model: String): JSONObject = JSONObject().put("model", model)

    /** The picture model to test with: the one picked when it is still listed, else the first. */
    fun imagePick(models: List<String>, current: String?): String = current?.takeIf { it in models } ?: models.firstOrNull() ?: ""

    // Speech

    /** A gateway provider can take the role: it serves it and is not off. */
    fun canGw(p: MediaProvider, role: SpeechRole): Boolean = role in p.can && p.off == null

    /** A gateway provider as an order item: its first model of the kind, and for TTS its first documented voice. */
    fun gatewayItem(p: MediaProvider, role: SpeechRole): SpeechItem.Via {
        val model = p.models(role).firstOrNull() ?: ""
        val voice = if (role == SpeechRole.Tts) p.voices[model]?.firstOrNull() else null
        return SpeechItem.Via(p.name, model, voice)
    }

    /** One provider that can join an order. */
    data class Addable(val key: String, val item: SpeechItem, val custom: Boolean, val label: String?)

    /** What can join an order: custom providers that can take the role, then gateway providers that can. */
    fun addable(info: SpeechInfo, order: SpeechOrder, role: SpeechRole): List<Addable> {
        val taken = order[role].map { it.key }.toSet()
        return info.custom.filter { it.serves(role) && "p:${it.name}" !in taken }.map { Addable("p:${it.name}", SpeechItem.Own(it.name), true, null) } +
            info.providers.filter { canGw(it, role) && "g:${it.name}" !in taken }.map { Addable("g:${it.name}", gatewayItem(it, role), false, it.label) }
    }

    /** The gateway's providers listed in the group: those that can do ASR or TTS. */
    fun speechProviders(info: SpeechInfo): List<MediaProvider> = info.providers.filter { canGw(it, SpeechRole.Asr) || canGw(it, SpeechRole.Tts) }

    /** Every gateway item names its model. */
    fun complete(order: SpeechOrder): Boolean = (order.asr + order.tts).all { it !is SpeechItem.Via || it.model.isNotEmpty() }

    /** The model or voice of one gateway item; a new TTS model takes its first documented voice. */
    fun patch(info: SpeechInfo, order: SpeechOrder, role: SpeechRole, i: Int, model: String? = null, voice: String? = null): SpeechOrder {
        val list = order[role].mapIndexed { j, x ->
            if (j != i || x !is SpeechItem.Via) x
            else if (model != null) {
                val v = if (role == SpeechRole.Tts) info.provider(x.gateway)?.voices?.get(model)?.firstOrNull() ?: "" else x.voice
                x.copy(model = model, voice = v)
            } else x.copy(voice = voice)
        }
        return order.with(role, list)
    }

    /** The orders as the Space takes them; [dryRun] only asks what saving would give. */
    fun speechBody(order: SpeechOrder, dryRun: Boolean = false): JSONObject = JSONObject()
        .put("asr", JSONArray(order.asr.map { it.toJson() }))
        .put("tts", JSONArray(order.tts.map { it.toJson() }))
        .also { if (dryRun) it.put("dryRun", true) }

    /**
     * A test of one provider: a custom one by name, a gateway one with the model and voice its order
     * names (else its first). ASR sends [clip], the last TTS test's audio.
     */
    fun speechTestBody(role: SpeechRole, info: SpeechInfo, order: SpeechOrder, custom: String?, gateway: String?, clip: String?): JSONObject? {
        val body = JSONObject().put("role", role.wire)
        if (custom != null) {
            body.put("speech", custom)
        } else {
            val p = gateway?.let { info.provider(it) } ?: return null
            val inOrder = order[role].firstOrNull { it is SpeechItem.Via && it.gateway == p.name } as SpeechItem.Via?
            val model = inOrder?.model ?: p.models(role).firstOrNull()
            val voice = if (role == SpeechRole.Tts) inOrder?.voice ?: p.voices[model ?: ""]?.firstOrNull() else null
            body.put("provider", p.name)
            if (model != null) body.put("model", model)
            if (!voice.isNullOrEmpty()) body.put("voice", voice)
        }
        if (role == SpeechRole.Asr && clip != null) body.put("audio", clip)
        return body
    }
}
