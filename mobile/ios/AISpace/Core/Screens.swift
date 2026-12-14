import Foundation

/// A screen as the panel defines it (docs/panel.md#screens, src/space/panel/layout.ts): entry
/// keys pinned to it, in order. The phone copies the Space's screens once and then keeps its own
/// (ScreenStore).
struct PanelScreen: Codable, Hashable, Identifiable {
    var id: String
    var name: String
    var items: [String]

    init(id: String, name: String = "", items: [String] = []) {
        self.id = id
        self.name = name
        self.items = items
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = (try? c.decode(String.self, forKey: .name)) ?? ""
        items = (try? c.decode([String].self, forKey: .items)) ?? []
    }
}

/// The operations of src/web/screens.ts, as pure functions over the whole list. A key whose entry
/// is gone keeps its place through every one of them.
enum Screens {
    static let home = "home"
    /// As many as the panel allows (MAX_SCREENS in layout.ts).
    static let limit = 20
    /// The panel's own tiles, in the order the library and a seeded home screen have them
    /// (`BUILTINS` in src/web/screens.ts). Every one is recognised: a copied screen keeps its key.
    static let builtins = ["store", "orders", "inbox", "shortcuts", "terminal", "desktop", "settings"]
    /// The built-ins the phone has a native page for, and so draws as tiles; in the panel's order.
    /// A built-in whose page comes later is added here and in `AppModel.openBuiltin`.
    static let drawnBuiltins = ["store", "orders", "inbox", "shortcuts", "terminal", "desktop", "settings"]
    static let settingsKey = "builtin:settings"

    static func builtinKey(_ id: String) -> String { "builtin:\(id)" }

    /// The built-in a link names (`orders`, `builtin:orders`), as the desktop client reads
    /// `aispace://open?app=` (desktop/electron/src/shared/open.ts `builtinOf`); nil for any other name
    /// and for one the phone has no page for.
    static func linkedBuiltin(_ name: String) -> String? {
        let id = name.hasPrefix("builtin:") ? String(name.dropFirst("builtin:".count)) : name
        return drawnBuiltins.contains(id) ? id : nil
    }

    /// The built-in a key names, when the phone draws it.
    static func drawnBuiltin(_ key: String) -> String? {
        guard key.hasPrefix("builtin:") else { return nil }
        let id = String(key.dropFirst("builtin:".count))
        return drawnBuiltins.contains(id) ? id : nil
    }
    /// How many entries of each kind a first home screen takes (SEED in screens.ts).
    static let seedApps = 8, seedAgents = 4, seedWidgets = 4

    /// The home screen of a Space that has stored no screens yet, as the panel seeds it.
    static func seed(apps: [String], agents: [String], widgets: [String]) -> [PanelScreen] {
        let items = apps.prefix(seedApps).map { "app:\($0)" } + builtins.map { "builtin:\($0)" }
            + agents.prefix(seedAgents).map { "agent:\($0)" } + widgets.prefix(seedWidgets).map { "widget:\($0)" }
        return [PanelScreen(id: home, items: items)]
    }

    private static func map(_ screens: [PanelScreen], _ id: String, _ change: (inout PanelScreen) -> Void) -> [PanelScreen] {
        screens.map { s in
            guard s.id == id else { return s }
            var copy = s
            change(&copy)
            return copy
        }
    }

    /// Adds the entry at the end of the screen; an entry already there stays where it is.
    static func pin(_ screens: [PanelScreen], _ id: String, _ key: String) -> [PanelScreen] {
        map(screens, id) { if !$0.items.contains(key) { $0.items.append(key) } }
    }

    static func unpin(_ screens: [PanelScreen], _ id: String, _ key: String) -> [PanelScreen] {
        map(screens, id) { $0.items.removeAll { $0 == key } }
    }

    static func isPinned(_ screens: [PanelScreen], _ id: String, _ key: String) -> Bool {
        screens.first { $0.id == id }?.items.contains(key) ?? false
    }

