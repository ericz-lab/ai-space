import SwiftUI

/// The Space's web panel over the tabs, with a way back: what the app does not draw itself yet.
struct WebPanelView: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var session: WebSession

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Button { model.showingWebPanel = false } label: {
                    Image(systemName: "xmark").font(.body.weight(.semibold)).frame(width: 36, height: 36)
                }
                .accessibilityLabel(Text("Close"))
                VStack(spacing: 1) {
                    Text("Web Panel").font(.subheadline.weight(.semibold)).lineLimit(1)
                    Text(verbatim: session.currentURL?.host ?? connection.url.host ?? "").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                .frame(maxWidth: .infinity)
                Button { session.reload() } label: {
                    Image(systemName: "arrow.clockwise").font(.body.weight(.medium)).frame(width: 36, height: 36)
                }
                .accessibilityLabel(Text("Reload"))
            }
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(.bar)
            PanelView(model: model, connection: connection, session: session)
        }
        .background(Theme.ground.ignoresSafeArea())
    }
}

/// The Space's own web panel: chat with agents, the inbox, tasks and the terminal, as the
/// browser has them. It is also where a sign-in to the Space's access layer happens.
struct PanelView: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var session: WebSession

    var body: some View {
        VStack(spacing: 0) {
            if !session.showsSpacePage, let host = session.currentURL?.host {
                SignInBar(host: host)
            }
            ZStack {
                Theme.ground.ignoresSafeArea()
                WebContainer(session: session)
                    .opacity(session.state.isFailure ? 0 : 1)
                WebFailure(session: session, network: model.network)
                if session.state == .connecting && session.currentURL == nil { ProgressView() }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            ProgressView(value: session.progress).progressViewStyle(.linear).tint(Theme.accent)
                .opacity(session.isLoading ? 1 : 0).frame(height: 2)
        }
        .ignoresSafeArea(.keyboard, edges: .bottom)
        // The panel downloads too (a theme export, an attachment).
        .modifier(DownloadOutcome(session: session))
    }
}

/// Says whose page is on show while the view is off the Space, on an access layer's sign-in.
struct SignInBar: View {
    let host: String

    var body: some View {
        Label { Text("Signing in at \(host)") } icon: { Image(systemName: "person.badge.key.fill") }
            .font(.footnote).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity).padding(.vertical, 6)
            .background(.bar)
    }
}

/// What a page shows in place of its content when it could not be loaded.
struct WebFailure: View {
    @ObservedObject var session: WebSession
    @ObservedObject var network: NetworkWatch

    /// Pressed, the page starts over; it is also tried again by itself, which the mark beside it shows.
    private var retry: some View {
        Button { session.reload() } label: {
            HStack(spacing: 8) {
                if session.isLoading { ProgressView().controlSize(.small).tint(.white) }
                Text("Retry")
            }
        }
        .buttonStyle(.borderedProminent)
    }

    var body: some View {
        switch session.state {
        case .unreachable where network.isOffline:
            // Not the Space's fault, and nothing to do about there.
            ContentUnavailableView {
                Label("This device is offline", systemImage: "wifi.slash")
            } description: {
                Text("The page loads by itself once there is a network.")
            } actions: {
                retry
            }
        case .unreachable(let reason) where session.isRemote:
            ContentUnavailableView {
                Label("Can't reach your computer", systemImage: "wifi.exclamationmark")
            } description: {
                Text("Check that it is on and online. This is tried again by itself.")
                Text(verbatim: reason).font(.caption).foregroundStyle(.tertiary)
            } actions: {
                retry
            }
        case .unreachable(let reason):
            ContentUnavailableView {
                // The Space's own page, or one of an app or of another site.
                Label(session.verifiesSpace ? "The Space does not answer" : "Cannot load this page", systemImage: "wifi.exclamationmark")
            } description: {
                if session.verifiesSpace { Text("This device has a network. The Space, or the way to it, may be down or starting; it is tried again by itself.") }
                Text(verbatim: reason)
            } actions: {
                retry
            }
        case .incompatible(let reason):
            ContentUnavailableView {
                Label("This address is not an ai-space panel", systemImage: "exclamationmark.triangle")
            } description: {
                Text(verbatim: reason)
            } actions: {
                retry
            }
        default:
            EmptyView()
        }
    }
}
