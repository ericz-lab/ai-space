import Foundation

/// What the Spaces' widgets last said, one file for each Space in the App Group: the app and the widget extension
/// both read and write it. It holds content only; the sign-in is in the Keychain (ShareAccess), and the file goes
/// with it.
struct PhoneWidgetStore {
    struct Content {
        /// Of this file: a sign-out removes it, and what comes after is another.
        var born: UUID
        /// When the Space was last read.
        var readAt: Date
        /// The person may have changed something since, or a touch was sent whose answer is not here: the next look
        /// asks the Space, however new this is.
        var isDue: Bool
        fileprivate var pieces: [Piece]
        /// When a widget whose app fails now last said what is kept of it.
        var kept: [String: Date] = [:]
        var notes: [String: PhoneWidgetNote] = [:]
        /// When a touch on a widget was last over.
        var touched: [String: Date] = [:]

        /// Every one, to pick from. What is placed asks for its own alone: an extension has 30 MB for everything.
        var widgets: [CatalogWidget] { pieces.compactMap(\.widget) }
        func widget(_ id: String) -> CatalogWidget? { pieces.first { $0.id == id }?.widget }
        func readAt(_ id: String) -> Date { kept[id] ?? readAt }
        func isNew(_ now: Date) -> Bool { !isDue && abs(now.timeIntervalSince(readAt)) < PhoneWidgetRules.shared }
        /// What came of a touch is drawn before anything is asked: a Space that is slow would hold up the tick.
        func isJustTouched(_ id: String, _ now: Date) -> Bool {
            touched[id].map { abs(now.timeIntervalSince($0)) < PhoneWidgetRules.justTouched } ?? false
        }
    }

    /// One widget, as the Space sent it but for what the Home Screen never draws.
    fileprivate struct Piece: Codable {
        var id: String
        /// Its app answered.
        var ok: Bool
        var json: Data

        var widget: CatalogWidget? { try? JSONDecoder().decode(CatalogWidget.self, from: json) }

        /// Nil for a page of its app, since the Home Screen draws lists, and for what this version cannot read.
        init?(_ data: Data) {
            guard let w = try? JSONDecoder().decode(CatalogWidget.self, from: data), !w.id.isEmpty, w.kind == "items",
                  var raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
            if let first = w.cardViews?.first, let view = (raw["views"] as? [Any])?.lazy.compactMap({ $0 as? [String: Any] }).first(where: { $0["id"] as? String == first.id }) {
                raw["blocks"] = view["blocks"]
            }
            raw["views"] = nil
            raw["actions"] = nil
            if let blocks = raw["blocks"] as? [Any] {
                raw["blocks"] = blocks.map { block -> Any in
                    guard var b = block as? [String: Any] else { return block }
                    b["copy"] = nil
                    return b
                }
            }
            guard let json = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
            (id, ok, self.json) = (w.id, w.ok != false, json)
        }
    }

    private struct File: Codable {
        var born = UUID()
        var readAt: Date
        /// Since when the Space is to be asked again: a read from before that is no answer to it.
        var due: Date?
        /// Touches on their way; one that is still here when its process has ended has no answer.
        var sent: [String: Date] = [:]
        var kept: [String: Date] = [:]
        var notes: [String: PhoneWidgetNote] = [:]
        var touched: [String: Date] = [:]
        var widgets: [Piece]
    }

    let directory: URL

    func content(_ space: UUID) -> Content? {
        guard let file = file(space) else { return nil }
        return Content(born: file.born, readAt: file.readAt, isDue: file.due != nil || !file.sent.isEmpty,
                       pieces: file.widgets, kept: file.kept, notes: file.notes, touched: file.touched)
    }

