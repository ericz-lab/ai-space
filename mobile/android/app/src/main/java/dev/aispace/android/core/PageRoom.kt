package dev.aispace.android.core

import java.util.Locale

/** The room at the four edges of a view, in pixels. */
data class Edges(val left: Int = 0, val top: Int = 0, val right: Int = 0, val bottom: Int = 0)

/**
 * The room a page has on the screen, in pixels. One that takes the insets fills the screen and keeps clear of the
 * bars and the cutout itself, by what the app tells it ([script]); only the keyboard cuts it. Every other page
 * stands between the bars.
 */
data class PageRoom(
    /** What is left free around the web view. */
    val outside: Edges,
    /** What the page keeps clear of inside it. */
    val inside: Edges,
) {
    companion object {
        /** [bars]: the system bars and the cutout. [keyboard]: how far it reaches up from the window's bottom, the bar under it included. */
        fun of(bars: Edges, keyboard: Int, takesInsets: Boolean): PageRoom {
            val covered = keyboard > bars.bottom
            return if (takesInsets) PageRoom(
                outside = Edges(bottom = if (covered) keyboard else 0),
                inside = if (covered) bars.copy(bottom = 0) else bars,
            ) else PageRoom(outside = bars.copy(bottom = maxOf(bars.bottom, keyboard)), inside = Edges())
        }

        /** The page's word, on its root element, that it is what keeps clear of the bars. */
        const val takes = "document.documentElement.hasAttribute('data-takes-insets')"

        /** Tells the page its edges, in its own pixels; WebView does not report them by itself (`env(safe-area-inset-*)`). */
        fun script(inside: Edges, density: Float): String {
            fun css(px: Int) = String.format(Locale.ROOT, "%.3f", px / density).trimEnd('0').trimEnd('.') + "px"
            return "(function(s){" + listOf("top" to inside.top, "right" to inside.right, "bottom" to inside.bottom, "left" to inside.left)
                .joinToString("") { (side, px) -> "s.setProperty('--client-$side','${css(px)}');" } + "})(document.documentElement.style)"
        }
    }
}

/** The luminance under which a page is dark and the bars over it have light icons, the iPhone client's. */
object PageTone {
    const val darkBelow = 0.2f
    fun isDark(luminance: Float): Boolean = luminance < darkBelow
}

/** What a page that did not load says for itself. */
enum class PageFault {
    /** What ran on this phone beside the Space does not any more ([LocalPages]); no network has a part in it. */
    stopped,
    /** Not the Space's fault, and nothing to do about there. */
    offline,
    /** The computer of a Space reached by a code. */
    computer,
    /** The Space's own page. */
    space,
    /** An app's page, or another site's. */
    page;

    companion object {
        fun of(isOffline: Boolean, isPaired: Boolean, verifiesSpace: Boolean, isBeside: Boolean = false): PageFault = when {
            isBeside -> stopped
            isOffline -> offline
            isPaired -> computer
            verifiesSpace -> space
            else -> page
        }
    }
}
