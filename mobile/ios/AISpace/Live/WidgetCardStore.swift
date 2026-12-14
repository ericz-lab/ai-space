import Foundation

/// One widget card's state, as the panel's card keeps it (src/web/Tiles.tsx `WidgetCard`): the
/// view on show (remembered on the phone), the page of rows, the values that just changed, the
/// point a finger rests on in a chart, a copied block, and the write-back: one action at a time,
/// a check ticked while it is on the way and rolled back after, a confirmation asked first when
/// the action wants one, the answer replacing the card, its message for 4 s, a failure for 6 s.
@MainActor
final class WidgetCardStore: ObservableObject {
    struct Note: Equatable {
        var error: Bool
        var text: String
    }

    struct Asking: Equatable {
        var text: String
        var label: String
        var action: WidgetAction
        var value: String?
    }

    struct Flash: Equatable {
        var key: String
        var marks: [BlockChange?]
        var n: Int
    }

    /// A finger on a trend: which block (0 is the hero) of which view, and which point.
    struct Hover: Equatable {
        var key: String
        var block: Int
        var point: Int
    }

    @Published private(set) var viewID: String?
    @Published var page = 0
    @Published private(set) var busy: String?
    @Published private(set) var ticked: Set<String> = []
    @Published private(set) var note: Note?
    @Published private(set) var asking: Asking?
    @Published private(set) var refreshing = false
    @Published var draft = ""
    @Published private(set) var flash: Flash?
    @Published var hover: Hover?
    @Published private(set) var copied: Int?

    private let post: (String, [String: Any]) async -> WidgetAnswer
    private let sleep: (Double) async -> Void
    private let copyText: (String) -> Void
    private let defaults: UserDefaults
    private var prev: (key: String, blocks: [WidgetBlock])?
    private var noteGen = 0, flashGen = 0, copyGen = 0
    /// The card after a write: the caller puts it in place of the one on show.
    var onUpdate: (CatalogWidget) -> Void = { _ in }

    init(api: SpaceAPI?, defaults: UserDefaults = .standard,
         post: ((String, [String: Any]) async -> WidgetAnswer)? = nil,
         sleep: ((Double) async -> Void)? = nil, copyText: @escaping (String) -> Void = { _ in }) {
        self.defaults = defaults
        self.copyText = copyText
        self.sleep = sleep ?? { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
        self.post = post ?? { path, body in
            guard let api else { return .failed("no Space") }
            do {
                let r = try await api.answer("POST", path, json: body)
                return WidgetAnswer.decode(status: r.status, data: r.data)
            } catch {
                return .failed(error.localizedDescription)
            }
        }
    }

    // MARK: Views

    /// The view on show among the card's views: the one chosen last on this phone, else the first.
    func view(of w: CatalogWidget) -> WidgetViewDef? {
        guard let views = w.cardViews else { return nil }
        let id = viewID ?? WidgetViewChoice.load(w.id, ids: views.map(\.id), defaults: defaults)
        return views.first { $0.id == id } ?? views.first
    }

    /// The blocks on show: the chosen view's, else the card's own.
    func blocks(of w: CatalogWidget) -> [WidgetBlock] {
        if let v = view(of: w) { return v.blocks }
        return w.ok == false ? [] : (w.blocks?.elements ?? [])
    }

    func choose(_ id: String, on w: CatalogWidget) {
        viewID = id
        page = 0
        hover = nil
        WidgetViewChoice.save(w.id, view: id, defaults: defaults)
    }

    // MARK: Changed values

    /// Called with each payload drawn: a value that changed since the last payload of the same
    /// view flashes once, for 1.3 s; not on the first one.
    func observe(_ blocks: [WidgetBlock], key: String) {
        let p = prev
        prev = (key, blocks)
        guard let p, p.key == key, p.blocks != blocks else { return }
        let marks = WidgetInteract.blockChanges(p.blocks, blocks)
        guard marks.contains(where: { $0 != nil }) else { return }
        flashGen += 1
        let gen = flashGen
        flash = Flash(key: key, marks: marks, n: (flash?.n ?? 0) + 1)
        Task { [weak self] in
            await self?.sleep(1.3)
            if self?.flashGen == gen { self?.flash = nil }
        }
    }

    func mark(_ index: Int, key: String) -> BlockChange? {
        guard let flash, flash.key == key, flash.marks.indices.contains(index) else { return nil }
        return flash.marks[index]
    }

    // MARK: Copy

    func copy(_ text: String, block: Int) {
        copyText(String(text.prefix(WidgetAction.maxCopy)))
        copyGen += 1
        let gen = copyGen
        copied = block
        Task { [weak self] in
            await self?.sleep(1.5)
            if self?.copyGen == gen { self?.copied = nil }
        }
    }

    // MARK: Writes

    /// Whether the card's controls work: a widget of this Space that answered.
    static func acts(_ w: CatalogWidget) -> Bool { w.peer == nil && w.ok != false }

    /// A control touched: asked first when it wants a confirmation, else sent.
    func request(_ a: WidgetAction, value: String? = nil, on w: CatalogWidget) async {
        guard Self.acts(w), busy == nil, asking == nil else { return }
        guard w.declaredActions.contains(a.id) else { return }
        note = nil
        if let confirm = a.confirm?.text(), !confirm.isEmpty {
            asking = Asking(text: confirm, label: a.label.text(), action: a, value: value)
            return
        }
        await perform(a, value: value, on: w)
    }

    /// The confirmation's answer: the action goes on Yes, nothing happens on Cancel.
    func answer(_ ok: Bool, on w: CatalogWidget) async {
        guard let ask = asking else { return }
        asking = nil
        if ok { await perform(ask.action, value: ask.value, on: w) }
    }

    /// The card's input sent with what is typed; the field empties when the action succeeded.
    func submit(_ input: WidgetAction, on w: CatalogWidget) async {
        let v = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !v.isEmpty else { return }
        await request(input, value: v, on: w)
    }

    private func perform(_ a: WidgetAction, value: String?, on w: CatalogWidget) async {
        // The card may have changed while its confirmation was up: send only what it still has.
        guard busy == nil, Self.acts(w), w.declaredActions.contains(a.id) else { return }
        if a.kind == .check { ticked.insert(a.id) }
        busy = a.id
        let answer = await post(WidgetRequest.path(app: w.app, name: w.name, "action"), WidgetRequest.actionBody(a.id, value: value))
        busy = nil
        if a.kind == .check { ticked.remove(a.id) }
        switch answer {
        case .failed(let error):
            show(Note(error: true, text: String(format: String(localized: "Failed: %@"), error)))
        case .ok(let widget, let message):
            if a.kind == .input { draft = "" }
            onUpdate(widget)
            if let m = WidgetRequest.message(message) { show(Note(error: false, text: m)) }
        }
    }

    /// Asks the app for its state now, from the time on the card.
    func refresh(_ w: CatalogWidget) async {
        guard Self.acts(w), !refreshing else { return }
        refreshing = true
        let answer = await post(WidgetRequest.path(app: w.app, name: w.name, "refresh"), [:])
        refreshing = false
        switch answer {
        case .ok(let widget, _): onUpdate(widget)
        case .failed(let error): show(Note(error: true, text: String(format: String(localized: "Failed: %@"), error)))
        }
    }

    private func show(_ n: Note) {
        noteGen += 1
        let gen = noteGen
        note = n
        Task { [weak self] in
            await self?.sleep(n.error ? 6 : 4)
            if self?.noteGen == gen { self?.note = nil }
        }
    }
}
