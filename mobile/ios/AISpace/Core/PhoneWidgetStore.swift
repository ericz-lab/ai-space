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
        /// The person may have changed something since: the next look asks the Space, however new this is.
        var isDue: Bool
        var widgets: [CatalogWidget]
        /// When a widget whose app fails now last said what is kept of it.
        var kept: [String: Date] = [:]
        var notes: [String: PhoneWidgetNote] = [:]

        func widget(_ id: String) -> CatalogWidget? { widgets.first { $0.id == id } }
        func readAt(_ id: String) -> Date { kept[id] ?? readAt }
        func isNew(_ now: Date) -> Bool { !isDue && abs(now.timeIntervalSince(readAt)) < PhoneWidgetRules.shared }
    }

    /// The file, with each widget as the Space sent it: what this version cannot read is kept for the next one.
    private struct File: Codable {
        var born = UUID()
        var readAt: Date
        var isDue = false
        var kept: [String: Date] = [:]
        var notes: [String: PhoneWidgetNote] = [:]
        var widgets: Data
    }

    let directory: URL

    func content(_ space: UUID) -> Content? {
        guard let file = file(space), let list = try? JSONDecoder().decode(Lossy<CatalogWidget>.self, from: file.widgets) else { return nil }
        return Content(born: file.born, readAt: file.readAt, isDue: file.isDue, widgets: list.elements.filter { !$0.id.isEmpty }, kept: file.kept, notes: file.notes)
    }

    /// Takes an answer of `GET /api/widgets`; false when it is none. `allowed` is asked with the file held, so that
    /// nothing is written for a Space the person signed out of while the answer was on its way. `before`: the content
    /// there was when it was asked for, which must not have been removed since.
    @discardableResult
    func save(_ body: Data, at now: Date, for space: UUID, after before: UUID? = nil, allowed: () -> Bool = { true }) throws -> Bool {
        guard let all = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["widgets"] as? [[String: Any]] else { return false }
        // The Home Screen draws lists; a widget that is a page of its app is none.
        var widgets = all.filter { $0["kind"] as? String == "items" }
        try change(space) { old in
            guard allowed(), before == nil || old?.born == before else { return nil }
            var kept: [String: Date] = [:]
            if let old {
                let before = Self.objects(old.widgets)
                for (i, w) in widgets.enumerated() where w["ok"] as? Bool == false {
                    guard let id = w["id"] as? String, let last = before.first(where: { $0["id"] as? String == id }), last["ok"] as? Bool != false else { continue }
                    widgets[i] = last
                    kept[id] = old.kept[id] ?? old.readAt
                }
            }
            return File(born: old?.born ?? UUID(), readAt: now, kept: kept, notes: old?.notes.filter { $0.value.ends > now } ?? [:], widgets: try JSONSerialization.data(withJSONObject: widgets))
        }
        return true
    }

    /// Puts the card an action answered with (`{ ok, widget, … }`) in place of the one that was there.
    func replace(_ id: String, with answer: Data, at now: Date, in space: UUID, of born: UUID) throws {
        guard let card = (try? JSONSerialization.jsonObject(with: answer) as? [String: Any])?["widget"] as? [String: Any], card["id"] as? String == id else { return }
        try change(space) { old in
            guard var file = old, file.born == born else { return nil }
            var widgets = Self.objects(file.widgets)
            guard let i = widgets.firstIndex(where: { $0["id"] as? String == id }) else { return file }
            guard card["ok"] as? Bool != false else { file.isDue = true; return file }
            widgets[i] = card
            file.widgets = try JSONSerialization.data(withJSONObject: widgets)
            // The others are as old as they were; this one counts from now.
            file.kept[id] = now
            return file
        }
    }

    func note(_ note: PhoneWidgetNote?, on id: String, in space: UUID, of born: UUID) throws {
        try change(space) { old in
            guard var file = old, file.born == born else { return nil }
            file.notes[id] = note
            return file
        }
    }

    /// The next look asks the Space.
    func makeDue(_ space: UUID) throws {
        try change(space) { old in
            guard var file = old, !file.isDue else { return old }
            file.isDue = true
            return file
        }
    }

    func remove(_ space: UUID) throws {
        try SharedFiles.locked(lock) {
            let url = path(space)
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            if kept()?.pick.space == space { try FileManager.default.removeItem(at: wishPath) }
        }
    }

    // MARK: The widget a new place starts with

    private struct Wish: Codable { var pick: PhoneWidgetPick; var at: Date }
    private var wishPath: URL { directory.appendingPathComponent("next.json") }

    /// The widget the app was just asked to put on the Home Screen.
    func wish(_ pick: PhoneWidgetPick, at now: Date) throws { try SharedFiles.write(JSONEncoder().encode(Wish(pick: pick, at: now)), to: wishPath) }

    func wished(_ now: Date) -> PhoneWidgetPick? {
        kept().flatMap { abs(now.timeIntervalSince($0.at)) < 3600 ? $0.pick : nil }
    }

    private func kept() -> Wish? { (try? Data(contentsOf: wishPath)).flatMap { try? JSONDecoder().decode(Wish.self, from: $0) } }

    // MARK: The file

    private func path(_ space: UUID) -> URL { directory.appendingPathComponent("\(space.uuidString).json") }
    private var lock: URL { directory.appendingPathComponent("widgets.lock") }

    private func file(_ space: UUID) -> File? {
        (try? Data(contentsOf: path(space))).flatMap { try? JSONDecoder().decode(File.self, from: $0) }
    }

    /// Reads, changes and writes the file while no other process does; nil leaves it as it is.
    private func change(_ space: UUID, _ edit: (File?) throws -> File?) throws {
        try SharedFiles.locked(lock) {
            guard let next = try edit(file(space)) else { return }
            try SharedFiles.write(JSONEncoder().encode(next), to: path(space))
        }
    }

    private static func objects(_ data: Data) -> [[String: Any]] {
        (try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]) ?? []
    }
}
