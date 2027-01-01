import SwiftUI
import UIKit

/// The main screen of a Space: its web shell (docs/unified-shell.md) from edge to edge, with nothing of
/// the app's own over it. What stands in for it is drawn here: the first load, a page that did not
/// load, and the name of the host while the view is on an access layer's sign-in.
struct ShellView: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var session: WebSession
    @ObservedObject var fronts: SpaceFronts
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let failed = session.state.isFailure
        // A sign-in in front of the Space is a page like any other: it keeps clear of the bars and scrolls.
        let unpaired = session.state == .unpaired
        let away = session.hasContent && !failed && !unpaired && !session.showsSpacePage
        // An older Space has no page here; what it is asked for the first time is not shown before it answered,
        // or has had time to.
        let waiting = !failed && !unpaired && (!session.hasContent || (fronts.asking.contains(connection.id) && !away && !session.isSlow))
        // The Space's own sign-in card has no way to the other Spaces.
        let signIn = session.state == .authenticationRequired && !away && !waiting
        VStack(spacing: 0) {
            if away {
                HStack(spacing: 0) {
                    SignInBar(host: session.currentURL?.host ?? "")
                    spacesButton.font(.footnote).padding(.trailing, 16)
                }
                .background(.bar)
            } else if signIn {
                HStack(spacing: 0) {
                    Label { Text("Sign in to \(connection.name)").lineLimit(1) } icon: { Image(systemName: "person.badge.key.fill") }
                        .font(.footnote).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity).padding(.vertical, 6)
                    spacesButton.font(.footnote).padding(.trailing, 16)
                }
                .background(.bar)
            }
            // The shell as it was, while iOS has ended its page and it is had anew.
            let look = waiting ? session.lastLook : nil
            if !failed, session.unanswered && !waiting || look != nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(session.isRemote ? "Connecting again…" : "The Space does not answer. Trying again…").foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    spacesButton
                }
                .font(.footnote).padding(.horizontal, 16).padding(.vertical, 6)
                .background(.bar)
            }
            ZStack {
                Color(uiColor: session.pageBackground).ignoresSafeArea()
                ShellContainer(session: session)
                    .ignoresSafeArea(edges: away || signIn ? .bottom : .all)
                    .opacity(failed || unpaired ? 0 : 1)
                if let look {
                    LastLook(picture: look).ignoresSafeArea()
                } else if waiting {
                    PageWaiting(session: session)
                        .safeAreaInset(edge: .bottom) { if session.isSlow { spacesButton.padding(.bottom, 24) } }
                        // As the shell was last time, so that its page arrives in the colour that is there.
                        .background((session.ground.map { Color(hex: $0.rgb) } ?? Theme.ground).ignoresSafeArea())
                        .transition(.opacity)
                }
                if failed {
                    // Another Space may answer where this one does not.
                    WebFailure(session: session, network: model.network)
                        .safeAreaInset(edge: .bottom) { spacesButton.padding(.bottom, 24) }
                        .background(Theme.ground.ignoresSafeArea())
                }
                if unpaired {
                    UnpairedView(model: model, connection: connection)
                        .background(Theme.ground.ignoresSafeArea())
                }
            }
        }
        .ignoresSafeArea(.keyboard)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: waiting)
        .modifier(DownloadOutcome(session: session))
        .modifier(SpaceCovers(model: model, connection: connection, loader: model.loader(for: connection), scheme: scheme))
        .sheet(isPresented: $model.showingSpaces, onDismiss: { model.spacesClosed() }) {
            SpacesSheet(model: model, connection: connection).preferredColorScheme(scheme)
        }
        // The bars and the app's own screens are in the light or dark the shell is in, whatever it follows.
        .preferredColorScheme(scheme)
    }

    private var scheme: ColorScheme? { session.ground.map { $0.isDark ? .dark : .light } }

    private var spacesButton: some View {
        Button("Spaces") { model.showingSpaces = true }
    }
}

/// A picture of the shell at the size it had. It stands at the bottom, so that the line above it covers its empty
/// top and what is in it stays where it was.
private struct LastLook: View {
    let picture: UIImage

    var body: some View {
        GeometryReader { space in
            Image(uiImage: picture).resizable().aspectRatio(contentMode: .fill)
                .frame(width: space.size.width, height: space.size.height, alignment: .bottom).clipped()
        }
        .accessibilityHidden(true)
    }
}

/// What stands in for a page until it is there; after a while it says that this is not the usual.
struct PageWaiting: View {
    @ObservedObject var session: WebSession

    var body: some View {
        VStack(spacing: 14) {
            ConnectingMark()
            Text(session.isRetrying ? "Connecting again…" : "Connecting…").font(.subheadline).foregroundStyle(.secondary)
            if session.isRetrying {
                Text("Nothing came back over this network, so it is tried over a new connection.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.horizontal, 40)
            } else if session.isSlow {
                Text("This takes longer than usual: the connection is slow, or the Space is busy.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.horizontal, 40)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .combine)
    }
}

/// Hosts the shell's web view, which ends where the keyboard begins: the page is laid out in what is
/// left, so its message box stays above the keyboard and nothing is scrolled out of sight for it.
private struct ShellContainer: UIViewRepresentable {
    let session: WebSession

    func makeUIView(context: Context) -> ShellHost {
        let host = ShellHost()
        host.show(session)
        return host
    }

    func updateUIView(_ host: ShellHost, context: Context) {
        if session.webView.superview !== host { host.show(session) }
    }
}

private final class ShellHost: UIView {
    private weak var web: UIView?
    private var schemeWatch: (any UITraitChangeRegistration)?
    private weak var watched: UIWindowScene?

    func show(_ session: WebSession) {
        let web = session.webView
        subviews.forEach { $0.removeFromSuperview() }
        web.removeFromSuperview()
        web.translatesAutoresizingMaskIntoConstraints = false
        addSubview(web)
        keyboardLayoutGuide.usesBottomSafeArea = false
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: topAnchor),
            web.leadingAnchor.constraint(equalTo: leadingAnchor),
            web.trailingAnchor.constraint(equalTo: trailingAnchor),
            web.bottomAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
        ])
        self.web = web
        followSystem()
        session.start()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let watched, let schemeWatch { watched.unregisterForTraitChanges(schemeWatch) }
        watched = window?.windowScene
        schemeWatch = watched?.registerForTraitChanges([UITraitUserInterfaceStyle.self]) { [weak self] (_: UIWindowScene, _) in self?.followSystem() }
        followSystem()
    }

    /// The window is in the page's light or dark; the page itself must keep seeing the system's, or a page
    /// that follows the system would follow itself.
    private func followSystem() {
        guard let scene = window?.windowScene else { return }
        web?.overrideUserInterfaceStyle = scene.traitCollection.userInterfaceStyle
    }
}
