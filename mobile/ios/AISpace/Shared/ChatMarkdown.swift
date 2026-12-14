import Foundation

/// Foundation parses Markdown (including GFM tables); SwiftUI Text only draws its inline
/// attributes. Preserve the presentation tree so block structure is laid out by native views.
struct ChatMarkdownNode: Identifiable {
    var id: Int
    var kind: PresentationIntent.Kind
    var text = AttributedString()
    var children: [ChatMarkdownNode] = []

    fileprivate mutating func append(_ path: ArraySlice<PresentationIntent.IntentType>, text: AttributedString) {
        guard let component = path.first else { self.text += text; return }
        if children.last?.id != component.identity {
            children.append(ChatMarkdownNode(id: component.identity, kind: component.kind))
        }
        children[children.count - 1].append(path.dropFirst(), text: text)
    }

    /// For a table row: the cell in column `index`, empty when the row has fewer cells.
    func tableCell(_ index: Int) -> AttributedString {
        children.first { $0.kind == .tableCell(columnIndex: index) }?.text ?? AttributedString()
    }

    /// For a table: how wide each column's longest cell is on one line, estimated from its
    /// characters (a CJK character or an emoji counts as two `character` widths), and at least
    /// `minimum`. A view gives a column up to this, so short columns keep their width and long
    /// ones share the rest and wrap; a low estimate only wraps a line a little early.
    func tableColumnWidths(_ count: Int, character: CGFloat, minimum: CGFloat) -> [CGFloat] {
        (0..<count).map { index -> CGFloat in
            let longest = children.map { row -> Int in
                String(row.tableCell(index).characters).unicodeScalars.reduce(0) { $0 + ($1.value >= 0x2E80 ? 2 : 1) }
            }.max() ?? 0
            return max(minimum, CGFloat(longest) * character)
        }
    }
}

enum ChatMarkdown {
    static func parse(_ source: String) -> [ChatMarkdownNode] {
        guard let parsed = try? AttributedString(markdown: source, options: .init(interpretedSyntax: .full)) else {
            return [ChatMarkdownNode(id: 0, kind: .paragraph, text: AttributedString(source))]
        }
        var root = ChatMarkdownNode(id: -1, kind: .paragraph)
        for run in parsed.runs {
            var fragment = AttributedString(parsed[run.range])
            fragment.presentationIntent = nil
            if let intent = run.presentationIntent {
                root.append(Array(intent.components.reversed())[...], text: fragment)
            } else {
                // Keep unstructured text visible, including partially streamed Markdown.
                if root.children.last?.id != -2 { root.children.append(ChatMarkdownNode(id: -2, kind: .paragraph)) }
                root.children[root.children.count - 1].text += fragment
            }
        }
        return root.children
    }
}

/// A piece of an agent's reply: Markdown text, or a picture on a line of its own
/// (`![alt](src)`), which Foundation's Markdown parser would drop to its alt text.
enum ChatMarkdownSegment: Equatable {
    case text(String)
    case image(alt: String, src: String)
}

/// Where a picture of a reply is fetched from: an http(s) URL as written, or a path on the
/// agent's machine through its conversation's image route (src/space/agents/reply-images.ts).
enum ChatImageTarget: Equatable {
    case remote(URL)
    /// A Space route (`<agent base>/sessions/:sid/image?path=`), fetched with the Space's session.
    case space(String)
}

/// The conversation a reply belongs to, so a path the agent names can be fetched: `base` is the
/// agent's route (`/api/agents/:app/:agent`, or a peer's `/api/peers/:peer/agents/:app/:agent`).
struct ChatImageSource: Equatable {
    var base: String
    var sid: String?

    func target(_ src: String) -> ChatImageTarget? {
        let raw = src.trimmingCharacters(in: .whitespaces)
        if let url = URL(string: raw), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https", url.host != nil {
            return .remote(url)
        }
        let path = raw.removingPercentEncoding ?? raw
        guard let sid, !sid.isEmpty, ChatMarkdown.isImagePath(path) else { return nil }
        return .space(ChatMarkdown.imageRoute(base: base, sid: sid, path: path))
    }

    /// A link's destination as Foundation's parser left it: a path with no scheme names a picture
    /// on the agent's machine when it ends like one; anything else is not a picture here.
    func target(link url: URL) -> ChatImageTarget? {
        guard url.scheme == nil, url.host == nil else { return nil }
        return target(url.path)
    }
}

extension ChatMarkdown {
    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp"]

    /// An absolute path ending in a picture's extension, as the Server's `replyImageType` takes one.
    static func isImagePath(_ path: String) -> Bool {
        guard path.hasPrefix("/"), !path.contains("\0"), path.count <= 1024 else { return false }
        guard let dot = path.lastIndex(of: "."), !path[dot...].contains("/") else { return false }
        return imageExtensions.contains(path[path.index(after: dot)...].lowercased())
    }

    /// `GET <base>/sessions/:sid/image?path=` with the session id and the path percent-encoded.
    static func imageRoute(base: String, sid: String, path: String) -> String {
        "\(base)/sessions/\(SpacePath.escape(sid))/image?path=\(SpacePath.escape(path))"
    }

    // One `![alt](src)` (src bare or in angle brackets, an optional "title"), anchored where the
    // scan of a line stands.
    private static let image = try! NSRegularExpression(pattern: #"[ \t]*!\[([^\]]*)\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)[ \t]*"#)

    /// The pictures a line holds when it holds nothing else.
    static func lineImages(_ line: String) -> [ChatMarkdownSegment]? {
        let ns = line as NSString
        var at = 0
        var found: [ChatMarkdownSegment] = []
        while at < ns.length, let m = image.firstMatch(in: line, options: .anchored, range: NSRange(location: at, length: ns.length - at)) {
            let alt = ns.substring(with: m.range(at: 1))
            let src = m.range(at: 2).location != NSNotFound ? ns.substring(with: m.range(at: 2)) : ns.substring(with: m.range(at: 3))
            found.append(.image(alt: alt, src: src))
            at = m.range.upperBound
        }
        return !found.isEmpty && at == ns.length ? found : nil
    }

    /// The reply cut into its text and the lines that are only pictures. Lines inside a fenced code
    /// block stay text; a picture inside a sentence stays in the text (drawn as its alt text).
    static func segments(_ source: String) -> [ChatMarkdownSegment] {
        var out: [ChatMarkdownSegment] = []
        var text: [Substring] = []
        var fence: String?
        func flush() {
            let joined = text.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append(.text(joined)) }
            text = []
        }
        for line in source.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let open = fence {
                if trimmed.hasPrefix(open) { fence = nil }
                text.append(line)
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(3))
                text.append(line)
                continue
            }
            if let images = lineImages(String(line)) {
                flush()
                out += images
            } else {
                text.append(line)
            }
        }
        flush()
        return out
    }
}
