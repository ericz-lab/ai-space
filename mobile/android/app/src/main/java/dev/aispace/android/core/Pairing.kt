package dev.aispace.android.core

import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.net.URI
import java.net.URISyntaxException
import java.security.SecureRandom
import java.util.Base64

/** Why a scanned or pasted text cannot connect a device. */
enum class PairingRefusal {
    /** Not a link to connect a device: another QR code, or any other text. */
    Other,
    /** Such a link, but not over https. */
    Insecure,
    /** Its code is missing or cut off. */
    Incomplete,
}

class PairingLinkException(val refusal: PairingRefusal) : Exception(refusal.name)

/**
 * The link in the QR code of Settings › Connect a device (docs/remote.md#pairing):
 * `https://<name>.<relay>/pair#<code>`. The code lets one phone ask to be let in, so neither it nor the
 * link is ever written to a log: what this prints as is the Space's host alone. The rules are those of the
 * iPhone client (`mobile/ios/AISpace/Core/Pairing.swift`).
 */
class PairingLink private constructor(
    /** The Space's address, `https://<name>.<relay>/`. */
    val space: URI,
    val code: String,
) {
    override fun toString() = "pairing with ${Urls.host(space)}"

    companion object {
        /** Throws [PairingLinkException] for anything but such a link. */
        fun parse(input: String): PairingLink {
            fun no(why: PairingRefusal): Nothing = throw PairingLinkException(why)
            val text = input.trim()
            if (text.length > 500 || text.any { it.code >= 128 }) no(PairingRefusal.Other)
            val parts = try { URI(text) } catch (e: URISyntaxException) { no(PairingRefusal.Other) }
            val scheme = Urls.scheme(parts)
            val host = parts.host?.lowercase()
            if (scheme != "https" && scheme != "http" || parts.rawPath != "/pair" || parts.rawUserInfo != null || parts.rawQuery != null ||
                host == null || !isHostName(host) || parts.port != -1 && parts.port !in 1..65_535) no(PairingRefusal.Other)
            if (scheme != "https") no(PairingRefusal.Insecure)
            val code = parts.rawFragment
            if (code == null || !isSecret(code)) no(PairingRefusal.Incomplete)
            val port = if (parts.port == -1 || parts.port == 443) "" else ":${parts.port}"
            return PairingLink(URI("https://$host$port/"), code)
        }

        fun isLink(text: String): Boolean = try { parse(text); true } catch (e: PairingLinkException) { false }

        /** 32 to 64 characters of base64url: what a code is, and what a claim has to be (src/space/remote/pairing.ts). */
        fun isSecret(text: String): Boolean =
            text.length in 32..64 && text.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' || it == '_' }

        /** Plain letters, digits, `-` and dots, so a name cannot look like another one's. */
        private fun isHostName(host: String): Boolean {
            val labels = host.split(".")
            return host.length <= 253 && labels.size > 1 && labels.all { l ->
                l.length in 1..63 && !l.startsWith("-") && !l.endsWith("-") && l.all { it in 'a'..'z' || it in '0'..'9' || it == '-' }
            }
        }
    }
}

/** The secret a phone makes up for one pairing. From the moment it hands the code in, only this is answered. */
object PairingClaim {
    fun make(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(33).also { SecureRandom().nextBytes(it) })
}

/** Where a pairing stands, as the phone shows it. */
sealed class PairingState {
    data object Connecting : PairingState()
    /** The code was handed in; the person looks for this number on the computer and clicks Allow. */
    data class Allow(val number: String) : PairingState()
    data object Done : PairingState()
    /** Allow was clicked, but the credential did not come or could not be kept. */
    data object NotKept : PairingState()
    data object Refused : PairingState()
    data object Expired : PairingState()
    /** Nobody answered for a while. It goes on from where it was when asked to. */
    data object Unreachable : PairingState()
    /** Something answered that is not the Space the link names: its certificate does not say so. */
    data object Untrusted : PairingState()
    /** What answered does not pair devices. */
    data object NotASpace : PairingState()

    /** Nothing more happens by itself. */
    val isOver: Boolean get() = this != Connecting && this !is Allow
}

/** What the Space answered to `/pair/claim` or `/pair/wait` (src/space/remote/entry.ts `pair`). */
sealed class PairingAnswer {
    data class Number(val number: String) : PairingAnswer()
    data object Waiting : PairingAnswer()
    data object Approved : PairingAnswer()
    data object Refused : PairingAnswer()
    data object Over : PairingAnswer()
    /** No word on the pairing: the way to the Space, or the Space itself, is away for the moment. */
    data object Away : PairingAnswer()
    data object Other : PairingAnswer()

    companion object {
        fun claim(status: Int, body: String): PairingAnswer {
            if (status == 410) return Over
            if (SpaceCheck.isAway(status)) return Away
            val number = said(status, body)?.str("number")
            return if (number != null && number.length == 4 && number.all { it in '0'..'9' }) Number(number) else Other
        }

        fun wait(status: Int, body: String): PairingAnswer {
            if (SpaceCheck.isAway(status)) return Away
            return when (said(status, body)?.str("state")) {
                "claimed" -> Waiting
                "approved" -> Approved
                "refused" -> Refused
                "expired" -> Over
                else -> Other
            }
        }

        private fun said(status: Int, body: String): JSONObject? =
            if (status == 200) Json.obj(body)?.takeIf { it.bool("ok") == true } else null
    }
}

/**
 * What a paired device holds: the cookie of the Space's remote entry (docs/remote.md#pairing). It lives in the
 * Space's web profile and nowhere else, where the shell, the app's own requests and the app pages all have it.
 */
class DeviceCredential private constructor(
    val value: String,
    /** The header as the Space sent it, which is what the profile's cookie jar takes. */
    val setCookie: String,
) {
    override fun toString() = NAME

    companion object {
        const val NAME = "__Host-space_device"

        /** The credential among an answer's `Set-Cookie` headers: for this host alone, over https alone, and out of a script's reach. */
        fun find(headers: List<String>, answeredAt: URI, space: URI): DeviceCredential? {
            if (!ConnectionRules.sameOrigin(answeredAt, space)) return null
            val url = space.toString().toHttpUrlOrNull() ?: return null
            for (header in headers) {
                val c = Cookie.parse(url, header) ?: continue
                if (c.name == NAME && c.value.isNotEmpty() && c.secure && c.httpOnly && c.hostOnly && c.path == "/") return DeviceCredential(c.value, header)
            }
            return null
        }
    }
}
