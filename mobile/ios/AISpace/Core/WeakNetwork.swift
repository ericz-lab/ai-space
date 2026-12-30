import Foundation

/// A phone's network can swallow every answer of a moment: the connection opens, what the phone sends
/// arrives, and nothing comes back, for a minute and more, on every connection made just then
/// (docs/remote.md#a-phones-network). Nobody says so. So each try has a short end, and the next one goes out
/// on a connection of its own.
enum WeakNetwork {
    /// How long each try of a request waits without a byte.
    static let ends: [TimeInterval] = [4, 5, 6, 6, 6, 6]
    /// The wait before each next try.
    static let waits: [TimeInterval] = [0.5, 0.5, 1, 1, 2]

    /// The same for what a page reads while it is there: a GET to the page's own address that brings no answer in
    /// time is asked again, which gives its connection up. The last try has all the time the page gives it, for an
    /// answer that takes long to make. Anything but a GET is sent once, since it may have arrived. A 401 is told to
    /// the app, which knows how to ask whether this device was removed.
    static let refused = "spaceRefused"
    static let script = """
    (() => {
      const plain = window.fetch.bind(window), ends = [5000, 8000];
      const real = async (input, init) => {
        const r = await plain(input, init);
        if (r.status === 401) window.webkit?.messageHandlers?.\(refused)?.postMessage(null);
        return r;
      };
      window.fetch = async (input, init) => {
        const asked = input instanceof Request ? input : null;
        const own = new URL(asked ? asked.url : input, document.baseURI).origin === location.origin;
        if (!own || (init?.method ?? asked?.method ?? "GET").toUpperCase() !== "GET") return real(input, init);
        const given = init?.signal ?? asked?.signal;
        for (const end of ends) {
          const mine = new AbortController();
          const pass = () => mine.abort(given.reason);
          if (given?.aborted) pass();
          else given?.addEventListener("abort", pass, { once: true });
          let late = false;
          const timer = setTimeout(() => { late = true; mine.abort(); }, end);
          try {
            return await real(input, { ...init, signal: mine.signal });
          } catch (e) {
            given?.removeEventListener("abort", pass);
            if (!late || given?.aborted) throw e;
          } finally {
            clearTimeout(timer);
          }
        }
        return real(input, init);
      };
    })();
    """

    /// Whether a failure is the network's, so that the same thing over another connection may work.
    static func isLost(_ error: Error) -> Bool {
        let e = error as NSError
        guard e.domain == NSURLErrorDomain else { return false }
        return [NSURLErrorTimedOut, NSURLErrorNetworkConnectionLost, NSURLErrorCannotConnectToHost, NSURLErrorSecureConnectionFailed,
                NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorNotConnectedToInternet].contains(e.code)
    }

    /// Whether what answered could not show that it is the host that was asked for.
    static func isUntrusted(_ error: Error) -> Bool {
        let e = error as NSError
        guard e.domain == NSURLErrorDomain else { return false }
        return [NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateHasUnknownRoot,
                NSURLErrorServerCertificateNotYetValid].contains(e.code)
    }
}

/// The tries of one page load over such a network. Every byte that comes puts the end of a try off, so a slow
/// page is not cut short, and one that hangs halfway is.
struct PageTries: Equatable {
    enum Verdict: Equatable {
        case wait
        /// This try is over: the next one, after so many seconds.
        case again(after: TimeInterval)
        /// As many tries as make sense in a row: say that nobody answers.
        case giveUp
    }

    static let ends: [TimeInterval] = [5, 5, 6, 6, 8, 10]

    /// Which try this is, from 1.
    private(set) var number = 1
    private var heard: TimeInterval
    private var looked: TimeInterval

    init(now: TimeInterval) {
        heard = now
        looked = now
    }

    mutating func hear(at now: TimeInterval) { heard = max(heard, now) }

    /// One look, about every half second.
    mutating func look(at now: TimeInterval) -> Verdict {
        defer { looked = now }
        // The app slept meanwhile, and its connections did not live through that.
        if now - looked > Silence.nap { return over(at: now) }
        return now - heard >= Self.ends[min(number, Self.ends.count) - 1] ? over(at: now) : .wait
    }

    /// This try ended, whether nothing came or it failed at once.
    mutating func over(at now: TimeInterval) -> Verdict {
        guard number < Self.ends.count else { return .giveUp }
        let wait = WeakNetwork.waits[min(number, WeakNetwork.waits.count) - 1]
        number += 1
        heard = now + wait
        looked = now
        return .again(after: wait)
    }
}
