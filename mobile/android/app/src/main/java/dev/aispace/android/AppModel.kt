package dev.aispace.android

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import dev.aispace.android.core.AgentGroups
import dev.aispace.android.core.CatalogueCache
import dev.aispace.android.core.CatalogueEntry
import dev.aispace.android.core.CreatedApp
import dev.aispace.android.core.LocalPages
import dev.aispace.android.core.StoreRules
import dev.aispace.android.live.AppAdmin
import dev.aispace.android.live.CatalogChange
import dev.aispace.android.live.CatalogStore
import dev.aispace.android.core.ChatRoute
import dev.aispace.android.core.ChatTurns
import dev.aispace.android.core.Connection
import dev.aispace.android.core.ConnectionRules
import dev.aispace.android.core.ConnectionStore
import dev.aispace.android.core.DeepLink
import dev.aispace.android.core.DeviceCredential
import dev.aispace.android.core.EntryKind
import dev.aispace.android.core.PhoneWidgetStore
import dev.aispace.android.core.QuickAction
import dev.aispace.android.core.SpaceWidgets
import dev.aispace.android.core.ScreenStore
import dev.aispace.android.core.Screens
import dev.aispace.android.core.ShellAddress
import dev.aispace.android.core.ShellRail
import dev.aispace.android.core.ShellSupport
import dev.aispace.android.core.SpaceHosts
import dev.aispace.android.core.SpaceTraces
import dev.aispace.android.core.SpaceState
import dev.aispace.android.core.Lang
import dev.aispace.android.core.VoiceLanguage
import dev.aispace.android.live.AccountStore
import dev.aispace.android.live.AppPaths
import dev.aispace.android.live.BackdropStore
import dev.aispace.android.live.CatalogueLoader
import dev.aispace.android.live.ChatStore
import dev.aispace.android.live.NetworkWatch
import dev.aispace.android.live.OmniboxStore
import dev.aispace.android.live.PairingFlow
import dev.aispace.android.live.PhoneWidgets
import dev.aispace.android.live.IconStore
import dev.aispace.android.live.LoaderStatus
import dev.aispace.android.live.SettingsLoader
import dev.aispace.android.live.DeskPrefsText
import dev.aispace.android.live.DesktopStore
import dev.aispace.android.live.TerminalStore
import dev.aispace.android.ui.theme.Appearance
import dev.aispace.android.ui.theme.ThemePreset
import dev.aispace.android.core.ThemeFile
import dev.aispace.android.core.ThemeMode
import dev.aispace.android.core.ThemePreferences
import dev.aispace.android.core.MicAccess
import dev.aispace.android.web.OldConnections
import dev.aispace.android.web.SpaceProfile
import dev.aispace.android.web.WebSession
import dev.aispace.android.web.openAppSettings
import dev.aispace.android.widget.SpaceWidget
import dev.aispace.android.widget.WidgetJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.CancellationException
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.Urls
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import org.json.JSONObject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.net.URI
import java.util.UUID

/** Home is everything the Space has; Panel is this phone's screens; Settings is the Space's settings and the phone's own. */
enum class MainTab { Home, Panel, Settings }

/**
 * The pages the app swipes through, left to right: Home, each screen, Settings. A screen's page is its
 * id; these two are not screen ids (those are letters, digits, - and _ only).
 */
object Pager {
    const val HOME = "#home"
    const val SETTINGS = "#settings"
}

/**
 * The page on show in the pager, as an object of its own. Kept apart from AppModel so a swipe, which
 * changes it, recomposes the pager only and not every page (cdad4b0).
 */
class PagerPosition {
    private val state = MutableStateFlow(Screens.home)
    val id: StateFlow<String> = state.asStateFlow()
    fun move(to: String) { state.value = to }
}

/** A page of the Space drawn by the app, over the tabs (iOS HubPage). */
sealed class HubPage {
    data object Inbox : HubPage()
    data object Tasks : HubPage()
    data object ModelUsage : HubPage()
    data object AppUsage : HubPage()
    data object AppModels : HubPage()
    data object Events : HubPage()
    data object Packages : HubPage()
    data object Feedback : HubPage()
    data object MachineClis : HubPage()
    data object Gateway : HubPage()
    data object Terminal : HubPage()
    data object Desktop : HubPage()
    /** The App Store, on an app's details when [app] names one. */
    data class Store(val app: String? = null) : HubPage()
    data object Shortcuts : HubPage()
    /**
     * Orders, the agent command desk; [open] starts it on a view or screen: `board`, `scheduled`,
     * `new`, `settings`, `order:<id>` (that order's topic), `<topic>` or `<topic>/<delegation>`.
     */
    data class Orders(val open: String? = null) : HubPage()
    /** The agents to talk to, or one agent's conversation by its catalogue key. */
    data class Chat(val agent: String?) : HubPage()
}

/** What the app says when it was asked to put a widget on the home screen and the system's dialog did not come. */
sealed class WidgetAdding {
    data class ByHand(val title: String) : WidgetAdding()
    data object Gone : WidgetAdding()
    data object NoAnswer : WidgetAdding()
}

/** An app's page on show over the tabs. */
class OpenPage(
    /** The catalogue entry it was opened from, when there is one (for the pin to the home screen). */
    val key: String?,
    val title: String,
    val connection: UUID,
    val session: WebSession,
    /** The launcher page the tab was opened from: Home, a screen or Settings. */
    val originPage: String,
) {
    val id: UUID = UUID.randomUUID()

    /** The app's name; the page's own title for a tab opened by its address alone, else its host. */
    val shownTitle: String
        @Composable get() = title.ifEmpty { session.pageTitle.collectAsState().value.ifEmpty { Urls.host(session.home) ?: session.home.toString() } }
}

/**
 * The app's state: saved Spaces, the catalogue, web sessions and screens of each, and what is on show.
 * One per process (held by [AISpaceApplication]), so an activity recreated by a rotation or a theme
 * change finds its Spaces, tabs and shells as they were. Leaving a Space keeps its sign-in; signing out
 * or removing it discards it.
 *
 * View state is Compose snapshot state, read by the composables directly; everything here runs on the
 * main thread.
 */
class AppModel(private val context: Context) {
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val prefs: SharedPreferences = context.getSharedPreferences("app", Context.MODE_PRIVATE)

    /** The view the reader last chose on each widget card, on this device (the panel's `panel-widget-views`). */
    val widgetViews = dev.aispace.android.core.WidgetViewChoice(
        { prefs.getString(dev.aispace.android.core.WidgetViewChoice.KEY, null) },
        { prefs.edit().putString(dev.aispace.android.core.WidgetViewChoice.KEY, it).apply() },
    )

    val store = ConnectionStore(AppPaths.connections)
    val screens = ScreenStore(AppPaths.screens)
    private val cache = CatalogueCache(AppPaths.caches)

    var selectedID by mutableStateOf<UUID?>(null)
        private set

    /** Where the pager stands, observed by the pager alone. */
    val pager = PagerPosition()

    /**
     * The page on show: [Pager.HOME], a screen's id, or [Pager.SETTINGS]. The app opens on the first
     * screen of the panel (74344ce); the library is one swipe to its left.
     */
    var pagerID: String
        get() = pager.id.value
        set(value) {
            pager.move(value)
            if (value != Pager.HOME && value != Pager.SETTINGS) homePage = value
        }

    /** This phone's own display choices, kept in the app's preferences. */
    var appearance by mutableStateOf(Appearance.of(prefs.getString("appearance", null)))
        private set
    fun updateAppearance(value: Appearance) {
        appearance = value
        // The theme on show is kept with the mode: without one, a stored mode reads as Aurora (ThemeFile.initialPresetId).
        prefs.edit().putString("appearance", value.name).putString("theme", themeID).apply()
    }

    /**
     * The theme this phone is drawn in, by the id of one of the panel's presets: Window Light for a
     * phone that never chose one, what it showed before for one that did (ThemeFile.initialPresetId).
     */
    var themeID by mutableStateOf(ThemeFile.initialPresetId(prefs.getString("theme", null), prefs.contains("appearance")))
        private set
    val theme: ThemePreset get() = ThemePreset.named(themeID)
    fun updateTheme(id: String) {
        themeID = id
        prefs.edit().putString("theme", id).apply()
    }