    /// Takes an answer of `GET /api/widgets`; false when it is none. `allowed` is asked with the file held, so that
    /// nothing is written for a Space the person signed out of while the answer was on its way. `before`: the content
    /// there was when it was asked for, which must not have been removed since. `asked`: when that was; what a touch
    /// brought after it is newer.
    @discardableResult
    func save(_ body: Data, at now: Date, asked: Date? = nil, for space: UUID, after before: UUID? = nil, allowed: () -> Bool = { true }) throws -> Bool {
        guard let all = JSONPieces.elements(of: "widgets", in: body) else { return false }
        // One at a time: taken apart all together they are ten times as large.
        var widgets = all.compactMap { piece in autoreleasepool { Piece(piece) } }
        try change(space) { old in
            guard allowed(), before == nil || old?.born == before else { return nil }
            guard let old else { return File(readAt: now, widgets: widgets) }
            let asked = asked ?? now
            var file = old
            file.readAt = now
            file.kept = [:]
            for (i, w) in widgets.enumerated() {
                let isTouched = old.kept[w.id].map { $0 > asked } ?? false
                guard isTouched || !w.ok, let before = old.widgets.first(where: { $0.id == w.id }), before.ok else { continue }
                widgets[i] = before
                file.kept[w.id] = old.kept[w.id] ?? old.readAt
            }
            if let due = old.due, due <= asked { file.due = nil }
            file.sent = old.sent.filter { $0.value > asked }
            file.notes = old.notes.filter { $0.value.ends > now }
            file.touched = old.touched.filter { abs(now.timeIntervalSince($0.value)) < PhoneWidgetRules.justTouched }
            file.widgets = widgets
            return file
        }
        return true
    }

    /// A touch goes out. Until `settle`, or a read that was asked for later, nobody knows what it did.
    func send(_ id: String, at now: Date, in space: UUID, of born: UUID) throws {
        try change(space) { old in
            guard var file = old, file.born == born else { return nil }
            file.sent[id] = now
            return file
        }
    }

    /// What came of a touch: the card it was answered with (`{ ok, widget, … }`) in place of the one that was there,
    /// and a word about it. Without a card the Space is asked what is true (`isDue`).
    func settle(_ id: String, with answer: Data? = nil, note: PhoneWidgetNote? = nil, at now: Date, in space: UUID, of born: UUID) throws {
        let card = answer.flatMap { (try? JSONSerialization.jsonObject(with: $0) as? [String: Any])?["widget"] as? [String: Any] }
            .flatMap { try? JSONSerialization.data(withJSONObject: $0) }.flatMap(Piece.init)
        try change(space) { old in
            guard var file = old, file.born == born else { return nil }
            file.sent[id] = nil
            file.notes[id] = note
            file.touched[id] = now
            if let card, card.ok, card.id == id, let i = file.widgets.firstIndex(where: { $0.id == id }) {
                file.widgets[i] = card
                // The others are as old as they were; this one counts from now.
                file.kept[id] = now
            } else {
                file.due = now
            }
            return file
        }
    }

    /// The next look asks the Space.
    func makeDue(_ space: UUID, at now: Date) throws {
        try change(space) { old in
            guard var file = old else { return nil }
            file.due = now
            return file
        }
    }

    func remove(_ space: UUID) throws {
        try SharedFiles.locked(lock) {
            let url = path(space)
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        }
    }

    // MARK: The widget a new place starts with

    private struct Start: Codable { var pick: PhoneWidgetPick; var at: Date }
    private var startPath: URL { directory.appendingPathComponent("next.json") }

    /// The widget of a place whose setting nobody touched. iOS does not write it into the place but asks for it each
    /// time it draws, so it stays the same one for as long as a place shows it, also when it is gone.
    func start() -> PhoneWidgetPick? { starting()?.pick }

    /// The widget the app was just asked to put on the Home Screen, or the first there is. `placed`: what stands there
    /// now, nil when iOS did not say.
    func start(with pick: PhoneWidgetPick, at now: Date, placed: Set<PhoneWidgetPick>?) throws {
        if let old = starting()?.pick, placed?.contains(old) ?? true { return }
        try SharedFiles.write(JSONEncoder().encode(Start(pick: pick, at: now)), to: startPath)
    }

