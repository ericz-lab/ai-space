package dev.aispace.android.web

import java.net.URLDecoder

/**
 * What a downloaded file is called. `URLUtil.guessFileName` reads neither `filename*=UTF-8''…` nor a
 * header with both forms before Android 15, and a `blob:` has no header at all: such a file reached the
 * share sheet as `downloadfile`.
 */
internal object DownloadName {
    private val extended = Regex("""(?:^|;)\s*filename\*\s*=\s*([\w-]+)'[^']*'([^;\s]+)""", RegexOption.IGNORE_CASE)
    private val plain = Regex("""(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))""", RegexOption.IGNORE_CASE)

    /** The name a `Content-Disposition` gives, the one in its own charset first. */
    fun of(disposition: String?): String? {
        if (disposition == null) return null
        val own = extended.find(disposition)?.let { m ->
            // Percent codes only: a plus is a plus here.
            runCatching { URLDecoder.decode(m.groupValues[2].replace("+", "%2B"), m.groupValues[1]) }.getOrNull()
        }
        return clean(own) ?: clean(plain.find(disposition)?.let { m -> m.groupValues[1].replace(Regex("""\\(.)"""), "$1").ifEmpty { m.groupValues[2] } })
    }

    /** A name for a file in one folder: no path, no control characters, and no longer than a file system takes, its ending kept. */
    fun clean(name: String?): String? {
        val last = name?.substringAfterLast('/')?.substringAfterLast('\\')?.filterNot(Char::isISOControl)?.trim()
        if (last.isNullOrEmpty() || last == "." || last == "..") return null
        val dot = last.lastIndexOf('.')
        val end = if (dot > 0 && last.length - dot <= 12) last.substring(dot) else ""
        var stem = last.removeSuffix(end)
        while (stem.toByteArray().size + end.toByteArray().size > 200) stem = stem.substring(0, stem.offsetByCodePoints(stem.length, -1))
        return stem + end
    }

    /**
     * Run at a page's start: the name a link gives its `blob:` (`<a download>`), kept for when the download
     * reaches the app. Pages click such a link by script and often without putting it into the page, which
     * no listener hears, so `click` itself is watched too.
     */
    const val WATCH =
        "(function(){var p=HTMLAnchorElement.prototype,c=p.click;if(c.__aispace)return;" +
            "var k=function(a){if(a&&a.download&&/^blob:/.test(a.href))try{top.__aispaceNamed={url:a.href,name:a.download}}catch(e){}};" +
            "p.click=function(){k(this);return c.apply(this,arguments)};p.click.__aispace=true;" +
            "document.addEventListener('click',function(e){var t=e.target;k(t&&t.closest&&t.closest('a[download]'))},true)})();"
}