    /// Puts the entries of a group (the tiles, or the widgets, which a screen draws apart) in a
    /// new order; entries outside the group keep their places, and a key of the group that the
    /// new order leaves out stays where it was.
    static func reorder(_ screens: [PanelScreen], _ id: String, group: [String], to order: [String]) -> [PanelScreen] {
        guard Set(group) == Set(order), group.count == order.count else { return screens }
        let inGroup = Set(group)
        return map(screens, id) { s in
            var next = order.makeIterator()
            s.items = s.items.map { inGroup.contains($0) ? (next.next() ?? $0) : $0 }
        }
    }

    /// A new empty screen at the end, with an id no other screen has; nil at the limit.
    static func add(_ screens: [PanelScreen]) -> (screens: [PanelScreen], id: String)? {
        guard screens.count < limit else { return nil }
        var n = screens.count
        while screens.contains(where: { $0.id == "s\(n)" }) { n += 1 }
        return (screens + [PanelScreen(id: "s\(n)")], "s\(n)")
    }

    /// The home screen cannot be deleted; deleting a screen leaves its entries in the library.
    static func remove(_ screens: [PanelScreen], _ id: String) -> [PanelScreen] {
        id == home ? screens : screens.filter { $0.id != id }
    }

    /// Screens carry no names: they are Main, Screen 2, Screen 3… by position. (Home is the tab
    /// with the library.)
    static func title(at index: Int) -> String {
        index == 0 ? String(localized: "Main") : String(localized: "Screen \(index + 1)")
    }

    /// Whether "Add to Panel" asks which screen, as Home's long press does: with one screen it
    /// is a toggle on that screen, with several a choice of screen, each marked when it has the entry.
    static func asksForScreen(_ screens: [PanelScreen]) -> Bool { screens.count > 1 }

    /// The screens that have the entry, in their order.
    static func holding(_ screens: [PanelScreen], _ key: String) -> [String] {
        screens.filter { $0.items.contains(key) }.map(\.id)
    }
}

/// The panel's built-in tiles as entries of the catalogue (src/web/Library.tsx BUILTIN_TEXT): with
/// the Space's own icon for each when `/api/apps` sends one in `builtins`. An entry's ref is
/// `builtin/<id>`; a screen pins it by the panel's key, `builtin:<id>`.
extension Catalogue {
    /// The titles of every built-in, English and Chinese, as the panel names them.
    static let builtinTitles: [String: (en: String, zh: String)] = [
        "store": ("App Store", "应用商店"), "orders": ("Orders", "口谕"), "inbox": ("Inbox", "收件箱"),
        "shortcuts": ("Shortcuts", "快捷指令"), "terminal": ("Terminal", "终端"), "desktop": ("Remote Desktop", "远程桌面"),
        "settings": ("Settings", "设置"),
    ]

    func builtinTile(_ id: String) -> CatalogueEntry {
        let t = Self.builtinTitles[id] ?? (id, id)
        return CatalogueEntry(kind: .app, ref: "builtin/\(id)", title: t.en, i18n: ["zh": LocalizedText(title: t.zh)],
                              icon: builtinIcons[id], reach: .link)
    }

    /// The built-in tiles the phone draws, in the panel's order: they follow the apps in the library.
    var builtinTiles: [CatalogueEntry] { Screens.drawnBuiltins.map(builtinTile) }

    var settingsTile: CatalogueEntry { builtinTile("settings") }

    /// The entry a screen's key stands for, a drawn built-in among them.
    func tile(_ key: String) -> CatalogueEntry? {
        if let id = Screens.drawnBuiltin(key) { return builtinTile(id) }
        return key.hasPrefix("builtin:") ? nil : entry(key)
    }
}

extension CatalogueEntry {
    /// The built-in this entry is, when it is one of the panel's own tiles.
    var builtinID: String? {
        guard kind == .app, ref.hasPrefix("builtin/") else { return nil }
        let id = String(ref.dropFirst("builtin/".count))
        return Screens.builtins.contains(id) ? id : nil
    }

    var isSettingsTile: Bool { builtinID == "settings" }
    /// The key a screen pins it by: the panel's for a built-in tile.
    var pinKey: String { builtinID.map(Screens.builtinKey) ?? key }
}
