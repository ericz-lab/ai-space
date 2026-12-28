import UIKit
import WebKit

/// The direct path on this phone: WebKit's own WebRTC in a web view of one point nobody sees, so the app
/// carries no WebRTC library. The page only opens the two data channels and hands their messages over; the
/// frames are put together, decoded and drawn by the app (DesktopSession). One link per session, one offer.
@MainActor
final class DesktopDirectLink: NSObject, DesktopDirectPath, WKScriptMessageHandler, WKNavigationDelegate {
    var onOffer: (String) -> Void = { _ in }
    var onChunk: (Data) -> Void = { _ in }

    private var view: WKWebView?
    private var framesOpen = false
    private var inputOpen = false
    private var offer: DesktopDirectOffer?

    func start(_ offer: DesktopDirectOffer) {
        guard view == nil else { return }
        self.offer = offer
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(Weak(self), name: "link")
        let v = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: config)
        v.navigationDelegate = self
        v.isUserInteractionEnabled = false
        v.accessibilityElementsHidden = true
        v.alpha = 0.01
        view = v
        // In the window, behind everything: WebKit suspends the page of a view that is in none.
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        (scenes.first { $0.activationState == .foregroundActive } ?? scenes.first)?.keyWindow?.insertSubview(v, at: 0)
        v.loadHTMLString(Self.page, baseURL: nil)
    }

    func accept(answer: String) { run("answer(sdp)", ["sdp": answer]) }

    func acknowledge(_ text: String) -> Bool {
        guard framesOpen else { return false }
        run("frames.send(text)", ["text": text])
        return true
    }

    func input(_ text: String) -> Bool {
        guard inputOpen else { return false }
        run("input.send(text)", ["text": text])
        return true
    }

    func close() {
        framesOpen = false
        inputOpen = false
        onOffer = { _ in }
        onChunk = { _ in }
        guard let v = view else { return }
        view = nil
        v.configuration.userContentController.removeAllScriptMessageHandlers()
        v.evaluateJavaScript("pc && pc.close()") { _, _ in v.removeFromSuperview() }
    }

    private func run(_ js: String, _ arguments: [String: Any]) {
        view?.callAsyncJavaScript(js, arguments: arguments, in: nil, in: .page, completionHandler: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let offer else { return }
        run("return offer(stun, withInput)", ["stun": offer.stun, "withInput": offer.input])
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // The host notices the silence and goes back to the socket.
        framesOpen = false
        inputOpen = false
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        // A chunk is a bare string, the busiest message by far; everything else is an object.
        if let s = message.body as? String {
            if let d = Data(base64Encoded: s) { onChunk(d) }
            return
        }
        guard let o = message.body as? [String: Any] else { return }
        if let sdp = o["offer"] as? String { onOffer(sdp) }
        if let on = o["frames"] as? Bool { framesOpen = on }
        if let on = o["input"] as? Bool { inputOpen = on }
    }

    /// The content controller keeps its handlers alive; this one does not keep the link.
    private final class Weak: NSObject, WKScriptMessageHandler {
        weak var link: DesktopDirectLink?
        init(_ link: DesktopDirectLink) { self.link = link }
        func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { link?.userContentController(c, didReceive: m) }
    }

    /// The viewer's side of docs/desktop.md#how-a-session-moves-to-it, as desktop-player.ts has it: 300 ms of
    /// packet lifetime for the frames, and the candidates gathered for at most 1.5 s.
    private static let page = """
    <!doctype html><script>
    let pc, frames, input;
    const tell = (m) => webkit.messageHandlers.link.postMessage(m);
    function base64(buf) {
      const b = new Uint8Array(buf);
      if (b.toBase64) return b.toBase64();
      let s = "";
      for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768));
      return btoa(s);
    }
    async function offer(stun, withInput) {
      pc = new RTCPeerConnection({ iceServers: stun.map((urls) => ({ urls })) });
      frames = pc.createDataChannel("desktop", { ordered: true, maxPacketLifeTime: 300 });
      frames.binaryType = "arraybuffer";
      frames.onmessage = (e) => { if (typeof e.data !== "string") tell(base64(e.data)); };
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
    const answer = (sdp) => pc.setRemoteDescription({ type: "answer", sdp });
    </script>
    """
}
