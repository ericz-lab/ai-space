package dev.aispace.android.live

import dev.aispace.android.BuildConfig
import dev.aispace.android.core.ConnectionRules
import dev.aispace.android.core.DeviceCredential
import dev.aispace.android.core.PairingAnswer
import dev.aispace.android.core.PairingLink
import dev.aispace.android.core.PairingState
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.Urls
import dev.aispace.android.core.WeakNetwork
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * One phone's pairing with a Space, from the scanned link to the credential (docs/remote.md#pairing). It makes
 * its own claim, so an answer the network lost is asked for again without a new code.
 */
class PairingSession(
    link: PairingLink,
    private val claim: String,
    private val scope: CoroutineScope,
    private val ask: Ask = PairingRequests(link.space),
) {
    /** One request; the last is the milliseconds it may stay without a byte. Throws [IOException] when nothing came. */
    fun interface Ask {
        suspend fun send(path: String, body: Map<String, String>, end: Long): Reply
    }

    /** [credential] is the device's, in the answer that lets the phone in. */
    class Reply(val status: Int, val body: String, val credential: DeviceCredential? = null)

    val space: URI = link.space
    private val code = link.code
    private var number: String? = null
    private var work: Job? = null

    private val current = MutableStateFlow<PairingState>(PairingState.Connecting)
    val state: StateFlow<PairingState> = current.asStateFlow()

    private val retrying = MutableStateFlow(false)
    /** The last try brought no answer, and it is tried again. */
    val isRetrying: StateFlow<Boolean> = retrying.asStateFlow()

    /** Takes the credential; false when it could not be kept. */
    var onCredential: suspend (DeviceCredential) -> Boolean = { false }

    /** Begins, or goes on after nobody answered: with the claim it has, and the number once there is one. */
    fun start() {
        work?.cancel()
        retrying.value = false
        current.value = number?.let { PairingState.Allow(it) } ?: PairingState.Connecting
        work = scope.launch { run() }
    }

    fun stop() { work?.cancel() }

    /** The app is back in front, or the network is: what hung on the old connection does not come any more. */
    fun wake() {
        // Let in already: the credential is being kept.
        if (keeping) return
        if (!state.value.isOver || state.value == PairingState.Unreachable) start()
    }

    private var keeping = false

    private suspend fun run() {
        val number = number ?: handIn() ?: return
        this.number = number
        current.value = PairingState.Allow(number)
        waitForAllow()
    }

    private fun end(last: PairingState) {
        retrying.value = false
        current.value = last
    }

    private suspend fun handIn(): String? {
        for ((i, limit) in WeakNetwork.ends.withIndex()) {
            if (i > 0) {
                retrying.value = true
                delay(WeakNetwork.waits[i - 1])
            }
            val r = try {
                ask.send("/pair/claim", mapOf("code" to code, "claim" to claim), limit)
            } catch (e: IOException) {
                if (WeakNetwork.isUntrusted(e)) { end(PairingState.Untrusted); return null }
                continue
            }
            when (val answer = PairingAnswer.claim(r.status, r.body)) {
                is PairingAnswer.Number -> { retrying.value = false; return answer.number }
                PairingAnswer.Away -> continue
                PairingAnswer.Over -> { end(PairingState.Expired); return null }
                else -> { end(PairingState.NotASpace); return null }
            }
        }
        end(PairingState.Unreachable)
        return null
    }

    private suspend fun waitForAllow() {
        var lost = 0
        while (true) {
            delay(if (lost == 0) PAUSE else 500)
            var credential: DeviceCredential? = null
            val answer = try {
                val r = ask.send("/pair/wait", mapOf("claim" to claim), WeakNetwork.ends[minOf(lost, WeakNetwork.ends.size - 1)])
                credential = r.credential
                PairingAnswer.wait(r.status, r.body)
            } catch (e: IOException) {
                if (WeakNetwork.isUntrusted(e)) return end(PairingState.Untrusted)
                PairingAnswer.Away
            }
            when (answer) {
                PairingAnswer.Waiting -> { lost = 0; retrying.value = false }
                PairingAnswer.Approved -> {
                    keeping = true
                    val kept = try { credential?.let { onCredential(it) } ?: false } finally { keeping = false }
                    return end(if (kept) PairingState.Done else PairingState.NotKept)
                }
                PairingAnswer.Refused -> return end(PairingState.Refused)
                PairingAnswer.Over -> return end(PairingState.Expired)
                else -> {
                    lost += 1
                    retrying.value = true
                    if (lost >= PATIENCE) return end(PairingState.Unreachable)
                }
            }
        }
    }

    companion object {
        /** Between two questions whether Allow was clicked, in milliseconds. */
        const val PAUSE = 1_500L
        /** So many questions in a row without an answer, and it says that nobody answers. */
        const val PATIENCE = 10
    }
}

/**
 * The two requests of a pairing, each over a connection of its own: a pool would send the next try down a
 * connection that is dead.
 */
class PairingRequests(private val space: URI) : PairingSession.Ask {
    override suspend fun send(path: String, body: Map<String, String>, end: Long): PairingSession.Reply {
        val pool = ConnectionPool(0, 1, TimeUnit.SECONDS)
        val client = SpaceApi.sharedClient.newBuilder()
            .connectionPool(pool)
            .followRedirects(false).followSslRedirects(false)
            .cookieJar(CookieJar.NO_COOKIES).cache(null)
            .connectTimeout(end, TimeUnit.MILLISECONDS).readTimeout(end, TimeUnit.MILLISECONDS).writeTimeout(end, TimeUnit.MILLISECONDS)
            .callTimeout(end * 2, TimeUnit.MILLISECONDS)
            .build()
        val target = Urls.resolve(space, path) ?: throw IOException("invalid address")
        val request = Request.Builder().url(target.toString())
            .header("User-Agent", ClientAgent.name)
            .header("Origin", ConnectionRules.originHeader(space) ?: "")
            .post(JSONObject(body).toString().toByteArray().toRequestBody("application/json".toMediaType()))
            .build()
        return suspendCancellableCoroutine { cont ->
            val call = client.newCall(request)
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { if (cont.isActive) cont.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    try {
                        val reply = response.use {
                            PairingSession.Reply(it.code, it.body?.string() ?: "", DeviceCredential.find(it.headers("Set-Cookie"), it.request.url.toUri(), space))
                        }
                        if (cont.isActive) cont.resume(reply)
                    } catch (e: IOException) {
                        if (cont.isActive) cont.resumeWithException(e)
                    }
                }
            })
        }
    }
}

/** What the app calls itself; the computer names the phone by it until the person gives it another name. */
object ClientAgent {
    val name: String get() = "AISpaceMobile/${BuildConfig.VERSION_NAME} (Android)"
}
