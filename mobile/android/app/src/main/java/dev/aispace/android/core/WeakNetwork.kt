package dev.aispace.android.core

import java.io.IOException
import java.net.URI
import java.security.cert.CertificateException
import javax.net.ssl.SSLPeerUnverifiedException

/**
 * A phone's network can swallow every answer of a moment: the connection opens, what the phone sends
 * arrives, and nothing comes back, for a minute and more, on every connection made just then
 * (docs/remote.md#a-phones-network). Nobody says so. So each try has a short end, and the next one goes out
 * on a connection of its own.
 */
object WeakNetwork {
    /** How long each try of a request waits without a byte, in milliseconds. */
    val ends = longArrayOf(4_000, 5_000, 6_000, 6_000, 6_000, 6_000)
    /** The wait before each next try. */
    val waits = longArrayOf(500, 500, 1_000, 1_000, 2_000)
    /** A read's; the last one has time for an answer that takes the Space long to make. */
    val readEnds = longArrayOf(5_000, 6_000, 30_000)

    /**
     * The same for what a page reads while it is there: a GET to the page's own address that brings no answer in
     * time is asked again, which gives its connection up. The last try has all the time the page gives it.
     * Anything but a GET is sent once, since it may have arrived.
     */
    val script = """
    (() => {
      const plain = window.fetch.bind(window), ends = [5000, 8000];
      window.fetch = async (input, init) => {
        const asked = input instanceof Request ? input : null;
        const own = new URL(asked ? asked.url : input, document.baseURI).origin === location.origin;
        if (!own || (init?.method ?? asked?.method ?? "GET").toUpperCase() !== "GET") return plain(input, init);
        const given = init?.signal ?? asked?.signal;
        for (const end of ends) {
          const mine = new AbortController();
          const pass = () => mine.abort(given.reason);
          if (given?.aborted) pass();
          else given?.addEventListener("abort", pass, { once: true });
          let late = false;
          const timer = setTimeout(() => { late = true; mine.abort(); }, end);
          try {
            return await plain(input, { ...init, signal: mine.signal });
          } catch (e) {
            given?.removeEventListener("abort", pass);
            if (!late || given?.aborted) throw e;
          } finally {
            clearTimeout(timer);
          }
        }
        return plain(input, init);
      };
    })();
    """.trimIndent()

    /** Where [script] runs, as `addDocumentStartJavaScript` takes it: the paired Space's pages and its apps'. */
    fun scriptOrigins(space: URI): Set<String> {
        val host = Urls.host(space) ?: return emptySet()
        val port = Urls.port(space)?.let { ":$it" } ?: ""
        return setOf("https://$host$port", "https://*.$host$port")
    }

    /** Whether what answered could not show that it is the host that was asked for. */
    fun isUntrusted(e: Throwable): Boolean = generateSequence(e) { it.cause }.take(8).any { it is CertificateException || it is SSLPeerUnverifiedException }

    /** Whether a failure is the network's, so that the same thing over another connection may work. */
    fun isLost(e: Throwable): Boolean = e is IOException && !isUntrusted(e)
}

/**
 * The tries of one page load over such a network. Every byte that comes puts the end of a try off, so a slow
 * page is not cut short, and one that hangs halfway is. Times are milliseconds of one clock.
 */
class PageTries(now: Long) {
    sealed class Verdict {
        data object Wait : Verdict()
        /** This try is over: the next one, after so long. */
        data class Again(val after: Long) : Verdict()
        /** As many tries as make sense in a row: say that nobody answers. */
        data object GiveUp : Verdict()
    }

    /** Which try this is, from 1. */
    var number = 1
        private set
    private var heard = now
    private var looked = now

    fun hear(now: Long) { heard = maxOf(heard, now) }

    /** One look, about every half second. */
    fun look(now: Long): Verdict {
        val slept = now - looked > NAP
        looked = now
        // The app slept meanwhile, and its connections did not live through that.
        return if (slept || now - heard >= ends[minOf(number, ends.size) - 1]) over(now) else Verdict.Wait
    }

    /** This try ended, whether nothing came or it failed at once. */
    fun over(now: Long): Verdict {
        if (number >= ends.size) return Verdict.GiveUp
        val wait = WeakNetwork.waits[minOf(number, WeakNetwork.waits.size) - 1]
        number += 1
        heard = now + wait
        looked = now
        return Verdict.Again(wait)
    }

    /** The next try begins now: its time counts from here. */
    fun opened(now: Long) {
        heard = now
        looked = now
    }

    companion object {
        val ends = longArrayOf(5_000, 5_000, 6_000, 6_000, 8_000, 10_000)
        /** Longer than this between two looks, and the app was asleep. */
        private const val NAP = 3_000L
    }
}