    /// One that nobody placed is over after an hour, or with its widget.
    func endStart(_ now: Date, placed: Set<PhoneWidgetPick>?) throws {
        guard let old = starting(), let placed, !placed.contains(old.pick) else { return }
        if abs(now.timeIntervalSince(old.at)) < 3600, content(old.pick.space)?.widget(old.pick.widget) != nil { return }
        try FileManager.default.removeItem(at: startPath)
    }

    private func starting() -> Start? { (try? Data(contentsOf: startPath)).flatMap { try? JSONDecoder().decode(Start.self, from: $0) } }

    // MARK: The file

    /// A binary property list: it holds the pieces as they are, where JSON would make each a longer text.
    private func path(_ space: UUID) -> URL { directory.appendingPathComponent("\(space.uuidString).plist") }
    private var lock: URL { directory.appendingPathComponent("widgets.lock") }

    private func file(_ space: UUID) -> File? {
        // Fifteen places may look in the same moment, and what reading leaves behind would pile up.
        autoreleasepool { (try? Data(contentsOf: path(space))).flatMap { try? PropertyListDecoder().decode(File.self, from: $0) } }
    }

    /// Reads, changes and writes the file while no other process does; nil leaves it as it is.
    private func change(_ space: UUID, _ edit: (File?) throws -> File?) throws {
        try SharedFiles.locked(lock) {
            guard let next = try edit(file(space)) else { return }
            let encoder = PropertyListEncoder()
            encoder.outputFormat = .binary
            try SharedFiles.write(encoder.encode(next), to: path(space))
        }
    }
}

/// The parts of a JSON text without taking the whole of it apart.
enum JSONPieces {
    /// The elements of the array at `key` of the outermost object, each as it is written; nil when there is none, or
    /// the text ends before it does. Whether an element is good JSON is for its reader to say.
    static func elements(of key: String, in data: Data) -> [Data]? {
        // Parts of the same bytes, not copies of them.
        places(of: key, in: data)?.map { data[(data.startIndex + $0.lowerBound)..<(data.startIndex + $0.upperBound)] }
    }

    private static func places(of key: String, in data: Data) -> [Range<Int>]? {
        data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> [Range<Int>]? in
            let name = Array("\"\(key)\"".utf8)
            var i = 0
            func at(_ c: Character) -> Bool { i < bytes.count && bytes[i] == c.asciiValue }
            func space() { while i < bytes.count, [0x20, 0x09, 0x0a, 0x0d].contains(bytes[i]) { i += 1 } }
            /// Over one value, and what it is made of; false when the text ends in it.
            func value() -> Bool {
                var depth = 0
                while i < bytes.count {
                    switch bytes[i] {
                    case UInt8(ascii: "\""):
                        i += 1
                        while i < bytes.count, bytes[i] != UInt8(ascii: "\"") { i += bytes[i] == UInt8(ascii: "\\") ? 2 : 1 }
                        guard i < bytes.count else { return false }
                    case UInt8(ascii: "{"), UInt8(ascii: "["): depth += 1
                    case UInt8(ascii: "}"), UInt8(ascii: "]"):
                        // The end of what holds a number or a word.
                        if depth == 0 { return true }
                        depth -= 1
                    case UInt8(ascii: ",") where depth == 0, UInt8(ascii: ":") where depth == 0: return true
                    default:
                        i += 1
                        continue
                    }
                    i += 1
                    if depth == 0 { return true }
                }
                return false
            }
            space()
            guard at("{") else { return nil }
            i += 1
            while true {
                space()
                let start = i
                guard at("\""), value() else { return nil }
                let isIt = bytes[start..<i].elementsEqual(name)
                space()
                guard at(":") else { return nil }
                i += 1
                space()
                if isIt { break }
                guard value() else { return nil }
                space()
                guard at(",") else { return nil }
                i += 1
            }
            guard at("[") else { return nil }
            i += 1
            var out: [Range<Int>] = []
            space()
            if at("]") { return out }
            while true {
                space()
                let start = i
                guard value(), i > start else { return nil }
                out.append(start..<i)
                space()
                if at("]") { return out }
                guard at(",") else { return nil }
                i += 1
            }
        }
    }
}
