package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.R
import dev.aispace.android.core.Gateway
import dev.aispace.android.core.GatewayInfo
import dev.aispace.android.core.GatewayModelList
import dev.aispace.android.core.GatewayProvider
import dev.aispace.android.core.GatewayTest
import dev.aispace.android.core.Hub
import dev.aispace.android.core.Json
import dev.aispace.android.core.MagpieInfo
import dev.aispace.android.core.MediaTest
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpeechChains
import dev.aispace.android.core.SpeechInfo
import dev.aispace.android.core.SpeechOrder
import dev.aispace.android.core.SpeechRole
import dev.aispace.android.core.bool
import dev.aispace.android.core.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * Settings → Gateway (src/web/GatewaySettings.tsx, GatewayMedia.tsx): the built-in model gateway's
 * section, its Speech group, and magpie, read together; each change is one route, after which the
 * page reads again. A message is shown in the group whose action wrote it ([where]).
 *
 * A key typed on the page is a parameter of the call that sends it and nothing else: it is never a
 * field of this store, never written to the phone, never logged.
 */
class GatewayStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    enum class Card { Providers, Groups, Tiers, Speech, Image, Runtimes, Magpie }

    var info by mutableStateOf<GatewayInfo?>(null)
        private set
    var speech by mutableStateOf<SpeechInfo?>(null)
        private set

    /** Why the Speech group could not be read. */
    var speechError by mutableStateOf<String?>(null)
        private set
    var magpie by mutableStateOf<MagpieInfo?>(null)
        private set

    /** The group the last change's message belongs to, and what it said when it went through. */
    var where by mutableStateOf(Card.Providers)
        private set
    var status by mutableStateOf<String?>(null)
        private set

    /** Each provider's last test, and those being tested. */
    var tests by mutableStateOf<Map<String, List<GatewayTest>>>(emptyMap())
        private set
    var testing by mutableStateOf<Set<String>>(emptySet())
        private set

    // The Speech group: the order being edited, what saving would give, the last test clip.
    var draft by mutableStateOf<SpeechOrder?>(null)
        private set
    var after by mutableStateOf<SpeechChains?>(null)
        private set
    var clip by mutableStateOf<Clip?>(null)
        private set
    var heard by mutableStateOf<Heard?>(null)
        private set
    var speechTestError by mutableStateOf<String?>(null)
        private set

    /** The test running: `tts:<name>` or `asr:<name>`. */
    var speechTesting by mutableStateOf<String?>(null)
        private set

    // The Pictures group's test.
    var picture by mutableStateOf<Picture?>(null)
        private set
    var pictureError by mutableStateOf<String?>(null)
        private set
    var pictureTesting by mutableStateOf(false)
        private set

    data class Clip(val audio: String, val type: String, val ms: Long, val by: String)
    data class Heard(val text: String, val ms: Long)
    data class Picture(val image: String, val type: String, val ms: Long, val model: String)

    private var dryRun: Job? = null

    override suspend fun load() {
        coroutineScope {
            val s = async { readSpeech() }
            val m = async {
                try { MagpieInfo.inInventory(api.text(Gateway.INVENTORY)) } catch (e: CancellationException) { throw e } catch (e: Exception) { null }
            }
            val fresh = Hub.decode(api.text(Gateway.PATH), GatewayInfo)
            info = fresh
            magpie = m.await()
            s.await()
        }
    }

    private suspend fun readSpeech() {
        try {
            val s = Hub.decode(api.text(Gateway.SPEECH), SpeechInfo)
            speech = s
            draft = s.order
            after = null
            speechError = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            speechError = HubStore.message(e)
        }
    }

    /** One change: its message goes to [card]; on success [done] says what happened and the page reads again. */
    private suspend fun change(card: Card, done: (String) -> String?, work: suspend () -> String): Boolean {
        if (isSaving) return false
        where = card
        status = null
        var answer = ""
        save { answer = work() }
        val ok = saveError == null
        if (ok) {
            status = done(answer)
            refresh()
        }
        return ok
    }

    private fun says(answer: String) = Json.obj(answer)

    // Providers

    /** Adds a provider; [key] is sent in this one request and dropped. */
    suspend fun addProvider(p: Gateway.NewProvider, key: String?): Boolean =
        change(Card.Providers, { HubText.get(R.string.gw_added, p.name) }) { api.send("POST", Gateway.PROVIDERS, p.addBody(key)) }

    suspend fun editProvider(p: GatewayProvider, body: JSONObject): Boolean =
        change(Card.Providers, { HubText.get(R.string.gw_edited, p.name) }) { api.send("PUT", Gateway.provider(p.name), body) }

    /** The vendor's OpenAI-style base, used in one tap. */
    suspend fun useOffer(p: GatewayProvider, base: String): Boolean =
        change(Card.Providers, { HubText.get(R.string.gw_offer_used, p.name, base) }) { api.send("PUT", Gateway.provider(p.name), Gateway.openaiBody(base)) }

    suspend fun toggle(p: GatewayProvider): Boolean =
        change(Card.Providers, { HubText.get(if (p.disabled) R.string.gw_turned_on_done else R.string.gw_turned_off_done, p.name) }) {
            api.send("PUT", Gateway.provider(p.name), Gateway.toggleBody(p))
        }

    /** Replaces a provider's key; [key] is sent in this one request and dropped. */
    suspend fun replaceKey(p: GatewayProvider, key: String): Boolean =
        change(Card.Providers, { HubText.get(R.string.gw_key_replaced, p.name) }) { api.send("PUT", Gateway.keyPath(p.name), Gateway.keyBody(key)) }

    suspend fun remove(p: GatewayProvider, deleteKey: Boolean): Boolean {
        val ok = change(Card.Providers, { HubText.get(R.string.gw_removed, p.name) }) { api.send("DELETE", Gateway.removePath(p.name, deleteKey), JSONObject()) }
        if (ok) tests = tests - p.name
        return ok
    }

    /** One tiny request per base; a refusal is shown as one failed result. */
    suspend fun test(p: GatewayProvider) {
        if (p.name in testing) return
        testing = testing + p.name
        try {
            val answer = api.send("POST", Gateway.testPath(p.name), JSONObject(), slow = true)
            tests = tests + (p.name to Json.lossy(Json.obj(answer)?.optJSONArray("results"), GatewayTest))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            tests = tests + (p.name to Gateway.failedTest(HubStore.message(e)))
        } finally {
            testing = testing - p.name
        }
    }

    /**
     * The vendor's model list for a provider in the file (`{provider}`) or for the add form (its
     * bases and, until it is added, the key typed there). Throws with the Space's refusal.
     */
    suspend fun fetchModels(body: JSONObject): GatewayModelList = try {
        Hub.decode(api.send("POST", Gateway.MODELS, body, slow = true), GatewayModelList)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        throw ModelListError(HubStore.message(e))
    }

    class ModelListError(message: String) : Exception(message)

    // Groups, tiers, the runtime

    suspend fun saveGroups(draft: Map<String, List<String>>): Boolean =
        change(Card.Groups, { HubText.get(R.string.gw_groups_saved) }) { api.send("PUT", Gateway.GROUPS, Gateway.groupsBody(draft)) }

    suspend fun saveTiers(picked: Map<String, String>): Boolean =
        change(Card.Tiers, { HubText.get(R.string.gw_saved) }) { api.send("PUT", Gateway.TIERS, Gateway.tiersBody(picked)) }

    suspend fun addRuntime(): Boolean = change(Card.Runtimes, { answer ->
        val o = says(answer)
        val name = o?.str("runtime") ?: "claude"
        HubText.get(if (o?.bool("applied") == true) R.string.gw_runtime_added else R.string.gw_runtime_restart, name)
    }) { api.send("POST", Gateway.RUNTIMES, Gateway.runtimeBody()) }

    // Pictures

    suspend fun addImageModel(p: GatewayProvider, model: String): Boolean =
        change(Card.Image, { HubText.get(R.string.gwi_added, "${p.name}/$model") }) { api.send("PUT", Gateway.provider(p.name), Gateway.imageModelBody(p, model)) }

    /** One small picture through the gateway, from [model]. */
    suspend fun testImage(model: String) {
        if (pictureTesting || model.isEmpty()) return
        pictureTesting = true
        pictureError = null
        picture = null
        try {
            val r = Hub.decode(api.send("POST", Gateway.IMAGE_TEST, Gateway.imageTestBody(model), slow = true), MediaTest)
            if (r.failed || r.data == null) pictureError = r.error ?: "failed"
            else picture = Picture(r.data, r.type ?: "image/png", r.ms, r.served ?: model)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            pictureError = HubStore.message(e)
        } finally {
            pictureTesting = false
        }
    }

    // Speech

    /** Whether the order being edited differs from the saved one. */
    val speechChanged: Boolean get() = speech != null && draft != null && draft != speech?.order

    /** A new order: shown at once; what saving would give is asked of the Space a moment later. */
    fun edit(order: SpeechOrder) {
        draft = order
        status = null
        if (where == Card.Speech) saveError = null
        dryRun?.cancel()
        after = null
        if (!speechChanged || !Gateway.complete(order)) return
        dryRun = scope.launch {
            delay(250)
            try {
                val r = api.send("PUT", Gateway.SPEECH, Gateway.speechBody(order, dryRun = true))
                if (draft == order) after = Hub.decode(r, SpeechChains)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (draft == order) {
                    where = Card.Speech
                    saveError = HubStore.message(e)
                }
            }
        }
    }

    fun cancelSpeech() {
        dryRun?.cancel()
        draft = speech?.order
        after = null
        status = null
        if (where == Card.Speech) saveError = null
    }

    suspend fun saveSpeech(): Boolean {
        val order = draft ?: return false
        dryRun?.cancel()
        return change(Card.Speech, { answer ->
            HubText.get(if (says(answer)?.bool("applied") == true) R.string.gws_saved else R.string.gws_saved_restart)
        }) { api.send("PUT", Gateway.SPEECH, Gateway.speechBody(order)) }
    }

    /** A test of one provider: its TTS speaks, its ASR transcribes the last clip. */
    suspend fun testSpeech(role: SpeechRole, custom: String? = null, gateway: String? = null) {
        val s = speech ?: return
        val order = draft ?: s.order
        if (speechTesting != null) return
        val name = custom ?: gateway ?: return
        val body = Gateway.speechTestBody(role, s, order, custom, gateway, clip?.audio) ?: return
        speechTesting = "${role.wire}:$name"
        speechTestError = null
        if (role == SpeechRole.Tts) heard = null
        try {
            val r = Hub.decode(api.send("POST", Gateway.SPEECH_TEST, body, slow = true), MediaTest)
            when {
                r.failed -> speechTestError = r.error ?: "failed"
                role == SpeechRole.Tts && r.data == null -> speechTestError = r.error ?: "failed"
                role == SpeechRole.Tts -> clip = Clip(r.data!!, r.type ?: "audio/wav", r.ms, name)
                else -> heard = Heard(r.text ?: "", r.ms)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            speechTestError = HubStore.message(e)
        } finally {
            speechTesting = null
        }
    }

    // magpie

    suspend fun addMagpie(picked: Map<String, String>): Boolean = change(Card.Magpie, { answer ->
        HubText.get(R.string.clis_added, says(answer)?.str("runtime") ?: "magpie")
    }) { api.send("POST", Gateway.MAGPIE_ADD, Gateway.magpieAddBody(picked)) }

    suspend fun saveMagpie(runtime: String, picked: Map<String, String>): Boolean = change(Card.Magpie, { answer ->
        HubText.get(if (says(answer)?.bool("applied") == true) R.string.gwm_saved else R.string.gwm_saved_restart, runtime)
    }) { api.send("PUT", Gateway.MAGPIE_SAVE, Gateway.magpieSaveBody(runtime, picked)) }
}
