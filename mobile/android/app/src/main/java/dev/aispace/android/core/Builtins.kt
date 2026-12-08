package dev.aispace.android.core

/**
 * The panel's own tiles (src/web/screens.ts `BUILTINS`), keyed `builtin:<id>` on its screens. The
 * phone knows every one, so a screen copied from the panel keeps their places; it draws a tile only
 * for those it has a native page for ([drawn]). Settings is a page of the pager here, not a tile.
 *
 * To draw another one: add its id to [drawn] with its titles in [titles], and map it to its page in
 * `AppModel.openBuiltin`.
 */
object Builtins {
    /** Every built-in tile of the panel, in the order the library and a seeded home screen show them. */
    val all = listOf("store", "orders", "inbox", "shortcuts", "terminal", "desktop", "settings")

    /** The ones this client draws as tiles, because it has a page for them. */
    val drawn = listOf("store", "orders", "inbox", "shortcuts", "terminal", "desktop")

    /** English and Chinese titles, as the panel names its windows. */
    val titles: Map<String, Pair<String, String>> = mapOf(
        "store" to ("App Store" to "应用商店"),
        "orders" to ("Orders" to "口谕"),
        "inbox" to ("Inbox" to "收件箱"),
        "shortcuts" to ("Shortcuts" to "快捷指令"),
        "terminal" to ("Terminal" to "终端"),
        "desktop" to ("Remote Desktop" to "远程桌面"),
    )

    /** The tile of a built-in this client draws, with the Space's own icon for it when `/api/apps` sends one. */
    fun entry(id: String, icon: String? = null): CatalogueEntry? {
        val (en, zh) = titles[id] ?: return null
        if (id !in drawn) return null
        return CatalogueEntry(
            kind = EntryKind.builtin, ref = id, title = en,
            i18n = mapOf("zh" to LocalizedText(title = zh)), icon = icon, reach = Reach.link,
        )
    }

    /** `builtins` of `/api/apps`: each built-in's icon (a path on the Space), by id. */
    fun icons(apps: String?): Map<String, String> {
        val o = Json.obj(apps)?.obj("builtins") ?: return emptyMap()
        return o.keyList().mapNotNull { k -> o.str(k)?.takeIf { it.isNotEmpty() }?.let { k to it } }.toMap()
    }

    /** The tiles this client draws, in the panel's order. */
    fun entries(icons: Map<String, String>): List<CatalogueEntry> = drawn.mapNotNull { entry(it, icons[it]) }
}
