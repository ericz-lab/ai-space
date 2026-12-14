import SwiftUI
import UIKit

/// What a reply's pictures need from the conversation showing it: the agent's route and session
/// (`ChatImageSource`, AISpace/Shared/ChatMarkdown.swift) and the Space's API, whose requests carry
/// the connection's session cookies as every other agent route's do. Without it (a reply outside a
/// chat page) only http(s) pictures load.
struct ChatImageContext {
    let source: ChatImageSource
    let api: SpaceAPI?
}

private struct ChatImageContextKey: EnvironmentKey {
    static let defaultValue: ChatImageContext? = nil
}

extension EnvironmentValues {
    /// Set by the page that shows a conversation, so a picture the agent names by its path loads.
    var chatImages: ChatImageContext? {
        get { self[ChatImageContextKey.self] }
        set { self[ChatImageContextKey.self] = newValue }
    }
}

/// Pictures of replies, fetched once and kept in memory while the app runs.
@MainActor
enum ChatImageLoader {
    private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 60
        return c
    }()

    /// For pictures on other sites: no cookie goes out and none is kept.
    private static let external: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.timeoutIntervalForRequest = 30
        return URLSession(configuration: config)
    }()

    private static func key(_ target: ChatImageTarget) -> NSString {
        switch target {
        case .remote(let url): return url.absoluteString as NSString
        case .space(let path): return "space:\(path)" as NSString
        }
    }

    static func cached(_ target: ChatImageTarget) -> UIImage? { cache.object(forKey: key(target)) }

    static func load(_ target: ChatImageTarget, api: SpaceAPI?) async -> UIImage? {
        if let hit = cached(target) { return hit }
        let data: Data?
        switch target {
        case .remote(let url):
            data = try? await external.data(from: url).0
        case .space(let path):
            data = try? await api?.data(path)
        }
        guard let data, let image = UIImage(data: data) else { return nil }
        cache.setObject(image, forKey: key(target))
        return image
    }
}

/// A picture the reply shows on a line of its own: as wide as the reply, at most 420 points tall,
/// rounded; a tap opens it full size. While it loads, or when it cannot be fetched, a small
/// placeholder carries its alt text.
struct ChatReplyImage: View {
    let alt: String
    let target: ChatImageTarget?
    let api: SpaceAPI?
    let open: (ChatImageTarget, String) -> Void
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image, let target {
                Button { open(target, alt) } label: {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 420, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(verbatim: alt))
                .accessibilityAddTraits(.isImage)
            } else {
                placeholder
            }
        }
        .task(id: target) {
            guard let target else { failed = true; return }
            image = ChatImageLoader.cached(target)
            if image != nil { return }
            failed = false
            image = await ChatImageLoader.load(target, api: api)
            failed = image == nil
        }
    }

    private var placeholder: some View {
        HStack(spacing: 6) {
            if failed { Image(systemName: "photo") } else { ProgressView().controlSize(.small) }
            if !alt.isEmpty { Text(verbatim: alt).lineLimit(2) }
        }
        .font(.footnote).foregroundStyle(.secondary)
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(Theme.solid, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.hairline))
        .accessibilityElement(children: .combine)
    }
}

/// A picture opened from a reply (its image block or a link to it).
struct ChatImageViewing: Identifiable {
    let id = UUID()
    let target: ChatImageTarget
    let alt: String
}

/// A reply's picture over the whole screen: fit to it, pinch or double-tap to zoom, Share and Close.
struct ChatImageViewer: View {
    let viewing: ChatImageViewing
    let api: SpaceAPI?
    @Environment(\.dismiss) private var dismiss
    @State private var image: UIImage?
    @State private var failed = false
    @State private var scale: CGFloat = 1
    @State private var settled: CGFloat = 1

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if let image {
                    ScrollView([.horizontal, .vertical], showsIndicators: false) {
                        Image(uiImage: image).resizable().scaledToFit()
                            .frame(width: fitted(image).width * scale, height: fitted(image).height * scale)
                    }
                    .defaultScrollAnchor(.center)
                    .gesture(MagnifyGesture()
                        .onChanged { scale = min(max(settled * $0.magnification, 1), 6) }
                        .onEnded { _ in settled = scale })
                    .onTapGesture(count: 2) {
                        withAnimation { scale = scale > 1 ? 1 : 2.5 }
                        settled = scale
                    }
                    .accessibilityLabel(Text(verbatim: viewing.alt))
                } else if failed {
                    VStack(spacing: 8) {
                        Image(systemName: "photo").font(.largeTitle)
                        if !viewing.alt.isEmpty { Text(verbatim: viewing.alt) }
                    }
                    .foregroundStyle(.secondary)
                } else {
                    ProgressView().tint(.white)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
                if let image {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: Image(uiImage: image), preview: SharePreview(viewing.alt.isEmpty ? "Picture" : viewing.alt, image: Image(uiImage: image))) {
                            Label("Share", systemImage: "square.and.arrow.up")
                        }
                    }
                }
            }
            .toolbarBackground(.visible, for: .navigationBar)
        }
        .task {
            image = await ChatImageLoader.load(viewing.target, api: api)
            failed = image == nil
        }
    }

    private var screen: CGSize {
        (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.screen.bounds.size ?? CGSize(width: 390, height: 844)
    }

    /// The picture's size fitted into the screen, no larger than it is.
    private func fitted(_ image: UIImage) -> CGSize {
        let bounds = screen
        let s = min(bounds.width / max(image.size.width, 1), bounds.height / max(image.size.height, 1), 1)
        return CGSize(width: image.size.width * s, height: image.size.height * s)
    }
}