    /** The operator's adjustments per mode (Settings › Appearance › Customize), kept as the theme file's `overrides`. */
    var themeAdjustments by mutableStateOf(ThemeFile.readStoredOverrides(prefs.getString("themeOverrides", null), ThemePreferences()))
        private set
    fun updateThemeAdjustments(value: ThemePreferences) {
        themeAdjustments = value
        prefs.edit().putString("themeOverrides", ThemeFile.storeOverrides(value)).putString("theme", themeID).apply()
    }

    /** This phone's appearance in the panel's theme file terms, for Export. */
    val themePreferences: ThemePreferences
        get() = themeAdjustments.copy(
            mode = when (appearance) {
                Appearance.System -> ThemeMode.System
                Appearance.Light -> ThemeMode.Light
                Appearance.Dark -> ThemeMode.Dark
            },
            presetId = themeID,
        )

    /** Takes an imported theme file whole: mode, theme and adjustments. */
    fun applyThemePreferences(value: ThemePreferences) {
        updateTheme(value.presetId)
        updateThemeAdjustments(value)
        updateAppearance(Appearance.of(value.mode.id))
    }

    /** Draws the app in a theme for this launch without keeping it (DebugLaunch): the saved choice is the operator's. */
    internal fun overrideTheme(id: String) {
        themeID = id
    }

    var showsWidgets by mutableStateOf(!prefs.getBoolean("hidesWidgets", false))
        private set
    fun updateShowsWidgets(value: Boolean) {
        showsWidgets = value
        prefs.edit().putBoolean("hidesWidgets", !value).apply()
    }

    /** The desk pet along the bottom of the pages (docs/app-spec.md#space-mood), and how big it is. */
    var showsPet by mutableStateOf(!prefs.getBoolean("hidesPet", false))
        private set
    fun updateShowsPet(value: Boolean) {
        showsPet = value
        prefs.edit().putBoolean("hidesPet", !value).apply()
    }

    var petSize by mutableStateOf(dev.aispace.android.core.PetSize.of(prefs.getString("petSize", null)))
        private set
    fun updatePetSize(value: dev.aispace.android.core.PetSize) {
        petSize = value
        prefs.edit().putString("petSize", value.id).apply()
    }

    /**
     * A screenshot taken while the app is on screen, offered to the Space's capture targets (Android 14
     * and later tell the app, `Activity.ScreenCaptureCallback`; MainActivity hands it here).
     */
    val capture = dev.aispace.android.live.ScreenshotCapture(
        scope,
        object : dev.aispace.android.live.ChatPrefs {
            override fun get(key: String): String? = prefs.getString(key, null)
            override fun set(key: String, value: String) = prefs.edit().putString(key, value).apply()
        },
        dev.aispace.android.live.CapturePicture::prepare,
    ).also { c ->
        c.source = dev.aispace.android.live.MediaScreenshots(context)
        c.openPage = { url, title -> openCaptured(url, title) }
    }

    /** Pictures shared to the app and not yet kept by a Space (Settings › Pending Shares). */
    val sharedCaptureStore = dev.aispace.android.core.SharedCaptureStore(java.io.File(context.filesDir, "shared-captures"))

    /** The editor of a shared picture over the saved Spaces, each reached with its own profile's cookies. */
    fun sharedCaptures(scope: CoroutineScope) = dev.aispace.android.live.SharedCaptureModel(
        scope,
        sharedCaptureStore,
        spacesOf = { store.connections.value },
        load = { dev.aispace.android.live.SharedCaptureModel.load(loader(it).api) },
        upload = { space, item, picture, target -> dev.aispace.android.live.SharedCaptureModel.upload(loader(space).api, item, picture, target) },
        prepare = { dev.aispace.android.live.CapturePicture.prepare(it)?.data },
    )

    fun screenshotTaken() {
        capture.use(selected?.let { loader(it).api })
        capture.screenshotTaken()
    }

    /** The page of what a capture target kept ("Spark #12"): in the app when it is one of the Space's pages. */
    fun openCaptured(url: String, title: String) {
        val connection = selected ?: return
        val target = dev.aispace.android.core.Urls.resolve(connection.url, url) ?: return
        afterHub { open(target, title, null, connection) }
    }

    /** A tap on the desk pet: the conversation of the agent the Space's mood points at, or the inbox. */
    fun openPet(open: dev.aispace.android.core.SpaceMood.Open) {
        when (open.kind) {
            "inbox" -> handle(DeepLink.Inbox)
            "chat" -> open.agent?.let { handle(DeepLink.Chat(it, null)) }
        }
    }

    /**
     * What voice input is transcribed in (VoiceLanguage): "" the app's language, "auto" detect, or
     * a code. Settings › General › Voice language.
     */
    var voiceLanguage by mutableStateOf(VoiceLanguage.setting(prefs.getString(VoiceLanguage.PREFERENCE, null)))
        private set
    fun updateVoiceLanguage(value: String) {
        voiceLanguage = VoiceLanguage.setting(value)
        prefs.edit().putString(VoiceLanguage.PREFERENCE, voiceLanguage).apply()
    }

    /** The `language` a recording starting now sends; empty lets the provider detect it. */
    val voiceLanguageCode: String get() = VoiceLanguage.code(voiceLanguage, Lang.current)

    /** The actions on the screens, asked for by a long press on a screen. */
    var showingScreenMenu by mutableStateOf(false)
    var query by mutableStateOf("")

    /**
     * The screen the Panel tab opens on: the one last shown. Not snapshot state, as the page on show is
     * not: it changes with every swipe, and the views read it only when acted on.
     */
    var homePage: String = Screens.home
        private set

    /** The Space's web panel over the tabs: the sign-in, package installs and what the app does not draw. */
    private var showingWebPanelState by mutableStateOf<Boolean>(false)
    var showingWebPanel: Boolean
        get() = showingWebPanelState
        set(value) {
            showingWebPanelState = value
            usageChanged()
        }
    /** A page of the Space drawn by the app, over the tabs. */
    private var hubPageState by mutableStateOf<HubPage?>(null)
    var hubPage: HubPage?
        get() = hubPageState
        set(value) {
            hubPageState = value
            usageChanged()
        }
    /** The screen whose entries are being rearranged, in a sheet. */
    var editingScreen by mutableStateOf<String?>(null)
    var confirmingDeleteScreen by mutableStateOf(false)
    var confirmingResetScreens by mutableStateOf(false)
    private var pageState by mutableStateOf<OpenPage?>(null)
    var page: OpenPage?
        get() = pageState
        set(value) {
            pageState = value
            usageChanged()
        }
    /** Retained web pages, isolated by Space; returning home does not close a tab. */
    val appTabs = mutableStateListOf<OpenPage>()
    var showingAdd by mutableStateOf(false)

    /** The app's own sheet over the shell: the saved Spaces, and what is kept on this phone. */
    var showingSpaces by mutableStateOf(false)
    var confirmingSignOut by mutableStateOf(false)

    /** Set when the web panel was opened to sign in, so a finished sign-in closes it again. */
    private var closeWebPanelAfterSignIn = false
    /** A link that arrived before the Space it was opened in said what it has (its catalogue, the shell). */
    private var pendingLink: Pair<DeepLink, UUID>? = null

