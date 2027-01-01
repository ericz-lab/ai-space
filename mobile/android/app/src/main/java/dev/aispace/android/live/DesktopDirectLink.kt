package dev.aispace.android.live

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.aispace.android.core.DeskDirectOffer
import dev.aispace.android.core.Json
import dev.aispace.android.core.bool
import dev.aispace.android.core.str
import org.json.JSONArray
import org.json.JSONObject

/**
 * The direct path of a session (docs/desktop.md#the-udp-path): two WebRTC data channels to the machine itself,
 * one for the frames, which may lose some, and a reliable one for input. [DesktopDirectLink] on the phone, a
 * scripted one in the tests. Whatever fails leaves the session on its socket. Main thread, save where said.
 */
interface DeskDirectPath {
    /** The offer with its candidates, once. */
    var onOffer: (String) -> Unit

    /** A chunk of a frame. */
    var onChunk: (ByteArray) -> Unit
    fun start(offer: DeskDirectOffer)
    fun accept(answer: String)

    /** On the frames' channel (acknowledgements); false when it is not open. Any thread. */
    fun acknowledge(text: String): Boolean

    /** On the input channel; false when it is not open. */
    fun input(text: String): Boolean
    fun close()
}

/**
 * The system WebView's own WebRTC in a page nobody sees, so the app carries no WebRTC library; the iPhone
 * client's way. The page loads nothing, only opens the two channels and hands their messages over; the offer
 * goes to the Space on the session's socket and the only other machines asked are the ICE servers it names.
 *
 * Not in use yet: it has not been tried on a phone against a host. AppModel gives [DesktopStore] none, so every
 * session stays on its socket; `direct = DesktopDirectLink.maker(context)` there turns it on.
 */
class DesktopDirectLink(private val context: Context) : DeskDirectPath {
    override var onOffer: (String) -> Unit = {}
    override var onChunk: (ByteArray) -> Unit = {}

    private val main = Handler(Looper.getMainLooper())
    private var view: WebView? = null
    private var page: JavaScriptReplyProxy? = null

    @Volatile
    private var framesOpen = false
    private var inputOpen = false

    @SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
    override fun start(offer: DeskDirectOffer) {
        if (view != null) return
        try {
            val v = WebView(context.applicationContext)
            view = v
            v.settings.javaScriptEnabled = true
            v.settings.blockNetworkLoads = true
            v.settings.allowFileAccess = false
            v.settings.allowContentAccess = false
            v.webViewClient = object : WebViewClient() {
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    // The host notices the silence and goes back to the socket.
                    close()
                    return true
                }
            }
            WebViewCompat.addWebMessageListener(v, "link", setOf(ORIGIN)) { _, message, _: Uri, _, reply ->
                if (view === v) heard(message, reply, offer)
            }
            v.loadDataWithBaseURL("$ORIGIN/", PAGE, "text/html", "utf-8", null)
        } catch (e: RuntimeException) {
            // No WebView to be had: the session stays on its socket.
            Log.w("DesktopDirectLink", "no direct path: ${e.message}")
            close()
        }
    }

    override fun accept(answer: String) = tell("answer", answer)

    override fun acknowledge(text: String): Boolean {
        if (!framesOpen) return false
        if (Looper.myLooper() == main.looper) tell("frames", text) else main.post { tell("frames", text) }
        return true
    }

    override fun input(text: String): Boolean {
        if (!inputOpen) return false
        tell("input", text)
        return true
    }

    override fun close() {
        framesOpen = false
        inputOpen = false
        onOffer = {}
        onChunk = {}
        page = null
        view?.destroy()
        view = null
    }

    @SuppressLint("RequiresFeature")
    private fun tell(what: String, value: Any) {
        try {
            page?.postMessage(JSONObject().put(what, value).toString())
        } catch (e: RuntimeException) {
            close()
        }
    }

    private fun heard(message: WebMessageCompat, reply: JavaScriptReplyProxy, offer: DeskDirectOffer) {
        // A chunk is bytes, the busiest message by far; everything else is a text.
        if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) return onChunk(message.arrayBuffer)
        val o = Json.obj(message.data) ?: return
        if (o.bool("ready") == true) {
            page = reply
            tell("offer", JSONObject().put("stun", JSONArray(offer.stun)).put("input", offer.input))
        }
        o.str("offer")?.let { onOffer(it) }
        o.bool("frames")?.let { framesOpen = it }
        o.bool("input")?.let { inputOpen = it }
    }

    companion object {
        /** A name nobody answers to; the page is the text below and loads nothing. */
        private const val ORIGIN = "https://desktop.invalid"

        /** What makes the links; null where the WebView cannot hand bytes over, which leaves every session on its socket. */
        fun maker(context: Context): (() -> DeskDirectPath)? {
            val can = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
            return if (can) ({ DesktopDirectLink(context) }) else null
        }

        /**
         * The viewer's side of docs/desktop.md#how-a-session-moves-to-it, as desktop-player.ts has it: 300 ms of
         * packet lifetime for the frames, and the candidates gathered for at most 1.5 s.
         */
        internal val PAGE = """
            <!doctype html><script>
            let pc, frames, input;
            const tell = (m) => link.postMessage(JSON.stringify(m));
            async function offer({ stun, input: withInput }) {
              pc = new RTCPeerConnection({ iceServers: stun.map((urls) => ({ urls })) });
              frames = pc.createDataChannel("desktop", { ordered: true, maxPacketLifeTime: 300 });
              frames.binaryType = "arraybuffer";
              frames.onmessage = (e) => { if (typeof e.data !== "string") link.postMessage(e.data); };
              frames.onopen = () => tell({ frames: true });
              frames.onclose = () => tell({ frames: false });
              if (withInput) {
                input = pc.createDataChannel("input", { ordered: true });
                input.onopen = () => tell({ input: true });
                input.onclose = () => tell({ input: false });
              }
              await pc.setLocalDescription(await pc.createOffer());
              if (pc.iceGatheringState !== "complete") await new Promise((done) => {
                const t = setTimeout(done, 1500);
                pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); done(); } });
              });
              tell({ offer: pc.localDescription.sdp });
            }
            const send = (c, text) => { if (c && c.readyState === "open") c.send(text); };
            link.onmessage = (e) => {
              const m = JSON.parse(e.data);
              if (m.offer) offer(m.offer);
              if (m.answer) pc.setRemoteDescription({ type: "answer", sdp: m.answer });
              if (m.frames) send(frames, m.frames);
              if (m.input) send(input, m.input);
            };
            tell({ ready: true });
            </script>
        """.trimIndent()
    }
}
