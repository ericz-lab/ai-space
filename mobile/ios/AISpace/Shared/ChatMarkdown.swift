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
        guard let parsed = try? AttributedString(markdown: literal(source), options: .init(interpretedSyntax: .full)) else {
            return [ChatMarkdownNode(id: 0, kind: .paragraph, text: AttributedString(source))]
        }
        var root = ChatMarkdownNode(id: -1, kind: .paragraph)
        for run in parsed.runs {
            var fragment = AttributedString(parsed[run.range])
            fragment.presentationIntent = nil
            endAddress(&fragment)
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

    // Code, a link's target and a bare address: what stands in them is no emphasis.
    private static let kept = try! NSRegularExpression(pattern: #"(`+)(?:(?!\1).)*[^`]\1(?!`)|\]\([^)\s]*|https?://\S+"#)
    private static let windowsPath = try! NSRegularExpression(pattern: #"(?<![A-Za-z0-9\\])(?:[A-Za-z]:|\\\\(?:\\\\)?[A-Za-z0-9][\w.$-]*)\\(?:(?:\*{1,2}|[^\\\s:*?|`]*(?: [^\\\s:*?|\[\]`]+){0,3})\\)*"#)
    // `src/__tests__/a.ts`, `__init__.py`; the stars of `src/**/*.ts` and `**/*.ts`.
    private static let names = try! NSRegularExpression(pattern: #"(?<=[/\\])__(?=[A-Za-z0-9])|(?<![A-Za-z0-9/\\_])__(?=[A-Za-z0-9_]*[A-Za-z0-9]__(?:[/\\]|\.[A-Za-z0-9]))|(?<=[/\\])\*{1,2}(?=[/\\]|\.[A-Za-z])|(?<![\w*\\])(?:\*\*(?=[/\\]\*)|\*(?=\.[A-Za-z]))"#)

    /// The source with the marks of names and paths escaped, which Foundation's parser would take
    /// for emphasis or drop: `src/__tests__/a.ts`, `src/**/*.ts`, `C:\Users\me\.codex`. The panel's
    /// parser reads them so too (src/web/chat-markdown.ts).
    static func literal(_ source: String) -> String {
        guard source.contains("\\") || source.contains("__") || source.contains("*") else { return source }
        var fence: String?
        return source.split(separator: "\n", omittingEmptySubsequences: false).map { line -> String in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let open = fence {
                if trimmed.hasPrefix(open) { fence = nil }
                return String(line)
            }
            fence = fenceMark(trimmed)
            // Four spaces in, a line is code unless it is a list's.
            if fence != nil || (line.hasPrefix("    ") || line.hasPrefix("\t")) && trimmed.range(of: #"^(?:[-+*]|\d+[.)])\s"#, options: .regularExpression) == nil {
                return String(line)
            }
            return literalLine(String(line))
        }.joined(separator: "\n")
    }

    /// The mark that ends the code block a line begins, nil when it begins none: with a backtick
    /// after them, three are inline code (```npm install```).
    fileprivate static func fenceMark(_ trimmed: String) -> String? {
        if trimmed.hasPrefix("~~~") { return "~~~" }
        return trimmed.hasPrefix("```") && !trimmed.drop { $0 == "`" }.contains("`") ? "```" : nil
    }

    private static func literalLine(_ line: String) -> String {
        let ns = line as NSString
        var out = ""
        var at = 0
        for m in kept.matches(in: line, range: NSRange(location: 0, length: ns.length)) {
            out += escaped(ns.substring(with: NSRange(location: at, length: m.range.location - at)))
            let piece = ns.substring(with: m.range)
            out += piece.hasPrefix("](") ? "](" + escapedPaths(String(piece.dropFirst(2))) : piece
            at = m.range.upperBound
        }
        return out + escaped(ns.substring(from: at))
    }

    private static func escaped(_ text: String) -> String {
        replace(names, in: escapedPaths(text)) { $0.map { "\\\($0)" }.joined() }
    }

    /// Every backslash of a Windows path twice, as Markdown writes one; two already written are one.
    private static func escapedPaths(_ text: String) -> String {
        guard text.contains("\\") else { return text }
        return replace(windowsPath, in: text) { path in
            let server = path.hasPrefix("\\\\")
            let rest = server ? String(path.drop { $0 == "\\" }) : path
            return (server ? "\\\\\\\\" : "") + rest.replacingOccurrences(of: "\\\\", with: "\\").replacingOccurrences(of: "\\", with: "\\\\")
        }
    }

    private static func replace(_ pattern: NSRegularExpression, in text: String, _ by: (String) -> String) -> String {
        let ns = text as NSString
        var out = ""
        var at = 0
        for m in pattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: at, length: m.range.location - at)) + by(ns.substring(with: m.range))
            at = m.range.upperBound
        }
        return out + ns.substring(from: at)
    }

    // What ends a bare address in running text: a quote, a dash, Chinese, Japanese or Korean (src/web/chat-markdown.ts `BARE_URL`).
    private static let addressEnd = try! NSRegularExpression(pattern: #"[\u2013-\u2027«»\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]"#)

    /// Foundation takes all up to the next space for a bare address (`https://…”和`): the link ends where the address does.
    private static func endAddress(_ fragment: inout AttributedString) {
        let text = String(fragment.characters)
        guard let link = fragment.link, text.hasPrefix("http://") || text.hasPrefix("https://"), link == URL(string: text) else { return }
        guard let m = addressEnd.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)), let end = Range(m.range, in: text)?.lowerBound,
              let url = URL(string: String(text[..<end])) else { return }
        let cut = fragment.index(fragment.startIndex, offsetByCharacters: text.distance(from: text.startIndex, to: end))
        fragment[fragment.startIndex..<cut].link = url
        fragment[cut..<fragment.endIndex].link = nil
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
        // The drive of a Windows path reads as a scheme.
        if url.scheme?.count == 1 { return target(url.absoluteString) }
        guard url.scheme == nil, url.host == nil else { return nil }
        return target(url.path)
    }
}

extension ChatMarkdown {
    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp"]

    /// An absolute path ending in a picture's extension, as the Server's `replyImageType` takes one.
    static func isImagePath(_ path: String) -> Bool {
        guard path.hasPrefix("/") || path.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil, !path.contains("\0"), path.count <= 1024 else { return false }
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
            if let mark = fenceMark(trimmed) {
                fence = mark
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