    /** Hands an address to the system browser; every way out of the app goes through here. */
    var openInBrowser: (URI) -> Unit = { url ->
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url.toString())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try { context.startActivity(intent) } catch (_: ActivityNotFoundException) { }
    }

    private val loaders = HashMap<UUID, CatalogueLoader>()
    private val icons = HashMap<UUID, IconStore>()
    private val settings = HashMap<UUID, SettingsLoader>()
    private val chats = HashMap<String, ChatStore>()
    private val agentStates = HashMap<UUID, dev.aispace.android.live.AgentStates>()
    private val omniboxes = HashMap<UUID, OmniboxStore>()
    private val terminals = HashMap<UUID, TerminalStore>()
    private val desktops = HashMap<UUID, DesktopStore>()
    private val backdrops = HashMap<UUID, BackdropStore>()
    private val panels = HashMap<UUID, WebSession>()
    private val shells = mutableStateMapOf<UUID, WebSession>()
    private val shellSupports = mutableStateMapOf<UUID, ShellSupport>()
    /** Spaces asked in this launch whether they have the shell; the question is over, whatever came of it. */
    private val shellAsked = mutableStateMapOf<UUID, Boolean>()
    private val shellAsking = HashSet<UUID>()
    /** The rail's pinned entries of each Space with the shell, for the launcher's shortcuts. */
    private val rails = HashMap<UUID, List<String>>()
    private val profiles = HashMap<UUID, SpaceProfile>()
    private val oldConnections = HashMap<UUID, OldConnections>()

    /** Spaces whose computer does not let this phone in, or not any more: a new code is the way back. */
    private val unpairedSpaces = mutableStateMapOf<UUID, Boolean>()
    fun isUnpaired(connection: Connection): Boolean = unpairedSpaces[connection.id] == true

    /** Connecting to a computer by its code, over everything else, while it is on show. */
    var pairing by mutableStateOf<PairingFlow?>(null)
        private set

    /** The widgets on the phone's home screen. They live without a page or an activity of this app. */
    val phoneWidgets = PhoneWidgets(
        PhoneWidgetStore(AppPaths.widgets),
        spaces = { store.connections.value },
        api = { c -> SpaceApi(c.url, { url -> webViewReady(); profile(c.id).cookies.header(url) }, isRemote = c.isPaired, sendsOnce = true) },
        isSigningOut = { isSigningOut(it) },
        draw = { SpaceWidget.draw(context, it) },
        notSaved = { context.getString(R.string.home_widget_not_saved) },
    )

    /** Set by the activity, which loads WebView itself once its first frame is up ([SpaceProfile.warmUp]). */
    var hasActivity = false

    /**
     * The cookies are WebView's. In a process a widget started nobody has loaded it, so that is done here, on the main
     * thread as it wants; while the app opens it is left to the activity, whose first frame would wait for it.
     */
    private suspend fun webViewReady() = withContext(Dispatchers.Main) {
        if (hasActivity) withTimeoutOrNull(10_000) { SpaceProfile.awaitReady() }
        SpaceProfile.warmUp()
    }

    /** The steps to add a widget by hand, or why it cannot be added, over the page. */
    var addingWidget by mutableStateOf<WidgetAdding?>(null)
    private var isAddingWidget = false

    /** A tap on the shell's page: the system's own dialog with the widget in it, or the steps where the launcher has none. */
    fun addWidget(connection: Connection, id: String) {
        if (isAddingWidget) return
        isAddingWidget = true
        scope.launch {
            try {
                val listed = phoneWidgets.list(connection)
                val widget = (listed as? PhoneWidgets.Listed.Widgets)?.widgets?.firstOrNull { it.id == id }
                addingWidget = when {
                    listed !is PhoneWidgets.Listed.Widgets -> WidgetAdding.NoAnswer
                    widget == null -> WidgetAdding.Gone
                    SpaceWidget.pin(context, connection, widget) -> null
                    else -> WidgetAdding.ByHand(widget.displayTitle())
                }
            } finally {
                isAddingWidget = false
            }
        }
    }

    /** A row's page, tapped on the home screen: as the app opens any link of the Space it is of. */
    fun openFromWidget(space: UUID, url: URI) {
        val connection = store.connection(space) ?: return
        if (selected?.id != space) select(space)
        scope.launch {
            // Which hosts are the Space's is known by its catalogue.
            withTimeoutOrNull(8_000) { loader(connection).catalogue.first { it != null } }
            if (selected?.id == space) open(url, "", null, connection)
        }
    }

    val network = NetworkWatch(context).also { it.onChange = { networkChanged() } }
    /** Whether the app is in sight; true from its start, when there is nothing to look after yet. */
    private var inFront = true

    init {
        // Downloads are handed to the share sheet and not kept: what an earlier launch left goes.
        AppPaths.downloads.deleteRecursively()
        selectedID = store.defaultConnection?.id
        // The web profiles of Spaces removed in an earlier launch: WebView keeps a profile it has loaded
        // in this process, so their files go before any profile is loaded, once the first frame is up.
        SpaceProfile.schedule(context) { store.connections.value.flatMap { listOf(it.id, LocalPages.profile(it.id)) } }
        screens.records.onEach { publishQuickActions() }.launchIn(scope)
    }

    /** The tab the page on show belongs to; choosing Panel returns to the screen last shown. */
    var tab: MainTab
        get() = when (pagerID) {
            Pager.HOME -> MainTab.Home
            Pager.SETTINGS -> MainTab.Settings
            else -> MainTab.Panel
        }
        set(value) {
            pagerID = when (value) {
                MainTab.Home -> Pager.HOME
                MainTab.Settings -> Pager.SETTINGS
                MainTab.Panel -> {
                    val c = selected
                    if (c != null && screens.screens(c.id).any { it.id == homePage }) homePage else Screens.home
                }
            }
        }

    // Spaces

    private var usageJob: Job? = null
    private var usageActive = false
    private data class UsageVisit(val api: SpaceApi, val device: String, val session: String, val app: String?)
    private var usageVisit: UsageVisit? = null

    private var usageSequence = 0L

    private fun usageBody(visit: UsageVisit, active: Boolean) = JSONObject()
        .put("deviceId", visit.device).put("client", "android")
        .put("session", visit.session).put("active", active)
        .put("app", visit.app ?: JSONObject.NULL).put("sequence", ++usageSequence)

    private fun closeUsage() {
        val visit = usageVisit ?: return
        usageVisit = null
        scope.launch {
            try { visit.api.send("POST", "/api/panel/usage/device", usageBody(visit, false)) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* Best effort; never replay an offline visit. */ }
        }
    }

    fun setUsageActive(active: Boolean, restart: Boolean = false) {
        if (!restart && usageActive == active) return
        usageActive = active
        usageJob?.cancel()
        usageJob = null
        closeUsage()
        if (!active) return
        usageJob = scope.launch {
            while (true) {
                sendUsageBeat()
                delay(30_000)
            }
        }
    }

    private val usageApp: String?
        get() {
            val c = selected ?: return null
            // An app on show in the shell's frame is in use as one in a tab is.
            val current = page ?: return if (hubPage == null && shellSupport(c) == ShellSupport.Yes) shells[c.id]?.currentUrl?.value?.let { ShellAddress.app(it) } else null
            if (showingWebPanel || hubPage != null || current.connection != c.id) return null
            val target = current.session.webView.url?.let { runCatching { URI(it) }.getOrNull() } ?: current.session.home
            if (ConnectionRules.sameOrigin(target, current.session.home) &&
                (target.path == current.session.home.path || target.path.startsWith(current.session.home.path.trimEnd('/') + "/"))) {
                current.key?.takeIf { it.startsWith("app:") }?.let { return it.removePrefix("app:") }
            }
            val matches = loaders[c.id]?.catalogue?.value?.apps.orEmpty().filter { app ->
                val base = app.pageURL(c.url) ?: return@filter false
                ConnectionRules.sameOrigin(base, target) && (target.path == base.path || target.path.startsWith(base.path.trimEnd('/') + "/"))
            }
            return matches.singleOrNull()?.ref
        }

    private fun usageDevice(api: SpaceApi): String {
        val prefs = context.getSharedPreferences("device-usage", Context.MODE_PRIVATE)
        val key = api.base.toString()
        return prefs.getString(key, null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString(key, it).apply()
        }
    }

    private suspend fun sendUsageBeat() {
        if (!usageActive) return
        val api = selected?.let { loader(it).api }
        if (usageVisit?.api?.base != api?.base) closeUsage()
        if (api == null) return
        val opened = usageVisit?.app != usageApp
        val visit = usageVisit?.copy(app = usageApp)
            ?: UsageVisit(api, usageDevice(api), UUID.randomUUID().toString(), usageApp)
        usageVisit = visit
        // The shell counts the opening of an app in its frame itself.
        if (opened && visit.app != null && page != null) recordUsageOpen(api, visit.app)
        val body = usageBody(visit, true)
        try { api.send("POST", "/api/panel/usage/device", body) }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* No offline replay. */ }
    }

    private fun usageChanged() {
        if (usageActive) scope.launch { sendUsageBeat() }
    }

    private fun recordUsageOpen(api: SpaceApi, app: String) {
        val body = JSONObject().put("deviceId", usageDevice(api)).put("client", "android")
            .put("key", app).put("eventId", UUID.randomUUID().toString())
        scope.launch {
            try { api.send("POST", "/api/panel/usage/device/open", body) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* Best effort. */ }
        }
    }

    val selected: Connection?
        get() = selectedID?.let { store.connection(it) } ?: store.defaultConnection

    /** The Space's own web profile: its cookies, storage and cache, apart from every other Space. */
    fun profile(id: UUID): SpaceProfile = profiles.getOrPut(id) { SpaceProfile(context, id) }

    fun loader(connection: Connection): CatalogueLoader {
        loaders[connection.id]?.let { if (it.connection.url == connection.url) return it }
        val profile = profile(connection.id)
        val l = CatalogueLoader(connection, cache, profile.cookies, scope)
        l.api.onUnpaired = { scope.launch { if (loaders[connection.id] === l) unpaired(connection) } }
        l.onCatalogue = { catalogue ->
            screens.seed(connection.id, catalogue.panelScreens)
            // A layout copied with one key per machine for the same agent shows it once.
            val shown = screens.screens(connection.id)
            val merged = AgentGroups.canonicalScreens(shown, catalogue.agentGroups)
            if (merged != shown) screens.edit(connection.id) { merged }
            icons[connection.id]?.retryFailed()
            backdrops[connection.id]?.retryFailed()
            publishQuickActions()
            refreshStoreUpdates(connection)
            askOffers(connection)
            val pending = pendingLink
            if (pending != null && pending.second == connection.id && shellSupport(connection) == ShellSupport.No) {
                pendingLink = null
                // The operator may have moved to another Space while this one was loading.
                if (selected?.id == connection.id) handle(pending.first)
            }
        }
        loaders[connection.id] = l
        icons[connection.id] = IconStore(l.api, AppPaths.icons(connection.id), scope)
        scope.launch { l.refresh() }
        return l
    }

    fun icons(connection: Connection): IconStore {
        icons[connection.id]?.let { return it }
        loader(connection)
        return icons.getValue(connection.id)
    }

    fun settings(connection: Connection): SettingsLoader =
        settings.getOrPut(connection.id) { SettingsLoader(loader(connection).api, scope) }

    /** Each agent's working or waiting state for its tile's ring, per Space. */
    fun agentStates(connection: Connection): dev.aispace.android.live.AgentStates =
        agentStates.getOrPut(connection.id) { dev.aispace.android.live.AgentStates(loader(connection).api) }

    /** An agent's conversation, kept while the app runs so leaving the page does not lose it. */
    fun chat(connection: Connection, base: String): ChatStore =
        chats.getOrPut("${connection.id}|$base") {
            // A settled turn may have installed or changed an app: the library catches up without a pull.
            // The model and permission picks are kept per Space, as the panel keeps them per origin.
            val picks = object : dev.aispace.android.live.ChatPrefs {
                override fun get(key: String): String? = prefs.getString("chat:${connection.id}:$key", null)
                override fun set(key: String, value: String) = prefs.edit().putString("chat:${connection.id}:$key", value).apply()
            }
            ChatStore(loader(connection).api, base, scope, picks) { loaders[connection.id]?.let { l -> scope.launch { l.refresh() } } }
        }

    /**
     * The machine last chosen in the chat for an agent on several machines: a peer's name, "" for
     * the Space's own machine, null when never chosen. Kept on this phone, per Space.
     */
    fun rememberedMachine(connection: Connection, group: String): String? =
        prefs.getString("chat-machine:${connection.id}:$group", null)

    fun rememberMachine(connection: Connection, group: String, peer: String?) {
        prefs.edit().putString("chat-machine:${connection.id}:$group", peer ?: "").apply()
    }

    /** The variant of an agent a tile opens ([AgentGroups.preferred]); the entry itself outside the catalogue. */
    fun preferredAgent(connection: Connection, entry: CatalogueEntry): CatalogueEntry {
        val group = loaders[connection.id]?.catalogue?.value?.agentGroup(entry.key) ?: return entry
        return AgentGroups.preferred(group, rememberedMachine(connection, group.key))
    }

    /** Universal search of the Space's first screen; closing a sheet does not abandon a run it started. */
    fun omnibox(connection: Connection): OmniboxStore {
        val api = loader(connection).api
        // A Space whose address changed has a new loader: its search asks the new address.
        omniboxes[connection.id]?.let { if (it.api === api) return it }
        return OmniboxStore(api).also { omniboxes[connection.id] = it }
    }

    /** The Space's shells open on this phone, kept while the app runs as the chats are. */
    fun terminal(connection: Connection): TerminalStore =
        terminals.getOrPut(connection.id) {
            TerminalStore(loader(connection).api, scope, AppPaths.terminals(connection.id)).also { it.openLink = { url -> leave(url, connection) } }
        }

    /**
     * The Space's Remote Desktop on this phone. Its choices per machine are kept in the app's
     * preferences per Space; a session lasts only while its page is on show and the app in front.
     */
    fun desktop(connection: Connection): DesktopStore {
        val api = loader(connection).api
        desktops[connection.id]?.let { if (it.api === api) return it else it.closeAll() }
        val key = "desktopPrefs.${connection.id}"
        val text = object : DeskPrefsText {
            override fun read(): String? = prefs.getString(key, null)
            override fun write(text: String) = prefs.edit().putString(key, text).apply()
        }
        return DesktopStore(api, scope, text).also { desktops[connection.id] = it }
    }

    /** The app went to the background: a remote screen is not watched from there, so its session ends. */
    fun wentToBackground() {
        for (d in desktops.values) d.leave(away = true)
        for (t in terminals.values) t.rest()
        inFront = false
        // What was done in the app shows on the home screen when one is back there.
        WidgetJob.read(context)
    }

    /** The app is about to leave the front: the last moment its page can be drawn. */
    fun leavesFront() {
        selected?.takeIf { it.isPaired }?.let { shells[it.id]?.keepLook() }
    }

    /** The artwork of the themes that have one, as this Space serves it. */
    fun backdrops(connection: Connection): BackdropStore =
        backdrops.getOrPut(connection.id) {
            BackdropStore(context, connection.url, profile(connection.id), AppPaths.backdrops(connection.id), scope)
        }

    fun hosts(connection: Connection): SpaceHosts =
        SpaceHosts.of(connection, loaders[connection.id]?.catalogue?.value)

    /** The Space's web panel: what the browser has and the app does not draw. */
    fun panel(connection: Connection): WebSession {
        panels[connection.id]?.let { if (it.space == connection.url) return it }
        val s = WebSession(context, connection.url, null, profile(connection.id), remote = remote(connection)) { hosts(connection) }
        s.openExternally = { leave(it, connection) }
        // Signing in on the panel is what lets the native catalogue in: refresh it right away.
        s.onStateChange = { state ->
            if (state == SpaceState.Unpaired) unpaired(connection)
            val loader = loaders[connection.id]
            if (state == SpaceState.Ready && loader != null) {
                if (loader.status.value != LoaderStatus.Ok) scope.launch { loader.refresh() }
                if (closeWebPanelAfterSignIn) {
                    closeWebPanelAfterSignIn = false
                    showingWebPanel = false
                }
            }
        }
        panels[connection.id] = s
        return s
    }

    // A Space reached by a code (docs/remote.md)

    private fun remote(connection: Connection): WebSession.Remote? {
        if (!connection.isPaired) return null
        val api = loader(connection).api
        val old = oldConnections.getOrPut(connection.id) { OldConnections(context, connection.url, profile(connection.id), scope) }
        return WebSession.Remote(api::probe, old::clear)
    }

    /** The camera for a computer's code, or the pairing of a link pasted where an address goes. */
    fun startPairing(link: String? = null, name: String = "") {
        showingAdd = false
        showingSpaces = false
        pairing?.scanAgain()
        pairing = PairingFlow(scope, keep = { space, credential -> paired(space, credential, name) }, onDone = { openPaired(it) }).also { if (link != null) it.take(link) }
    }

    fun endPairing() {
        pairing?.scanAgain()
        pairing = null
    }

    /**
     * The computer let this phone in. The credential goes into the Space's web profile, where the page and the
     * app's own requests have it, and nowhere else. A Space saved already keeps its place and its screens.
     */
    private suspend fun paired(space: URI, credential: DeviceCredential, name: String): Boolean = withContext(NonCancellable) {
        val saved = store.connections.value.firstOrNull { ConnectionRules.sameOrigin(it.url, space) }
        val id = saved?.id ?: UUID.randomUUID()
        if (saved != null) {
            // The main screen does not load it again before the new credential is there.
            signedOut[id] = true
            // What was opened with the credential of before goes with it.
            discard(id)
            profile(id).clear()
        }
        val kept = profile(id).keep(credential, space)
        if (saved != null) unpairedSpaces.remove(id)
        if (!kept) {
            signedOut.remove(id)
            if (saved == null) {
                profiles.remove(id)
                SpaceProfile.delete(context, id)
            }
            return@withContext false
        }
        if (saved == null) store.add(name.ifBlank { computerName() }, space, id = id, isPaired = true) else store.setPaired(id)
        signedOut.remove(id)
        WidgetJob.read(context)
        true
    }

    private suspend fun openPaired(space: URI) {
        // Long enough to see that it worked.
        delay(700)
        val c = store.connections.value.firstOrNull { ConnectionRules.sameOrigin(it.url, space) } ?: return
        select(c.id)
        pairing = null
    }

    /** "My computer", "My computer 2": a relay's name says nothing to a person. */
    private fun computerName(): String =
        ConnectionRules.freeName(context.getString(R.string.pair_my_computer), store.connections.value.map { it.name })

    /** The Space's computer does not know this phone: what is open of it closes, and a new code is asked for. */
    private fun unpaired(connection: Connection) {
        if (store.connection(connection.id) == null || unpairedSpaces[connection.id] == true) return
        unpairedSpaces[connection.id] = true
        discardTabs(connection.id)
        terminals[connection.id]?.closeAll() ?: TerminalStore.forget(AppPaths.terminals(connection.id))
        desktops[connection.id]?.closeAll()
        phoneWidgets.shut(connection.id, SpaceWidgets.Access.Unpaired)
        if (selected?.id == connection.id) {
            hubPage = null
            showingWebPanel = false
        }
    }

    private fun networkChanged() {
        pairing?.wake()
        // In the background nothing is asked: coming back looks after it.
        if (!inFront) {
            missedNetwork = true
            return
        }
        lookAfterRemote()
        lookAfterPages()
        for (t in terminals.values) t.wake()
        for (d in desktops.values) d.wake()
    }

    /** The network changed while the app was out of sight. */
    private var missedNetwork = false

    /** Every page of a Space saved by its address, on show or not: what failed starts again, the others are told. */
    private fun lookAfterPages() {
        missedNetwork = false
        for (s in shells.values + panels.values + appTabs.map { it.session }) if (!s.isPaired) s.networkChanged()
        val loader = selected?.let { loaders[it.id] } ?: return
        if (loader.status.value is LoaderStatus.Unreachable) scope.launch { loader.refresh() }
    }

    /** What waits on the connections of before does not come any more. */
    private fun lookAfterRemote() {
        for (c in store.connections.value) if (c.isPaired) loaders[c.id]?.api?.renewConnections()
        val c = selected?.takeIf { it.isPaired && !isUnpaired(it) } ?: return
        shells[c.id]?.cameBack()
        panels[c.id]?.takeIf { showingWebPanel }?.cameBack()
        page?.session?.cameBack()
    }

    // The shell

    /** Spaces whose session is being ended: their shell is loaded again only once the cookies are gone. */
    private val signedOut = mutableStateMapOf<UUID, Boolean>()
    fun isSigningOut(connection: Connection): Boolean = signedOut[connection.id] == true

    /** The native launcher whatever the Space has (DebugLaunch). */
    internal var keepsLauncher by mutableStateOf(false)

    /** Whether the Space has the web shell, as it last said. */
    fun shellSupport(connection: Connection): ShellSupport =
        if (keepsLauncher) ShellSupport.No else shellSupports[connection.id] ?: ShellSupport.of(prefs.getString("shell:${connection.id}", null))

    /** Whether the Space's first screen is still open: it never said, and the first answer is on its way. */
    fun isAskingForShell(connection: Connection): Boolean =
        // A Space that lets devices in by a code has the shell.
        !connection.isPaired && shellSupport(connection) == ShellSupport.Unknown && shellAsked[connection.id] != true

    /** The main screen is the Space's shell; a Space that cannot say yet is signed in to there. */
    val showsShell: Boolean get() = selected?.let { shellSupport(it) != ShellSupport.No } ?: false

    /** Asks the Space for what the shell is made of; an answer that says nothing leaves what was known. */
    fun askForShell(connection: Connection) {
        if (keepsLauncher || !shellAsking.add(connection.id)) return
        val api = loader(connection).api
        scope.launch {
            val answer = try {
                api.ask(ShellSupport.path).let { ShellSupport.read(it.status, it.body) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                ShellSupport.Answer.Nothing
            }
            shellAsking.remove(connection.id)
            if (store.connection(connection.id) == null) return@launch
            val known = shellSupport(connection)
            val now = known.after(answer)
            val isSelected = selected?.id == connection.id
            val covered = page != null || hubPage != null || showingWebPanel || showingSpaces || showingAdd || pairing != null
            if (!known.mayBecome(now, isSelected, covered)) return@launch
            shellSupports[connection.id] = now
            shellAsked[connection.id] = true
            if (now != known) prefs.edit().putString("shell:${connection.id}", now.name).apply()
            if (now == ShellSupport.Yes) readRail(connection)
            val pending = pendingLink
            if (now != ShellSupport.Unknown && pending != null && pending.second == connection.id && selected?.id == connection.id) {
                pendingLink = null
                handle(pending.first)
            }
        }
    }

    private suspend fun readRail(connection: Connection) {
        val rail = try {
            ShellRail.read(String(loader(connection).api.data(ShellRail.path), Charsets.UTF_8))
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        if (rail == null || rails[connection.id] == rail) return
        rails[connection.id] = rail
        publishQuickActions()
    }

    fun hasShell(connection: Connection): Boolean = shells[connection.id]?.space == connection.url

    /** The colour the shell's page has now; as it was last time while there is no page yet, null before the first. */
    @Composable
    fun shellGround(connection: Connection): Int? {
        val session = shells[connection.id]
        val now = session?.pageBackground?.collectAsState()?.value
        return now ?: groundKey(connection).let { if (prefs.contains(it)) prefs.getInt(it, 0) else null }
    }

    private fun groundKey(connection: Connection) = "shellGround:${connection.id}"

    /** The Space's shell, kept while the app runs: switching Spaces or opening a tab leaves it as it was. */
    fun shell(connection: Connection): WebSession {
        shells[connection.id]?.let { if (it.space == connection.url) return it else it.stop() }
        val ground = groundKey(connection)
        val s = WebSession(
            context, connection.url, ShellAddress.home(connection.url), profile(connection.id),
            isShell = true, background = if (prefs.contains(ground)) prefs.getInt(ground, 0) else null, remote = remote(connection),
        ) { hosts(connection) }
        s.openExternally = { leave(it, connection) }
        s.openTab = { openTab(it, connection) }
        s.addWidget = { addWidget(connection, it) }
        s.openLink = { url -> if (MicAccess.isSwitch(url)) openAppSettings(context) else DeepLink.parse(url)?.let { handle(it) } }
        // A sign-in finished in the shell counts for the native calls too.
        s.onStateChange = { state ->
            if (state == SpaceState.Unpaired) unpaired(connection)
            if (state == SpaceState.Ready) {
                val loader = loader(connection)
                if (loader.status.value != LoaderStatus.Ok) scope.launch { loader.refresh() }
                if (shellSupport(connection) != ShellSupport.Yes) askForShell(connection)
            }
        }
        // The next launch starts in the page's own colour.
        scope.launch { s.pageBackground.drop(1).collect { prefs.edit().putInt(ground, it).apply() } }
        scope.launch { s.currentUrl.map { url -> url?.let { ShellAddress.app(it) } }.distinctUntilChanged().drop(1).collect { usageChanged() } }
        shells[connection.id] = s
        return s
    }

    /** The app's language, as the activity starts with it: a page already loaded is asked for again in a new one. */
    fun languageIs(locale: java.util.Locale) {
        val now = Lang.of(locale)
        if (now == Lang.current) return
        Lang.current = now
        SpaceWidget.drawAll(context)
        shells.values.forEach { it.reload() }
    }

    /** Brings the shell forward, on [fragment] when one is named. */
    private fun showShell(connection: Connection, fragment: String? = null) {
        page = null
        hubPage = null
        showingWebPanel = false
        showingSpaces = false
        if (fragment != null) shell(connection).go(fragment)
    }

    private fun handleInShell(link: DeepLink, connection: Connection) {
        when (val to = ShellAddress.target(link, loaders[connection.id]?.catalogue?.value)) {
            is ShellAddress.Target.Stay -> showShell(connection)
            is ShellAddress.Target.Page -> showShell(connection, to.fragment)
            is ShellAddress.Target.Spaces -> showingSpaces = true
            is ShellAddress.Target.Terminal -> openNative(HubPage.Terminal)
            is ShellAddress.Target.Desktop -> openNative(HubPage.Desktop)
        }
    }

    /** One of this app's own pages, over whatever is on show. */
    fun openNative(target: HubPage) {
        page = null
        showingSpaces = false
        hubPage = target
    }

    /** A page of the Space from the shell, in a tab over it, named by the app it belongs to. */
    private fun openTab(url: URI, connection: Connection) {
        val catalogue = loaders[connection.id]?.catalogue?.value
        val entry = catalogue?.apps?.firstOrNull { e ->
            val at = e.pageURL(connection.url) ?: return@firstOrNull false
            ConnectionRules.sameOrigin(at, url) && at.path == url.path && !(ConnectionRules.sameOrigin(url, connection.url) && url.path.length < 2)
        }
        // Another page of an app on a host of its own goes by the app's name too.
        val owner = entry ?: catalogue?.apps?.firstOrNull { e ->
            e.pageURL(connection.url)?.let { ConnectionRules.sameOrigin(it, url) && !ConnectionRules.sameOrigin(it, connection.url) } ?: false
        }
        // Any other page goes by its own title.
        open(url, owner?.displayTitle() ?: "", (entry ?: owner)?.key, connection)
    }

    fun select(id: UUID) {
        if (store.connection(id) == null) return
        page = null
        showingSpaces = false
        selectedID = id
        if (usageActive) setUsageActive(true, restart = true)
        query = ""
        homePage = Screens.home
        tab = MainTab.Panel
        editingScreen = null
        showingWebPanel = false
        hubPage = null
        publishQuickActions()
    }

    // Screens

    /** Pins the entry to the screen, or takes it off when it is there. This phone's layout only. */
    fun togglePin(key: String, screen: String, connection: Connection) {
        val pinned = screens.isPinned(key, connection.id, screen)
        screens.edit(connection.id) { if (pinned) Screens.unpin(it, screen, key) else Screens.pin(it, screen, key) }
    }

    /** A new empty screen after the last one, shown at once. */
    fun addScreen(connection: Connection) {
        val made = Screens.add(screens.screens(connection.id)) ?: return
        screens.edit(connection.id) { made.screens }
        pagerID = made.id
    }

    fun removeScreen(id: String, connection: Connection) {
        if (id == Screens.home) return
        // The page before it comes up, as when a page of the home screen is removed.
        val all = screens.screens(connection.id)
        val index = all.indexOfFirst { it.id == id }
        val before = if (index >= 0) all[maxOf(index - 1, 0)].id else Screens.home
        if (homePage == id) homePage = before
        if (pagerID == id) pagerID = before
        if (editingScreen == id) editingScreen = null
        screens.edit(connection.id) { Screens.remove(it, id) }
    }

    /** Throws this phone's layout away for the panel's as it is now. */
    fun resetScreens(connection: Connection) {
        val catalogue = loaders[connection.id]?.catalogue?.value ?: return
        homePage = Screens.home
        if (tab == MainTab.Panel) pagerID = Screens.home
        editingScreen = null
        screens.reset(connection.id, catalogue.panelScreens)
    }

    fun add(name: String, url: URI) {
        val c = store.add(name, url)
        showingAdd = false
        select(c.id)
    }

    fun remove(id: UUID) {
        val gone = store.connection(id) ?: return
        val profile = profile(id)
        discard(id)
        unpairedSpaces.remove(id)
        context.getSharedPreferences("device-usage", Context.MODE_PRIVATE).edit().remove((ConnectionRules.origin(gone.url) ?: gone.url).toString()).apply()
        screens.forget(id)
        store.remove(id)
        phoneWidgets.forget(id)
        if (selectedID == id) selectedID = store.defaultConnection?.id
        // Its access and its data go now; the profile's files once no web view uses it any more.
        scope.launch {
            profile.empty(gone.url)
            delay(1000)
            SpaceProfile.delete(context, id)
            profiles.remove(LocalPages.profile(id))
            SpaceProfile.delete(context, LocalPages.profile(id))
        }
        publishQuickActions()
    }

    /**
     * Ends the Space's session on this phone: cookies and every other piece of website data of its
     * profile, the saved catalogue and the open pages. The address and the screens stay.
     */
    fun signOut(connection: Connection) {
        val profile = profile(connection.id)
        showingSpaces = false
        signedOut[connection.id] = true
        phoneWidgets.shut(connection.id, SpaceWidgets.Access.SignIn)
        forgetChats(connection.id)
        omniboxes[connection.id]?.clear()
        catalogs.remove(connection.id)?.dismissAsks()
        storeUpdates.remove(connection.id)
        storeOffers.remove(connection.id)
        icons[connection.id]?.clear()
        AppPaths.icons(connection.id).deleteRecursively()
        discardTabs(connection.id)
        terminals[connection.id]?.closeAll() ?: TerminalStore.forget(AppPaths.terminals(connection.id))
        desktops[connection.id]?.closeAll()
        panels.remove(connection.id)?.stop()
        shells.remove(connection.id)?.stop()
        rails.remove(connection.id)
        val loader = loaders[connection.id]
        loader?.forget()
        settings[connection.id]?.forget()
        showingWebPanel = false
        scope.launch {
            // The built-in sign-in's session ends on the Space too, while its cookie is still here.
            loader?.api?.let { AccountStore.logOut(it) }
            profile.clear()
            profiles[LocalPages.profile(connection.id)]?.clear() ?: SpaceProfile.delete(context, LocalPages.profile(connection.id))
            // Again, for a refresh that started while the cookies were still there.
            loader?.forget()
            settings[connection.id]?.forget()
            // Without its credential a paired Space lets nobody in: only a new code does.
            if (connection.isPaired) unpaired(connection) else loader?.refresh()
            signedOut.remove(connection.id)
        }
        tab = MainTab.Home
    }

    fun signIn() {
        closeWebPanelAfterSignIn = true
        openWebPanel()
    }

    /** Shows the Space's web panel over the tabs. */
    fun openWebPanel() {
        // The shell is the web panel, and where one signs in.
        if (showsShell) return selected?.let { showShell(it) } ?: Unit
        showingWebPanel = true
        selected?.let { panel(it).recoverIfFailed() }
    }

    /** One cover at a time: the page on show leaves before the next comes up. */
    private fun afterHub(next: () -> Unit) {
        if (hubPage == null) return next()
        hubPage = null
        scope.launch {
            delay(350)
            next()
        }
    }

    fun webPanelFromHub() = afterHub { openWebPanel() }

    /** A link on one of the Space's pages: the page closes and the address opens as any other. */
    fun openFromHub(url: URI, title: String, connection: Connection) = afterHub { open(url, title, null, connection) }

    private fun forgetChats(id: UUID) {
        chats.keys.filter { it.startsWith("$id|") }.forEach { chats.remove(it)?.cancel() }
    }

    private fun discard(id: UUID) {
        discardTabs(id)
        omniboxes.remove(id)?.clear()
        catalogs.remove(id)?.dismissAsks()
        storeUpdates.remove(id)
        storeOffers.remove(id)
        panels.remove(id)?.stop()
        shells.remove(id)?.stop()
        shellSupports.remove(id)
        shellAsked.remove(id)
        rails.remove(id)
        // The saved catalogue may never have been opened in this launch.
        loaders.remove(id)?.forget() ?: cache.remove(id)
        oldConnections.remove(id)?.stop()
        settings.remove(id)
        backdrops.remove(id)
        AppPaths.backdrops(id).deleteRecursively()
        forgetChats(id)
        terminals.remove(id)?.closeAll() ?: TerminalStore.forget(AppPaths.terminals(id))
        desktops.remove(id)?.closeAll()
        icons[id]?.clear()
        // A Space can be removed before its icon store has been opened in this launch.
        AppPaths.icons(id).deleteRecursively()
        icons.remove(id)
        profiles.remove(id)
        prefs.edit().apply { SpaceTraces.of(id, prefs.all.keys).forEach { remove(it) } }.apply()
    }

    /** The phone came back to the app: failed pages try again and the catalogue catches up. */
    fun becameActive() {
        capture.recheck()
        WidgetJob.read(context)
        // Out of sight and back. A question of the system's own takes the front for a moment and no more.
        if (!inFront) {
            inFront = true
            pairing?.wake()
            lookAfterRemote()
            for (t in terminals.values) t.wake()
            if (missedNetwork) lookAfterPages()
        }
        val c = selected ?: return
        if (isUnpaired(c)) return
        panels[c.id]?.recoverIfFailed()
        shells[c.id]?.recoverIfFailed()
        // Back from the system's settings, perhaps.
        shells[c.id]?.tellPage()
        page?.session?.recoverIfFailed()
        val l = loaders[c.id] ?: return askForShell(c)
        scope.launch {
            val asksNow = !l.isRefreshing
            l.refresh(askingFirst = true)
            if (selected?.id != c.id || isSigningOut(c)) return@launch
            if (asksNow && l.status.value == LoaderStatus.SignInNeeded) {
                // The session ended while the app was away; the shell's page would only say that nothing answers.
                shells[c.id]?.takeIf { showsShell && it.state.value == SpaceState.Ready }?.startOver()
                return@launch
            }
            // A Space upgraded, or put back, since it was last asked.
            askForShell(c)
        }
    }

    // Opening

    fun open(entry: CatalogueEntry) {
        val connection = selected ?: return
        if (entry.kind == EntryKind.builtin) return openBuiltin(entry.ref)
        val url = entry.pageURL(connection.url)
        if (url == null) {
            // An agent has no page: it is talked to, on the machine chosen for it last time.
            if (entry.kind == EntryKind.agent) hubPage = HubPage.Chat(preferredAgent(connection, entry).key) else openWebPanel()
            return
        }
        open(url, entry.displayTitle(), entry.key, connection)
    }

    /**
     * One of the panel's own tiles ([dev.aispace.android.core.Builtins]): the page this client draws for
     * it. A tile is drawn only for the ids mapped here.
     */
    fun openBuiltin(id: String) {
        hubPage = when (id) {
            "inbox" -> HubPage.Inbox
            "terminal" -> HubPage.Terminal
            "desktop" -> HubPage.Desktop
            "store" -> HubPage.Store()
            "shortcuts" -> HubPage.Shortcuts
            "orders" -> HubPage.Orders()
            else -> return
        }
    }

    // The App Store around its page: the tile's badge, the first-use card, adding and uninstalling apps

    /** Installed apps with a newer release, per Space (`GET /api/app-catalog/updates`): the Store tile's badge. */
    val storeUpdates = mutableStateMapOf<UUID, Int>()

    /** Catalog apps a Space with none of them could install, per Space: the first screen's first-use card. */
    val storeOffers = mutableStateMapOf<UUID, Int>()
    private val offersAsked = HashSet<UUID>()

    /** The add-app dialog, opened on the screen its app is pinned to. */
    var addingApp by mutableStateOf<String?>(null)

    /** The app whose uninstall is being confirmed, from a tile's long-press menu. */
    var uninstalling by mutableStateOf<CatalogueEntry?>(null)

    fun admin(connection: Connection): AppAdmin = AppAdmin(loader(connection).api)

    private val catalogs = HashMap<UUID, CatalogStore>()

    /** The App Store's catalog and its changes, kept while the app runs: a change under way outlives its page. */
    fun catalog(connection: Connection): CatalogStore {
        val api = loader(connection).api
        catalogs[connection.id]?.let { if (it.api === api) return it }
        return CatalogStore(api, scope).also {
            it.onChange = { change -> storeChanged(connection, change) }
            catalogs[connection.id] = it
        }
    }

    /** Counts the updates again; a Space that cannot say keeps no badge. */
    fun refreshStoreUpdates(connection: Connection) {
        scope.launch {
            val n = try { admin(connection).updates() } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
            if (n == null) storeUpdates.remove(connection.id) else storeUpdates[connection.id] = n
        }
    }

    /** Asks once per launch whether the first-use card has anything to offer, unless it was put away. */
    private fun askOffers(connection: Connection) {
        if (prefs.getBoolean("${StoreRules.WELCOME_KEY}.${connection.id}", false) || !offersAsked.add(connection.id)) return
        scope.launch {
            val n = try { admin(connection).welcomeOffers() } catch (e: CancellationException) { throw e } catch (_: Exception) { 0 }
            storeOffers[connection.id] = n
            if (n == 0) offersAsked.remove(connection.id)
        }
    }

    /** "Not now": the first-use card stays away on this phone for this Space. */
    fun dismissOffers(connection: Connection) {
        storeOffers.remove(connection.id)
        prefs.edit().putBoolean("${StoreRules.WELCOME_KEY}.${connection.id}", true).apply()
    }

    /** The App Store, from the first-use card or the add-app dialog. */
    fun openStore(connection: Connection) {
        storeOffers.remove(connection.id)
        addingApp = null
        hubPage = HubPage.Store()
    }

    /**
     * After a change in the store: an app installed from it lands on the home screen, where it can be
     * found again; every change reads the catalogue and the updates again.
     */
    fun storeChanged(connection: Connection, change: CatalogChange) {
        if (change.action == "installed") pinToHome(connection, "app:${change.app}")
        loaders[connection.id]?.let { l -> scope.launch { l.refresh() } }
        refreshStoreUpdates(connection)
    }

    private fun pinToHome(connection: Connection, key: String, screen: String = Screens.home) {
        if (!screens.isPinned(key, connection.id, screen)) screens.edit(connection.id) { Screens.pin(it, screen, key) }
    }

    /** A link app was added: pinned to the screen the dialog was opened on, the catalogue read again. */
    fun appAdded(connection: Connection, app: String?, screen: String?) {
        if (app != null && screen != null) pinToHome(connection, "app:$app", screen)
        loaders[connection.id]?.let { l -> scope.launch { l.refresh() } }
    }

    /**
     * A new app was made from the template: pinned, the catalogue read again, and Space Assistant
     * asked to build what was described (docs/app-studio.md).
     */
    fun appCreated(connection: Connection, made: CreatedApp, screen: String?, ask: String) {
        appAdded(connection, made.app, screen)
        val base = ChatRoute.base("space/assistant", null) ?: return
        val chat = chat(connection, base)
        if (!chat.isRunning) {
            chat.newChat(keepComposer = true)
            chat.send(ask, intentID = null, timezone = java.util.TimeZone.getDefault().id)
        }
        hubPage = HubPage.Chat("agent:space/assistant")
    }

    /** An app opened from the store's page: the page closes, then the app opens as from its tile. */
    fun openFromStore(connection: Connection, name: String) {
        val entry = loaders[connection.id]?.catalogue?.value?.apps?.firstOrNull { it.ref == name && it.peer == null } ?: return
        afterHub { open(entry) }
    }

    /** A page of the Space opens in the app with the Space's session; any other address is the browser's. */
    fun open(url: URI, title: String, key: String?, connection: Connection) {
        // The panel's own pages (a receipt's `/#order=12`) are the shell's.
        if (shellSupport(connection) == ShellSupport.Yes) {
            ShellAddress.fragment(url, connection.url)?.let { return showShell(connection, it) }
        }
        if (!hosts(connection).contains(url)) return leave(url, connection)
        appTabs.firstOrNull { it.connection == connection.id && it.key == key && it.session.home == url }?.let {
            showTab(it.id)
            return
        }
        addTab(title, key, connection, WebSession(context, connection.url, url, profile(connection.id), remote = remote(connection)) { hosts(connection) })
    }

    /**
     * An address that is none of the Space's. Of a Space on this phone, what runs beside it opens here, in a tab
     * that knows nothing of the Space's sign-in; any other address is the browser's. So is a page beside it where
     * WebView has one profile for everything, which would hand it that sign-in.
     */
    private fun leave(url: URI, connection: Connection) {
        LocalPages.own(url, connection.url)?.takeIf { hosts(connection).contains(it) }?.let { return open(it, "", null, connection) }
        if (!LocalPages.isBeside(url, connection.url) || !SpaceProfile.supported) return openInBrowser(url)
        appTabs.firstOrNull { it.connection == connection.id && it.session.isBeside && it.session.home == url }?.let { return showTab(it.id) }
        val hosts = SpaceHosts(url)
        addTab("", null, connection, WebSession(context, connection.url, url, profile(LocalPages.profile(connection.id)), isBeside = true) { hosts })
    }

    private fun addTab(title: String, key: String?, connection: Connection, session: WebSession) {
        session.openExternally = { leave(it, connection) }
        session.toShell = { place -> (shellSupport(connection) == ShellSupport.Yes).also { if (it) showShell(connection, place) } }
        // An app's host may sit behind its own access rule; a sign-in finished there counts for the catalogue too.
        session.onStateChange = { state ->
            if (state == SpaceState.Unpaired) unpaired(connection)
            usageChanged()
            val loader = loaders[connection.id]
            if (state == SpaceState.Ready && loader != null && loader.status.value != LoaderStatus.Ok) {
                scope.launch { loader.refresh() }
            }
        }
        val opened = OpenPage(key, title, connection.id, session, originPage = pagerID)
        // Most recently opened or shown first, as the iPhone lists them.
        appTabs.add(0, opened)
        page = opened
    }

    /** Back to the launcher page the tab on show was opened from (iOS AppModel.returnToSpace). */
    fun returnToSpace() {
        page?.let { p -> pagerID = Screens.returnPage(p.originPage, screens.screens(p.connection), setOf(Pager.HOME, Pager.SETTINGS)) }
        page = null
    }

    fun showTab(id: UUID) {
        val index = appTabs.indexOfFirst { it.id == id && it.connection == selected?.id }
        if (index < 0) return
        val next = appTabs[index]
        if (index != 0) {
            appTabs.removeAt(index)
            appTabs.add(0, next)
        }
        next.session.showControls()
        next.session.recoverIfFailed()
        page = next
    }

    /** Closes a tab; a page that would lose something is asked about first ([WebSession.mayClose]). */
    fun closeTab(id: UUID) {
        val tab = appTabs.firstOrNull { it.id == id } ?: return
        if (!closing.add(id)) return
        tab.session.mayClose {
            closing.remove(id)
            if (it) endTab(id)
        }
    }

    /** The tabs being asked. */
    private val closing = HashSet<UUID>()

    private fun endTab(id: UUID) {
        val index = appTabs.indexOfFirst { it.id == id }
        if (index < 0) return
        val closed = appTabs.removeAt(index)
        closed.session.stop()
        if (page?.id == id) {
            page = appTabs.firstOrNull { it.connection == closed.connection }
            page?.session?.showControls()
        }
    }

    private fun discardTabs(connection: UUID) {
        if (page?.connection == connection) page = null
        appTabs.filter { it.connection == connection }.forEach { it.session.stop() }
        appTabs.removeAll { it.connection == connection }
    }

    /** An `aispace://` link, or a launcher shortcut carrying the Space it was made for. */
    fun handle(intent: Intent?) {
        val data = intent?.data ?: return
        val space = intent.getStringExtra(EXTRA_SPACE)?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        if (space != null) {
            // A shortcut opens the app of the Space it was made for, whichever Space is on show; one for a
            // Space that has been removed since does nothing (b357ab9).
            if (store.connection(space) == null) return
            if (selected?.id != space) select(space)
        }
        DeepLink.parse(data.toString())?.let { handle(it) }
    }

    /**
     * `aispace://` links and launcher shortcuts. A link only ever shows something: it cannot send a
     * message or change the Space, since any web page can open one.
     */
    fun handle(link: DeepLink) {
        val connection = selected ?: return
        when (shellSupport(connection)) {
            ShellSupport.Yes -> return handleInShell(link, connection)
            ShellSupport.Unknown -> {
                // Which screen it opens on is not known yet; the app's own sheet and pages need no answer.
                if (link is DeepLink.Spaces) showingSpaces = true
                else pendingLink = link to connection.id
                return
            }
            ShellSupport.No -> {}
        }
        when (link) {
            is DeepLink.Spaces, is DeepLink.Settings -> {
                page = null
                hubPage = null
                showingWebPanel = false
                tab = MainTab.Settings
            }
            is DeepLink.Terminal -> openNative(HubPage.Terminal)
            is DeepLink.Desktop -> openNative(HubPage.Desktop)
            // An older Space has no such places.
            is DeepLink.Show, is DeepLink.Talk, is DeepLink.Place -> {
                page = null
                showingWebPanel = false
                tab = MainTab.Home
            }
            is DeepLink.Inbox -> {
                page = null
                showingWebPanel = false
                hubPage = HubPage.Inbox
            }
            is DeepLink.Chat -> {
                page = null
                showingWebPanel = false
                val entry = link.agent?.let { id -> loaders[connection.id]?.catalogue?.value?.agents?.firstOrNull { it.ref == id } }
                // The text is put in the field, never sent: any web page can open a link.
                val text = link.text
                if (entry != null && text != null) {
                    ChatRoute.base(entry.ref, entry.peer)?.let { base ->
                        val draft = chat(connection, base).draft
                        draft.value = ChatTurns.withDraft(draft.value, text)
                    }
                }
                hubPage = HubPage.Chat(entry?.key)
            }
            is DeepLink.Open -> {
                val catalogue = loaders[connection.id]?.catalogue?.value ?: loader(connection).catalogue.value
                if (catalogue == null) {
                    pendingLink = link to connection.id
                    return
                }
                catalogue.app(link.app)?.let { open(it) }
            }
        }
    }

    /** The first four apps of the shell's rail, or of an older Space's home screen, on the app icon's long-press menu. */
    private fun publishQuickActions() {
        val c = selected
        val catalogue = c?.let { loaders[it.id]?.catalogue?.value }
        if (c == null || catalogue == null) {
            ShortcutManagerCompat.removeAllDynamicShortcuts(context)
            return
        }
        val pins = rails[c.id] ?: screens.screens(c.id).firstOrNull()?.items ?: emptyList()
        val shortcuts = QuickAction.items(pins, catalogue).mapIndexed { index, action ->
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(action.url.toString()))
                .setClass(context, MainActivity::class.java)
                .putExtra(EXTRA_SPACE, c.id.toString())
            ShortcutInfoCompat.Builder(context, "app-$index")
                .setShortLabel(action.title)
                .setLongLabel(action.subtitle?.let { "${action.title} · $it" } ?: action.title)
                .setIcon(IconCompat.createWithResource(context, R.drawable.ic_shortcut_star))
                .setIntent(intent)
                .build()
        }
        try {
            ShortcutManagerCompat.setDynamicShortcuts(context, shortcuts)
        } catch (_: IllegalArgumentException) {
            // More than the launcher takes: QuickAction.limit keeps under it, but a launcher may take fewer.
        }
    }

    companion object {
        const val EXTRA_SPACE = "dev.aispace.android.space"
    }
}

