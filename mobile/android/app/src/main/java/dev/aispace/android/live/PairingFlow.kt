package dev.aispace.android.live

import dev.aispace.android.core.DeviceCredential
import dev.aispace.android.core.PairingClaim
import dev.aispace.android.core.PairingLink
import dev.aispace.android.core.PairingLinkException
import dev.aispace.android.core.PairingRefusal
import dev.aispace.android.core.PairingState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.net.URI

/**
 * Connecting this phone to a Space by the code its computer shows (docs/remote.md#pairing): the link from the
 * camera or the clipboard, then the pairing it starts. It is the app's and not a view's, so a phone turned on
 * its side goes on where it was.
 */
class PairingFlow(
    private val scope: CoroutineScope,
    /** Keeps the credential of the Space that let this phone in; false when it could not. */
    private val keep: suspend (URI, DeviceCredential) -> Boolean,
    private val onDone: suspend (URI) -> Unit,
    private val begin: (PairingLink) -> PairingSession = { PairingSession(it, PairingClaim.make(), scope) },
) {
    private val sessionState = MutableStateFlow<PairingSession?>(null)
    val session: StateFlow<PairingSession?> = sessionState.asStateFlow()

    private val refusalState = MutableStateFlow<PairingRefusal?>(null)
    /** Why what was scanned or pasted cannot be used. */
    val refusal: StateFlow<PairingRefusal?> = refusalState.asStateFlow()
    private var waiting: Job? = null

    /** Takes a scanned or pasted text, or says why not. True when a pairing began. */
    fun take(text: String): Boolean {
        if (sessionState.value != null) return false
        val link = try {
            PairingLink.parse(text)
        } catch (e: PairingLinkException) {
            refusalState.value = e.refusal
            return false
        }
        refusalState.value = null
        val s = begin(link)
        s.onCredential = { keep(link.space, it) }
        sessionState.value = s
        waiting = scope.launch {
            s.state.first { it == PairingState.Done }
            onDone(link.space)
        }
        s.start()
        return true
    }

    fun wake() { sessionState.value?.wake() }

    /** Back to the camera, for another code; or the end of it. */
    fun scanAgain() {
        waiting?.cancel()
        sessionState.value?.stop()
        sessionState.value = null
        refusalState.value = null
    }
}
