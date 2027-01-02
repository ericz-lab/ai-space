import { randomBytes } from "node:crypto";
import { basename, join, relative, sep } from "node:path";
import { DEFAULT_CHANNEL } from "./space/notify/types.ts";
import { Inbox, NotifyService, NotifyStore, createNotifyRoutes, createTaskNotifier, loadChannels, parseNotifySpec } from "./space/notify/index.ts";
import { BUILTIN_MEMORY, DEVELOPER_AGENT, DIRECTOR_AGENT, DelegationService, DelegationStore, IMPLICIT_NAME, NO_RUNTIME, RaceService, RaceStore, RunRegistry, RunTokens, SentMessages, SessionIndex, SessionStore, agentOf, agentParts, builtinAgentViews, callerAppOf, awayOf, createAgents, createAwayRoutes, createDelegationRoutes, createMemoryPeerRoutes, createMemoryRoutes, heldChat, isImplicit, MemorySync, memoryDir, notStarted, runSource, sessionReplyPort } from "./space/agents/index.ts";
import { check as gateCheck } from "./space/auth/gate.ts";
import { checkViews } from "./space/panel/api.ts";
import { appI18n } from "./space/panel/view.ts";
import { AppRegistry, HealthProbe, IconPacks, LayoutStore, SpaceMood, WidgetFeed, createPanelRoutes, linkPrompt, parseLinkAnswer, runStopCommand } from "./space/panel/index.ts";
import { ConnectionPeers, PeerHub, PeerLedgers, PeerStore, createAdoptHandler, createConnectionPeerServe, createMigrateRoutes, createPeerRoutes, createPeerServeHandlers, createPeerServeRoutes, loadPeers, peerMachines, peerRuntimes, renamePeer, handlerOf } from "./space/peers/index.ts";
import { ModelBudgets, ModelService, ModelStore, RuntimeHealth, createBudgetRoutes, createModelRoutes, createPeerModelRoutes, createPeerUsageRoutes, recordAgentRun, refuseAgentTask } from "./space/model/index.ts";
import { probeTargets, statusTable } from "./space/model/machines.ts";
import { answerText, spaceCall } from "./space/model/space-call.ts";
import { activePrices, setActivePrices } from "./space/prices/index.ts";
import { availabilityOf, probeRuntime } from "./space/model/health.ts";
import { ModelGateway, PriceBook, createGatewayRoutes, gatewayBase, loadGateway } from "./space/gateway/index.ts";
import { createInventoryRoutes, machineRow, peerRow } from "./space/model/inventory.ts";
import { createPeerReadinessRoutes, createReadinessRoutes, readinessHere } from "./space/model/readiness.ts";
import { createGatewaySettingsRoutes } from "./space/gateway/settings.ts";
import { ModelPreferences, createModelPreferenceRoutes } from "./space/model/preferences.ts";
import { RuntimeWorked, adoptFound, appDefault, standIn } from "./space/model/unchosen.ts";
import { AppModels, createAppModelRoutes, createPeerAppModelRoutes, gatewayModelOptions } from "./space/model/app-models.ts";
import { ChatService, ChatStore, createChatRoutes, createKeptChatRoutes } from "./space/chat/index.ts";
import { AssistantChoices, AssistantSessions, createAssistantAppRoutes, createAssistantOpenRoutes, createAssistantRoutes, localOpenFor, opensSignedIn } from "./space/assistant/index.ts";
import { buildWidget } from "./web/chat-widget/build.ts";
import { RuntimeRegistry, loadRuntimes } from "./space/runtimes/index.ts";
import { CliInstalls, createCliInstallRoutes } from "./space/runtimes/install.ts";
import { CliLogins, createCliLoginRoutes } from "./space/runtimes/login.ts";
import { refreshCodexTiers } from "./space/runtimes/codex-upgrade.ts";
import { type RuntimeSpec, chatFeatures } from "./space/runtimes/types.ts";
import { ClaudeSettingsFiles } from "./space/runtimes/claude-settings.ts";
import { GATEWAY_RUNTIMES, gatewayPick, isGatewayRuntime } from "./space/runtimes/gateway-models.ts";
import { kindTraits } from "./space/runtimes/kinds.ts";
import { Bus, BusStore, Consumers, SPACE_BUS_SPEC, capabilityCaller, createBusRoutes, isConsumerKey } from "./space/bus/index.ts";
import { Pages } from "./space/pages/index.ts";
import { GOAL_TIMEOUT_MS, GroupService, IssueService, ORDERS_GOAL_TAG, ORDERS_SCHEDULE_TAG, ORDERS_TOPIC_TAG, OrdersService, OrdersStore, PROPOSE_TIMEOUT_MS, SORT_TIMEOUT_MS, SPACE_MODEL_SPEC, captureHandler, createIssueRoutes, createOrdersRoutes, topicReplyPort } from "./space/orders/index.ts";
import { TeamStore } from "./space/team/store.ts";
import { createTeamRoutes } from "./space/team/api.ts";
import { PermissionStore } from "./space/permissions/store.ts";
import { PermissionService } from "./space/permissions/service.ts";
import { MicStore, createMicrophoneRoutes } from "./space/permissions/microphone.ts";
import { createPeerPermissionRoutes, createPermissionRoutes } from "./space/permissions/api.ts";
import { policySubjects } from "./space/permissions/subjects.ts";
import { appRules, elsewhereRoutes } from "./space/permissions/app-rules.ts";
import { openToRuns } from "./space/permissions/run-gate.ts";
import { CORRECTIONS_TAG, DictationLength, PROVIDERS_FILE, SpeechService, SpeechStore, SpokenCorrections, buildAdapters, checkGatewayProviders, createCorrectionsRoutes, createDictationLengthRoutes, createSpeechRoutes, loadSpeech } from "./space/speech/index.ts";
import { MANIFEST_FILE, type Manifest, loadManifest } from "./space/manifest/manifest.ts";
import { Scheduler, Store, createPeerTaskRoutes, createRoutes, effectiveEnabled, runTarget } from "./space/scheduler/index.ts";
import { createStorageRoutes, parseStorageSpec } from "./space/storage/index.ts";
import { BACKUP_TASK, backupConfig, backupTask, createBackupRoutes, createBackupSettingsRoutes, parseBackupSpec, rebuildIndex, spaceManifest, targetId } from "./space/storage/backup/index.ts";
import { type Workspace, discoverApps } from "./space/workspace.ts";
import { describeSkillLinks, linkSkills } from "./space/skills.ts";
import { localMachine, syncGuide } from "./space/guide.ts";
import { TerminalService, TerminalStore, createTerminalRoutes, terminalWebSocket } from "./space/terminal/index.ts";
import { createBrowserRoutes, createPeerBrowserRoutes, waitingOn } from "./space/browser/api.ts";
import { browserEnabled } from "./space/browser/prompt.ts";
import { BrowserService } from "./space/browser/service.ts";
import { DesktopService, DesktopStore, createDesktopRoutes } from "./space/desktop/index.ts";
import { LIVEDESK_DELEGATE_TAG, createLivedesk } from "./space/livedesk/index.ts";
import { DEVELOP_COMMIT_TAG, DEVELOP_TITLE_TAG, DevelopService, DevelopStatus, DevelopStatusStore, DevelopStore, TurnLog, createDevelopRoutes, developReplyPort } from "./space/develop/index.ts";
import { PanelService } from "./space/develop/panels.ts";
import { pullRequestBase, recentBranches } from "./space/develop/branches.ts";
import { runGh } from "./space/worktrees/pr.ts";
import { createDevelopPanelRoutes } from "./space/develop/panels-api.ts";
import { HandInService } from "./space/develop/handin.ts";
import { createDevelopHandInRoutes } from "./space/develop/handin-api.ts";
import { DevelopCli, chatTarget } from "./space/develop/cli.ts";
import { createDevelopCliRoutes } from "./space/develop/cli-api.ts";
import { developerSystemPrompt } from "./space/develop/prompt.ts";
import { sessionEnv } from "./space/terminal/config.ts";
// The Develop page's preview (docs/develop.md#preview)
import { PreviewService } from "./space/develop/preview.ts";
import { createDevelopPreviewRoutes, createPreviewCheckRoutes } from "./space/develop/preview-api.ts";
import { manifestFor } from "./space/panel/registry.ts";
import { createDevelopRewindRoutes } from "./space/develop/rewind-api.ts";
import { RewindService, RewindStore } from "./space/develop/rewind-service.ts";
import { CommentService, CommentStore, WorktreePrs, WorktreeService, WorktreeStore, createChangesRoutes, createWorktreePrRoutes, createWorktreeRoutes, raceWorktrees } from "./space/worktrees/index.ts";
import { MeshRoad, Router, applyEnvOverrides, createDirectProbeRoutes, createNearRoutes, createRouterRoutes, directOriginRule, loopbackUrl, panelOrigin } from "./space/router/index.ts";
import { createLogsRoutes, ownLogTemplate, rotateOwnLog } from "./space/logs/index.ts";
import { DashboardService, DashboardStore, createDashboardRoutes, panelCatalogue } from "./space/dashboards/index.ts";
import { ComponentService, ComponentStore, createComponentRoutes } from "./space/components/index.ts";
import { MadeWidgetService, MadeWidgetStore, createMadeWidgetRoutes } from "./space/made-widgets/index.ts";
import { InterfaceService, InterfaceStore, createInterfaceRoutes } from "./space/interface/index.ts";
import { APP_HEADER, ROUTER_KEY_HEADER, UsageService, UsageStore, createUsageRoutes } from "./space/usage/index.ts";
import { FeedbackService, FeedbackStore, PeerFeedbackSync, createFeedbackPeerServeRoutes, createFeedbackRoutes, deployFromOrigin, fixOrders, fixerModels, fixerPort, localFixer, peerFixer, todoSinkFor } from "./space/feedback/index.ts";
import { TODO_APP } from "./space/feedback/todo.ts";
import { buildFeedbackScript } from "./web/feedback-widget/build.ts";
import { buildBarScript } from "./web/app-bar/build.ts";
import { BAR_PATH, barResponse } from "./space/app-bar.ts";
import { buildAssistantScript } from "./web/assistant-widget/build.ts";
import { Launchctl, Supervisor, createServiceRoutes, hostManager } from "./space/services/index.ts";
import { buildPages } from "./web/bundle.ts";
import { createWebRoutes } from "./web/routes.ts";
import { EDITION, createIdentityRoutes } from "./space/identity.ts";
import { SPACE_APP } from "./space/space-app.ts";
import { HostReader, OpsStore, OpsWatch, createOpsRoutes } from "./space/ops/index.ts";
import { UptimeStore, createUptimeRoutes } from "./space/uptime.ts";
import { readRevision, readVersion } from "./space/version.ts";
import { logsToFile } from "./space/services/server.ts";
import { createPackageRoutes } from "./space/packages/api.ts";
import { BUILTIN_PUBLISHERS } from "./space/packages/publishers.ts";
import { createStudioRoutes } from "./space/packages/studio.ts";
import { AppCatalog, createAppCatalogRoutes } from "./space/packages/app-catalog.ts";
import { createUiKitRoutes, loadUiKit, uiKitResponse } from "./space/ui-kit.ts";
import { createActivityRoutes } from "./space/activity.ts";
import { PackageStore } from "./space/packages/store.ts";
import { PackageInstaller } from "./space/packages/install.ts";
import { StandaloneServices } from "./space/packages/standalone.ts";
import { PackageRuntime } from "./space/packages/runtime.ts";
import { Connections, peerLabel } from "./space/packages/connections.ts";
import { PackageLinks, createConnectionRoutes } from "./space/packages/links.ts";
import { RemoteCatalogue, sharedIcon, sharedIconResponse, sourceSharedApps } from "./space/packages/catalogue.ts";
import { PackageGateway, createPackageOpenRoutes } from "./space/packages/gateway.ts";
import { ServiceClient, ServiceTokens, createCounterpartRoutes, createServiceForwardRoutes, watchCounterparts, type LocalCounterparts } from "./space/packages/service.ts";
import { runPackageTask } from "./space/packages/tasks.ts";
import { loadAppEnv } from "./space/scheduler/targets.ts";
import { PackageLifecycle } from "./space/packages/lifecycle.ts";
import { ENTRY_HINTS, createPackagePanelRoutes } from "./space/packages/panel.ts";
import { createConversationRoutes, createPeerConversationRoutes } from "./space/conversations/api.ts";
import { Asks, OutsideSessions, RunPlans, WORK_WIDGET, WorkNotices, WorkService, createOutsideRoutes, createPeerWorkRoutes, createWorkRoutes, hookToken, writeHookFile } from "./space/work/index.ts";
import { TITLE_SYSTEM, TITLE_TAG } from "./space/conversations/names.ts";
import { ConversationNotices } from "./space/conversations/notices.ts";
import { OpenConversations } from "./space/conversations/open.ts";
import { PeerConversations } from "./space/conversations/peers.ts";
import { ConversationService } from "./space/conversations/service.ts";
import { ConversationStore } from "./space/conversations/store.ts";
import { createTalkGrantRoutes, createTalkRoutes } from "./space/talks/api.ts";
import { createTalkPageRoutes } from "./space/talks/page.ts";
import { TalkService } from "./space/talks/service.ts";
import { TalkStore } from "./space/talks/store.ts";
import { TALK_SCRIPT } from "./space/talks/types.ts";
import { buildTalkScript } from "./web/talk/build.ts";
import { packReads } from "./space/compress.ts";
import { type Config, backupTaskDefaults, openBackups, openStorage, openTarget } from "./space/config.ts";
import { SHARED_SKILLS } from "./space/paths.ts";
import { run } from "./cli/main.ts";
import { bearer, connectionCaller, guardBrowserWrites, personsClient, requestConnection, tokenEquals } from "./space/auth/caller.ts";
import { guardHosts, hostRules, localViewer, openBind, unknownHost } from "./space/auth/hosts.ts";
import { createMeshRoutes } from "./space/mesh/api.ts";
import { createRemoteRoutes } from "./space/remote/api.ts";
import { createHookReceiverRoutes, createHookRoutes } from "./space/hooks/api.ts";
import { HooksService } from "./space/hooks/service.ts";
import { HookStore } from "./space/hooks/store.ts";
import { createMessengerRoutes } from "./space/messengers/api.ts";
import { MessengerService } from "./space/messengers/service.ts";
import { FeishuSettings } from "./space/messengers/settings.ts";
import { MessengerStore } from "./space/messengers/store.ts";
import { RemoteOffer } from "./space/remote/offer.ts";
import { RemoteAccess } from "./space/remote/service.ts";
import { MeshListener, type MeshRoutes } from "./space/mesh/listener.ts";
import { MeshReader } from "./space/mesh/status.ts";
import { createLinkOf } from "./space/mesh/link.ts";
import { managerGuard } from "./space/auth/manager.ts";
import { AUTH_PUBLIC, AUTH_SELF, AuthService, AuthStore, composeRoutes, cookieValue, createAuthRoutes, ensureOperatorToken, gateRoutes, SESSION_COOKIE } from "./space/auth/index.ts";
import { ShortcutStore, Shortcuts, createShortcutRoutes } from "./space/shortcuts/index.ts";
import { reachHost } from "./space/port.ts";
import { settleWorkingDirectory, writeFileAtomic } from "./space/host-fs.ts";
import { addTermText } from "./space/gateway/speech-edit.ts";

// Before anything is served: the panel's asset addresses depend on it (host-fs.ts).
settleWorkingDirectory();

/**
 * ai-space entry point.
 *
 *   bun src/index.ts                     boot: ensure the workspace, sync app manifests, serve the Space API
 *   bun src/index.ts <command> …         the `space` CLI (`bin/space` is the same thing on PATH): `space help`
 *                                        lists the commands; docs/cli.md is the design. The older spellings
 *                                        (`init`, `setup`, `env <app>`, `notify …`, `backup <app>`, `backup-verify`,
 *                                        `backups`, `restore <app> …`, `model-import`, `chat-import`) still work
 *                                        as aliases of the CLI's nouns.
 *
 * Configuration comes from the environment, then from `<workspace>/.env`
 * (process values win); see `src/space/config.ts`, `.env.example`, `docs/scheduler.md`, `docs/storage.md`
 * `docs/events.md`, `docs/notify.md`, `docs/model.md`, `docs/chat.md`, `docs/panel.md`, `docs/peers.md`, `docs/terminal.md` and `docs/router.md`.
 */

export async function boot(ws: Workspace, config: Config, env: Record<string, string | undefined> = process.env) {
  // Built-in sign-in (docs/auth.md): the operator token is never empty then, or every caller past the gate would be the operator.
  if (config.auth === "builtin") config = { ...config, apiToken: await ensureOperatorToken(ws.home, config.apiToken) };
  const store = new Store(config.dbPath, { eventRetentionMs: config.eventRetentionMs });
  const auth = new AuthService(new AuthStore(store.db));
  if (config.auth === "builtin" && !auth.initialized()) console.error("[auth] SPACE_AUTH=builtin and no owner yet: every management route refuses until `space auth init` sets the password on this machine");
  const exposed = openBind(config.host, config.auth);
  if (exposed) console.error(`[auth] WARNING: ${exposed}`);
  const packageStore = new PackageStore(store.db);
  const packageInstaller = new PackageInstaller(ws, packageStore);
  await packageInstaller.recover();
  const version = await readVersion();
  const dev = env.SPACE_DEV === "1";
  const revision = await readRevision();
  // Publishers ai-space ships with (packages/publishers.json), then the operator's own keys.
  const packageTrustKeys = [...BUILTIN_PUBLISHERS.map((p) => p.publicKey), ...await Promise.all(config.packageTrustKeys.map((path) => Bun.file(path).text()))];
  const storage = await openStorage(ws, config);
  const packageEnvFor = async (app: string) => ({ ...await loadAppEnv(storage.appDataDir(app)), ...await storage.envFor(app) });
  // An installed package (docs/app-packages.md), as opposed to a spec-1 app directory.
  const isPackage = (app: string) => Boolean(packageStore.installed(app));
  const appEnvFor = (app: string) => isPackage(app) ? packageEnvFor(app) : storage.envFor(app);
  // The host's service manager (systemd, launchd), one for the supervisor below and for the packages that run on their own.
  const manager = hostManager(env, ws);
  // An app the owner switched to run on its own is a service of the operating system (docs/app-packages.md#running-on-its-own).
  const standalone = new StandaloneServices({
    manager,
    spaceId: packageStore.spaceId, envDir: join(ws.run, "env"), logDir: ws.logs,
  });
  const packageRuntime = new PackageRuntime({ envFor: packageEnvFor, logDir: ws.logs, standalone, settings: { get: (app) => packageStore.runtimeSetting(app), set: (app, setting) => packageStore.setRuntimeSetting(app, setting) } });
  let registerPackage: ((dir: string) => Promise<void>) | undefined;
  const activatePackage = async (app: string, failed?: (error: Error) => void) => {
    const installed = await packageInstaller.load(app);
    await storage.syncApp(app, parseStorageSpec(installed.manifest.storage));
    await packageRuntime.register(installed, failed);
    await registerPackage?.(installed.dir);
  };
  const microphones = new MicStore(store.db);
  // The conversations apps start (docs/talks.md); the service is made with the conversations below.
  const talkStore = new TalkStore(store.db);
  let talks: TalkService | undefined;
  /** The app was removed: what the person let it and its agents do was not said to a later app of its name. An installed package that is off, or changes its version, keeps it. */
  const forgetRights = (app: string) => {
    if (packageStore.installed(app)) return;
    if (talks) talks.forget(app);
    else talkStore.forget(app);
    permissions.forget(app); microphones.forget(app);
  };
  const packageLifecycle = new PackageLifecycle(packageInstaller, {
    suspend: (app) => packageRuntime.suspend(app),
    activate: activatePackage,
    verify: (app) => packageRuntime.verify(app),
    forget: async (app) => {
      await packageRuntime.forget(app);
      forgetRights(app);
    },
    remove: async (app) => {
      await packageRuntime.remove(app);
      scheduler.forget(app); registry.remove(app); bus.forget(app);
      await discover();
    },
  });
  const blockedPackages = new Set<string>();
  for (const { change, error } of await packageLifecycle.recover()) {
    blockedPackages.add(change.app);
    console.error(`[packages] ${change.app}: interrupted ${change.kind} ${change.id} could not be recovered and the app stays off: ${error}`);
  }
  for (const operation of packageStore.installed().filter((o) => !blockedPackages.has(o.app))) {
    // Not waited for: an app that never becomes ready would keep the Server from listening for 30 s.
    const failed = (e: Error) => console.error(`[packages] ${operation.app}: ${e.message}`);
    await activatePackage(operation.app, failed).catch(failed);
  }
  const studioDeps = { ws, installer: packageInstaller, lifecycle: packageLifecycle, store: packageStore, activate: activatePackage, log: (l: string) => console.error(`[studio] ${l}`) };
  const appCatalog = new AppCatalog({ db: store.db, sources: config.appCatalogs, studio: studioDeps, trustedKeys: packageTrustKeys });
  const packageConnections = new Connections(store.db, packageStore.spaceId);
  // Before the links: what a connection may share includes the registered spec-1 apps.
  const registry = new AppRegistry();
  // Signing a browser in on an app's direct origin for its assistant (docs/assistant.md#signing-in-on-the-direct-origin):
  // a ticket for the owner's panel session under builtin; under external without an operator token loopback is the operator
  // already and the direct origin needs none; otherwise (or with no direct origin) nothing changes.
  const handoff: "ticket" | "trusted" | undefined = !config.router.direct ? undefined : config.auth === "builtin" ? "ticket" : !config.apiToken ? "trusted" : undefined;
  const assistantSessions = new AssistantSessions({ live: (id) => auth.sessions().some((s) => s.id === id) });
  let packageGateway: PackageGateway;
  // The local mesh client (docs/mesh.md): read only, cached; a connection may dial a node it reports over plain HTTP.
  const mesh = new MeshReader({ env });
  // A package's `counterparts` and the publisher of its signature (docs/cross-machine.md#apps-that-find-themselves).
  const localCounterparts = (app: string): LocalCounterparts | undefined => {
    const a = packageRuntime.get(app);
    return a?.manifest.counterparts ? { ...a.manifest.counterparts, ...(a.publisher ? { publisher: a.publisher } : {}) } : undefined;
  };
  const packageLinks = new PackageLinks(packageConnections, {
    env,
    isPackage,
    mesh,
    log: (line) => console.log(line),
    name: config.name,
    handle: (_connection, meta, body, signal) => packageGateway.local(meta, body, signal),
    open: (connection, meta) => packageGateway.openFor(connection.id, meta.app as string, meta.path ?? "/", { local: meta.local === true, ...(meta.road === "mesh" ? { road: "mesh" as const } : {}), ...(meta.frame === undefined ? {} : { frame: meta.frame }) }),
    // Sent with the catalogue while the router's mesh site is up (docs/router.md#the-mesh-origin).
    meshOrigin: () => packageGateway.meshOrigin(),
    // Sent with the catalogue while the gateway has a direct origin (docs/router.md#the-direct-origin).
    directOrigin: () => packageGateway.directOrigin(),
    // Installed packages, then spec-1 apps with a service port, API-only (docs/app-packages.md#source-apps-over-a-connection).
    apps: () => [...packageStore.installed().filter((o) => packageRuntime.get(o.app)).map((o) => {
      const app = packageRuntime.get(o.app)!;
      const icon = sharedIcon(app);
      const counterparts = app.manifest.counterparts && app.publisher ? { counterparts: { protocol: app.manifest.counterparts.protocol, publisher: app.publisher } } : {};
      return { app: o.app, title: app.manifest.title ?? o.app, ...appI18n(app.manifest), version: o.version, page: !!app.manifest.launch, ...(icon.text ? { icon: icon.text } : {}), ...(icon.file ? { iconFile: true } : {}), ...counterparts };
    }), ...sourceSharedApps(registry.list().map((e) => e.manifest), isPackage)],
    owns: (app) => {
      if (isPackage(app)) return packageRuntime.get(app) !== undefined;
      const source = registry.get(app)?.manifest;
      return source !== undefined && sourceSharedApps([source], () => false).length > 0;
    },
    icon: (app) => sharedIconResponse(packageRuntime.get(app)),
  });
  packageGateway = new PackageGateway(packageRuntime, packageLinks, packageStore.spaceId);
  packageGateway.servicePort = (app) => {
    const m = registry.get(app)?.manifest;
    return m && m.spec !== 2 && !isPackage(app) ? m.service?.port : undefined;
  };
  if (config.packagePort !== undefined) packageGateway.start(config.packagePort, config.packageBaseUrl, config.router.direct ? `https://${config.router.direct.domain}:${config.router.direct.port}` : undefined);
  packageLinks.refresh();
  const packageCatalogue = new RemoteCatalogue(packageLinks);
  setTimeout(() => void packageCatalogue.refresh(), 8000).unref();
  // Service tokens (docs/cross-machine.md#service-tokens): this Space as the owner of an app, and as the Space an app asks.
  const serviceTokens = new ServiceTokens({ connections: packageConnections, local: localCounterparts, forward: (meta, body, signal, extra) => packageGateway.local(meta, body, signal, false, extra) });
  packageLinks.service = serviceTokens;
  const serviceClient = new ServiceClient({ links: packageLinks, catalogue: packageCatalogue, local: localCounterparts, apiUrl: `http://${reachHost(config.host)}:${config.port}` });
  const backups = await openBackups(config);
  // No target means backups are off: no task is registered, so none fails or shows as stale.
  let backupUrl = config.backupUrl;
  let backupId = targetId({ url: config.backupUrl, ...(config.backupS3 ? { s3: config.backupS3 } : {}) });
  const taskDefaults = backupTaskDefaults(ws, config);
  const { channels, errors: channelErrors, grants } = loadChannels(env);
  const notifyStore = new NotifyStore(config.dbPath);
  const notify = new NotifyService({
    store: notifyStore,
    channels,
    channelErrors,
    grants,
    imageDir: (app) => join(storage.appDataDir(app), "notify"),
  });
  // The built-in model gateway (docs/model-gateway.md): gateway.yaml's providers, loopback only. No file: off.
  // A file that does not load leaves it off with the reason, and the space running.
  // runtimes.yaml first: a gateway provider named like one of its runtimes is refused (docs/model.md#models).
  const loaded = await loadRuntimes(ws.home, env);
  const gatewayLoaded = await loadGateway(ws.home, env, { runtimes: [...loaded.config.runtimes.map((r) => r.name)] }).then((l) => ({ loaded: l, error: undefined }), (e: Error) => ({ loaded: undefined, error: e.message }));
  if (gatewayLoaded.error) console.error(`[model-gateway] ${gatewayLoaded.error}; the built-in model gateway answers 503 until it is fixed`);
  for (const w of gatewayLoaded.loaded?.warnings ?? []) console.warn(`[model-gateway] ${w}`);
  // Every price, from one book (docs/prices.md): the owner's gateway-prices.yaml, ai-space's price
  // catalogue (fetched daily from SPACE_PRICES_URL, this release's own copy until then), models.dev.
  const gatewayPrices = new PriceBook({ home: ws.home, env });
  await gatewayPrices.load();
  setActivePrices(gatewayPrices);
  const modelGateway = new ModelGateway({ ...(gatewayLoaded.loaded ? { config: gatewayLoaded.loaded.config } : {}), ...(gatewayLoaded.error ? { error: gatewayLoaded.error } : {}), prices: gatewayPrices });
  for (const w of loaded.warnings) console.warn(`[runtimes] ${w}`);
  for (const r of loaded.config.runtimes) if ("gateway" in r && r.gateway === "space" && !gatewayLoaded.loaded) console.error(`[runtimes] runtime ${r.name} answers through the built-in model gateway, but ${gatewayLoaded.error ?? "there is no gateway.yaml in the workspace"}`);
  const claudeSettings = new ClaudeSettingsFiles(join(ws.run, "claude-settings"));
  claudeSettings.sweep();
  const runtimes = new RuntimeRegistry(loaded.config, { gateway: modelGateway.link, claudeSettings });
  // Codex tiers from the installed CLI's catalogue, in the background: the built-in names serve until it answers.
  void refreshCodexTiers(runtimes, loaded.config.runtimes, (l) => console.log(`[runtimes] ${l}`), undefined, (loaded.config.machines ?? []).map((m) => m.ssh));
  // The bus (docs/events.md): http and stream deliveries of every stored event, and calls between apps.
  const busStore = new BusStore(config.dbPath);
  const bus = new Bus({
    store: busStore,
    events: store,
    servicePort: (app) => registry.get(app)?.manifest.service?.port,
    appFetch: (app) => packageRuntime.get(app)?.manifest.launch?.kind === "process" ? (path, init) => packageGateway.request(app, path, init) : undefined,
    onDead: (d, event) =>
      void notify
        .send(isConsumerKey(d.app) ? SPACE_APP : d.app, { level: "alert", title: `event ${d.event} not delivered${isConsumerKey(d.app) ? ` to ${d.app}` : ""}`, text: `Delivery #${d.id} (${d.kind}) gave up after ${d.attempts} attempt(s): ${d.lastError ?? "no error text"}${event ? `\nEvent #${event.id} from ${event.app} at ${new Date(event.at).toISOString()}` : ""}`, key: `bus:${d.app}:${d.event}`, windowMs: 3_600_000 })
        .catch((e) => console.error(`[bus] ${d.app}: dead-delivery notification rejected: ${(e as Error).message}`)),
  });
  // External consumers (docs/events.md#external-consumers): loaded into the bus now, so their deliveries resume.
  const consumers = new Consumers({ store: busStore, bus });
  const modelPreferences = new ModelPreferences(store.db, runtimes);
  const plainDefaults = () => ({ model: appDefault(runtimes, config.model.defaultModel), base: config.chatModel });
  const appDefaultModel = () => modelPreferences.read() ?? plainDefaults().model;
  const baseDefaultModel = () => modelPreferences.read() ?? plainDefaults().base;
  const modelStore = new ModelStore(config.dbPath, { retentionDays: config.model.retentionDays });
  // The status table (docs/model-machines.md#status): limits and successes from the calls, installed and signed in from probes.
  const prober = probeRuntime(undefined, undefined, undefined, undefined, () => modelGateway.problem());
  const runtimeHealth = new RuntimeHealth({ prober });
  runtimeHealth.seed(modelStore.lastOk());
  // Each runtime's last credit, quota or rate limit, read again from the ledger's errors and traces of the last eight days.
  runtimeHealth.seedLimits(modelStore.limitFailures(Date.now() - 8 * 86400_000));
  // Daily budgets per app and for the Space (docs/model.md#budgets): apps' calls past one are refused before a runtime.
  const modelBudgets = new ModelBudgets(modelStore);
  // The choices leave out a runtime whose CLI is missing and grey one that is not signed in (docs/model-machines.md#inventory).
  runtimes.setAvailability((machine, runtime) => availabilityOf(runtimeHealth.get(machine, runtime)));
  const foundClaude = () => {
    const c = machineRow(runtimeHealth, runtimes, "", "local").clis.find((x) => x.kind === "claude-code");
    return c?.installed && c.path ? c.path : undefined;
  };
  runtimes.setClaude(foundClaude);
  // An app's call that names a gateway model (`ds/deepseek-chat`) goes to the gateway directly, with no runtime.
  const model = new ModelService({ store: modelStore, runtimes, maxConcurrency: config.model.maxConcurrency, health: runtimeHealth, gateway: { link: modelGateway.link }, budgets: modelBudgets });
  const spaceModels = { tags: { ...SPACE_MODEL_SPEC.tags, [DEVELOP_TITLE_TAG]: "basic", [DEVELOP_COMMIT_TAG]: "basic", [TITLE_TAG]: "basic", "shortcut-interpret": "basic", "app-link": "basic", [CORRECTIONS_TAG]: "basic" } };
  // Per app and tag, when a call names no model (docs/model.md#app-models): panel overrides, the manifest, then the default above.
  const appModels = new AppModels(store.db, {
    // ai-space's own calls by tag (docs/model.md#app-models), each on the basic tier unless overridden.
    manifest: (app) => (app === SPACE_APP ? spaceModels : registry.get(app)?.manifest.model),
    fallback: appDefaultModel,
    runnable: (m) => {
      try {
        model.resolve(m);
        return true;
      } catch {
        // A gateway picture model is runnable too: for the app's picture calls (docs/model.md#models).
        try {
          return Boolean(model.gatewayModel(m, "image"));
        } catch {
          return false;
        }
      }
    },
    // A model on another machine (`box:codex/basic`) is a valid override too, and so is a gateway model.
    options: () => [...modelPreferences.options(), ...runtimes.machineTierOptions(), ...gatewayModelOptions(model.gatewayChoices())],
  });
  /** The model of a call ai-space makes itself: a bare tier would need a default runtime, which a Space may not have. */
  const spaceModel = (tag: keyof typeof spaceModels.tags) => appModels.resolve(SPACE_APP, tag).model;
  // The Models page's rows, for this panel and for a hub's (peers/serve.ts).
  const appModelRouteOpts = { appModels, apps: () => [SPACE_APP, ...registry.list().map((e) => e.manifest.app)], seenTags: (app: string) => modelStore.tags(app, Date.now() - 30 * 86400_000) };
  const chatStore = new ChatStore(config.dbPath);
  const chat = new ChatService({ store: chatStore, model, defaultModel: (app, tag) => appModels.resolve(app, tag), fileDir: (app) => join(storage.appDataDir(app), "chat") });
  // A chat turn the last process did not live to finish is closed here, with the text it had saved (docs/chat.md#turn).
  chat.settleInterrupted();
  // The widget apps embed is bundled once at boot; SPACE_DEV=1 rebuilds it on every request.
  const widget = buildWidget({ dev });
  // Agent tasks run on their runtime from the scheduler; their usage reaches the ledger from the run result.
  const recordAgent = recordAgentRun(model);
  const scheduler = new Scheduler({
    store,
    maxConcurrency: config.maxConcurrency,
    envFor: appEnvFor,
    runner: async (task, ctx) => {
      // An agent task spends without anyone at the keyboard: a used-up budget stops it before its runtime starts.
      const refused = refuseAgentTask(model, task);
      if (refused) return refused;
      const startedAt = Date.now();
      const result = isPackage(task.app)
        ? await runPackageTask(packageRuntime, task, { ...ctx, runtimes })
        : await runTarget(task.target, { ...ctx, runtimes });
      recordAgent(task, result, startedAt, Date.now());
      return result;
    },
    onFinish: createTaskNotifier({ notify, tasksChannel: config.notifyTasks }),
    onPublish: (event) => bus.onEvent(event),
  });
  const layout = new LayoutStore(store.db);
  const icons = new IconPacks(ws.home, store.db);
  const sessions = new SessionStore(store.db);
  // How often apps, agents and the panel's windows are opened, and for how long (docs/usage.md).
  const usage = new UsageService(new UsageStore(store.db, { retentionDays: config.usageRetentionDays }));
  // How long this Space has run, across restarts (docs/usage.md#uptime); the segment opens once it listens.
  const uptime = new UptimeStore(store.db);
  packageGateway.usageBeat = (app, tab) => { usage.beat(app, tab); };
  // Panel chat turns run in the background: a page closing does not stop them (docs/panel.md#chat).
  const agentRuns = new RunRegistry(store.db, { timeoutMs: config.chatTimeoutMs, onRunStart: usage.runStarted, onRunEnd: (run) => (usage.runEnded(run), noteTurn(run)), sourceOf: (runtime, model) => runSource({ runtimes, signedIn: (name) => runtimeHealth.get("", name)?.signedIn }, runtime, model) });
  const sentMessages = new SentMessages(store.db);
  const runPlans = new RunPlans(agentRuns);
  /** The status table hears of a turn on a CLI's own account; the gateway's models answer for their provider (gateway/service.ts). */
  const noteTurn = (run: { runtime: string; status: string; error: string | null }) => {
    // A refused sign-in: what the probe said an hour ago may not hold.
    if (runtimes.spec(run.runtime) && runtimeHealth.noteTurn(run)?.kind === "auth") probeRuntimes();
  };
  // What answered before is known at boot too, unless its sign-in was refused since.
  runtimeHealth.seed(new Map([...agentRuns.lastOk()].filter(([key]) => runtimes.spec(key.slice(1)))));
  runtimeHealth.seedRefusals([...modelStore.limitFailures(Date.now() - 8 * 86400_000), ...agentRuns.failures()]);
  const health = new HealthProbe();
  const widgets = new WidgetFeed(registry, { appFetch: (app, path, init) => packageGateway.request(app, path, init) });
  const { peers: peerConfigs, errors: peerErrors } = loadPeers(env);
  for (const [name, reason] of peerErrors) console.error(`[peers] ${name}: ${reason}`);
  // Once, at boot: the older channel still works; this names the way off it (docs/peers.md#moving-a-legacy-peer).
  if (peerConfigs.length) console.log(`[peers] ${peerConfigs.map((p) => p.name).join(", ")} on the legacy peer channel (SPACE_PEER_*), the older way; \`space peer migrate --all\` moves them onto package connections`);
  // Peers' events are mirrored here (docs/events.md): published under the same app name, marked with the peer.
  // A peer of SPACE_PEER_* is reached over HTTPS; one of a package connection over its channel (connection-peers.ts),
  // and what the hub keeps under its name survives until its connection's catalogue is read.
  const peers = new PeerHub(peerConfigs, {
    store: new PeerStore(store.db),
    channel: (id, meta, body, signal, opts) => packageLinks.request(id, meta, body, signal, opts),
    onEvents: (peer, list) => {
      for (const e of list) {
        try {
          scheduler.publish(e);
        } catch (err) {
          console.error(`[peers] ${peer}: event ${e.app}/${e.name} not mirrored: ${(err as Error).message}`);
        }
        if (e.app === SPACE_APP && e.name === "browser.asked") void tellOfPeerPage(peer, String(e.data?.id));
      }
    },
    onTurn: (peer) => void conversationPeers.refresh(peer),
  }, packageConnections.list().map(peerLabel));
  // The person's conversations (docs/unified-shell.md#as-built-the-record-beside-the-stores): the record, and the peers' lists; the service is made below, once Orders and Develop exist.
  const conversationStore = new ConversationStore(store.db);
  const openConversations = new OpenConversations();
  const conversationPeers = new PeerConversations(peers, conversationStore, { open: () => openConversations.all(), tells: () => workNotices?.on() ?? false });
  let conversations: ConversationService | undefined;
  // The work on every machine (docs/work.md), made with the conversations.
  let work: WorkService | undefined;
  let workNotices: WorkNotices | undefined;
  // A connection whose other Space grants this one its panel scope is a peer here, under the connection's label.
  const connectionPeers = new ConnectionPeers({ hub: peers, catalogue: packageCatalogue, connections: packageConnections, reserved: (name) => Boolean(registry.get(name)) });
  packageLinks.peerState = (id) => connectionPeers.status().find((s) => s.connection === id);
  // A model may name a peer (`box:codex/basic`): its answers go through the peer link (docs/model-machines.md).
  runtimes.attachRemote(peerRuntimes(peers, config.name));
  for (const r of config.peerModel) {
    const rt = runtimes.get(r);
    if (!rt?.capabilities.complete) console.error(`[model] SPACE_PEER_MODEL names ${r}, which is not a runtime here that answers requests`);
    else if (rt.machine) console.error(`[model] SPACE_PEER_MODEL names ${r}, whose answers run on ${rt.machine}; it is not offered to other spaces`);
  }
  const peerModelInfo = () => {
    const serves = config.peerModel.flatMap((name) => {
      const r = runtimes.get(name);
      if (!r?.capabilities.complete || r.machine) return [];
      const tiers = Object.fromEntries(runtimes.tierOptions().filter((o) => o.runtime === name).map((o) => [o.tier, o.model]));
      return [{ name, kind: r.kind, image: Boolean(r.capabilities.image), tiers }];
    });
    return serves.length ? { serves, cells: runtimeHealth.list().filter((c) => c.machine === "" && serves.some((s) => s.name === c.runtime)), resume: true } : undefined;
  };
  // What the status table flags when it cannot answer: every model something here is set to use.
  const usedModels = (): string[] => {
    const out = [appDefaultModel(), baseDefaultModel()];
    if (runtimes.default) out.push(`${runtimes.default.name}/default`);
    for (const e of registry.list()) {
      const m = e.manifest;
      const over = appModels.overrides(m.app);
      if (over.app) out.push(over.app);
      out.push(...Object.values(over.tags));
      if (m.model?.default) out.push(appModels.qualify(m.model.default)!);
      for (const t of Object.values(m.model?.tags ?? {})) out.push(appModels.qualify(t)!);
      for (const a of m.agents ?? []) if (a.runtime) out.push(`${a.runtime}/${a.model ?? "intermediate"}`);
    }
    // A gateway model (`ds/deepseek-chat`) is no runtime: it has no cell in the status table.
    return out.filter((m) => Boolean(m) && !model.namesGateway(m));
  };
  const machineCells = () =>
    statusTable({
      health: runtimeHealth,
      runtimes,
      used: usedModels(),
      peers: peers.names().flatMap((name) => {
        const info = peers.get(name)?.snapshot?.model;
        return info ? [{ machine: name, cells: info.cells, serves: info.serves }] : [];
      }),
    });
  const codexTiers = (specs: RuntimeSpec[]) => refreshCodexTiers(runtimes, specs, (l) => console.log(`[runtimes] ${l}`), undefined, runtimes.machineList().map((m) => m.ssh));
  const probeOnce = () =>
    Promise.all([
      runtimeHealth.probe(probeTargets(runtimes)),
      // Every agent CLI on each machine, used or not: the Models page's inventory.
      runtimeHealth.discover([{ machine: "" }, ...runtimes.machineList().map((m) => ({ machine: m.name, ssh: m.ssh }))]),
    ]).then(() => undefined);
  const runtimeWorked = new RuntimeWorked(store.db);
  const probeAll = async () => {
    await probeOnce();
    const adopted = await adoptFound({ home: ws.home, env, health: runtimeHealth, runtimes, worked: runtimeWorked });
    if (!adopted) return;
    if (adopted.written) console.log(`[runtimes] wrote runtimes.yaml with ${adopted.runs.join(", ")}: signed in here`);
    void codexTiers(adopted.runs.flatMap((name) => runtimes.spec(name) ?? []));
    await probeOnce();
  };
  const probeRuntimes = () => void probeAll().catch((e) => console.error(`[model] runtime probe failed: ${(e as Error).message}`));
  // Signing in to an agent CLI from the panel (docs/runtimes.md#signing-in): only one the probes found here.
  const cliHere = (kind: string) => machineRow(runtimeHealth, runtimes, "", "local").clis.find((c) => c.kind === kind);
  const cliLogins = new CliLogins({ pathOf: (kind) => cliHere(kind)?.path, signedIn: async (kind, path) => {
    const r = await prober({ machine: "", spec: { name: kind, kind, bin: [path] } as RuntimeSpec });
    return r.probeTimedOut || r.probeOffline ? undefined : r.signedIn === true;
  }, onSignedIn: probeAll, env });
  // And installing one that is missing (docs/runtimes.md#installing).
  const cliInstalls = new CliInstalls({ installed: (kind) => cliHere(kind)?.installed, onInstalled: probeAll, env });
  // Whether a conversation gets an answer here (docs/model-machines.md#readiness), for the start page and the hubs.
  const readiness = {
    here: () => readinessHere({ health: runtimeHealth, runtimes, resting: (provider) => modelGateway.restOf(provider) }),
    recheck: () => Promise.all([probeAll(), modelGateway.retryRefused()]).then(() => undefined),
  };
  const remote = { name: config.name, capabilities: () => peers.capabilities(), providerOf: (app: string, cap?: string) => peers.providerOf(app, cap), get: (name: string) => peers.get(name) };
  // The gateway's calls follow its prices (docs/model-gateway.md#prices): costed again at boot and after any price changes.
  const speechStore = new SpeechStore(config.dbPath);
  const repriceGateway = () => {
    try {
      const priceOf = (served: string) => modelGateway.priceOf(served);
      const n = modelStore.reprice(priceOf) + speechStore.reprice(priceOf);
      if (n) console.log(`[gateway-prices] ${n} earlier call${n === 1 ? "" : "s"} costed again at today's prices`);
    } catch (e) {
      console.error(`[gateway-prices] could not cost earlier calls again: ${(e as Error).message}`);
    }
  };
  repriceGateway();
  gatewayPrices.onChange(repriceGateway);
  modelGateway.onReload(repriceGateway);
  gatewayPrices.watch();

  // Speech (docs/speech.md): providers by kind from providers.yaml, else voice-studio here or on its one peer.
  // A file that does not load leaves speech off with the reason, and the space running.
  // Read again when Settings → Model gateway saves the speech choice or the gateway changes (SpeechService.reload).
  const loadSpeechState = async () => {
    const loaded = await loadSpeech(ws.home, env).then((l) => ({ ...l, error: undefined as string | undefined }), (e: Error) => ({ config: undefined, source: "file" as const, warnings: [] as string[], error: e.message }));
    if (loaded.error) console.error(`[speech] ${loaded.error}; speech calls answer 503 until it is fixed`);
    // A provider through the built-in model gateway names one of gateway.yaml's providers: openai-compatible needs its openai base, minimax either base, gemini its realtime socket (docs/model-gateway.md#speech).
    if (loaded.config) loaded.warnings.push(...checkGatewayProviders(loaded.config, (name) => {
      const p = modelGateway.link.provider(name);
      const off = modelGateway.providerOff(name);
      return p ? { openai: Boolean(p.openai), messages: Boolean(p.messages), realtime: Boolean(p.realtime), ...(off ? { off } : {}) } : undefined;
    }, modelGateway.enabled));
    for (const p of loaded.config?.providers ?? []) if (p.kind === "voice-studio" && p.machine && !peers.get(p.machine)) console.error(`[speech] provider ${p.name} names machine ${p.machine}, which is not a peer here`);
    return {
      ...(loaded.config ? { config: loaded.config } : {}),
      ...(loaded.error ? { configError: loaded.error } : {}),
      source: loaded.source,
      warnings: loaded.warnings,
      adapters: loaded.config
        ? buildAdapters(loaded.config, {
            voiceStudio: {
              hasLocal: (app, cap) => Boolean(bus.capability(app, cap)),
              servicePort: (app) => registry.get(app)?.manifest.service?.port,
              callLocal: speechCalls.callLocal,
              callRemote: (req, caller, peer, app, cap) => speechCalls.callRemote(req, caller, peer, app, cap),
              peers,
            },
            gateway: modelGateway.link,
          })
        : [],
    };
  };
  const speechCalls = capabilityCaller({ bus, store: busStore, remote });
  const speechState = await loadSpeechState();
  for (const w of speechState.warnings) console.warn(`[speech] ${w}`);
  const speech = new SpeechService({
    ...speechState,
    store: speechStore,
    localOnly: (app) => registry.get(app)?.manifest.speech?.localOnly === true,
  });
  const dictationLength = new DictationLength(store.db);
  const spokenCorrections = new SpokenCorrections(store.db);
  const reloadSpeech = async () => speech.reload(await loadSpeechState());
  // Shortcuts (docs/shortcuts.md): the actions the command box and the Shortcuts panel run, as the operator.
  const shortcutStore = new ShortcutStore(config.dbPath);
  const shortcuts = new Shortcuts({
    store: shortcutStore,
    bus,
    scheduler: { runNow: (id) => scheduler.runNow(id), getTask: (id) => store.getTask(id), listTasks: () => store.listTasks(), listRuns: (id, limit) => store.listRuns(id, limit) },
    running: (app) => Boolean(registry.get(app)?.manifest.service?.port || packageRuntime.get(app)),
    peers: {
      capabilities: () => peers.capabilities(),
      call: async (peer, app, capability, body) => {
        const client = peers.get(peer);
        if (!client) throw new Error(`unknown peer: ${peer}`);
        const res = await client.forward(new Request("http://peer/", { method: "POST", headers: { "content-type": "application/json" }, body }), `/api/peer/call/${encodeURIComponent(app)}/${encodeURIComponent(capability)}`, { headers: { "x-space-caller": `${config.name}/space`, accept: "application/json" } });
        return { status: res.status, body: await res.text() };
      },
    },
    log: (m) => console.log(`[shortcuts] ${m}`),
  });
  // The panel's public address, for the links in notices and fix reports; empty without SPACE_PANEL_HOST.
  const panelBase = panelOrigin(config.router);
  const browserPage = (hash: string) => `${panelBase ?? `http://127.0.0.1:${config.port}`}/browser#${hash}`;
  // A page on a peer waits for the person: the peer may have no address they can open and no channel they read; this hub's do.
  const tellOfPeerPage = async (peer: string, id: string) => {
    try {
      const client = peers.get(peer);
      const t = client && await waitingOn(client, id);
      if (t) await notify.sendSpace({ level: "warn", title: `${t.name} · ${peer}`, text: t.reason, url: browserPage(`${encodeURIComponent(peer)}/${id}`), key: `browser:${peer}/${id}` });
    } catch (e) {
      console.error(`[browser] page ${id} on ${peer}: ${(e as Error).message}`);
    }
  };
  // The proxy's configuration follows the registry (docs/router.md); a failed write never stops a sync.
  // Caddy sends this with every app's `/_space/*`; ai-space trusts `X-Space-App` only with it (usage/api.ts routerApp).
  const routerKey = randomBytes(24).toString("hex");
  const router = new Router({
    config: config.router,
    routerKey,
    apps: () => registry.list().map((e) => e.manifest),
    panelPort: config.port,
    file: join(ws.run, "Caddyfile"),
    socket: join(ws.run, "caddy.sock"),
    logDir: join(ws.logs, "router"),
    ...(config.packagePort !== undefined ? { packagePort: config.packagePort } : {}),
    log: (l) => console.error(`[router] ${l}`),
    // The gateway hands out tickets on the mesh origin only while the file Caddy loaded has its site (docs/router.md#the-mesh-origin).
    ...(config.router.mesh ? { onSync: () => packageGateway.setMeshBase(router.meshOrigin()) } : {}),
  });
  // The mesh origin's site follows this node's mesh address (docs/router.md#the-mesh-origin), through the router's own sync.
  // Without the package gateway there is nothing to serve there.
  let meshRoad: MeshRoad | undefined;
  if (config.router.mesh && router.enabled) {
    if (config.packagePort === undefined) console.error("[router] SPACE_MESH_DOMAIN needs SPACE_PACKAGE_PORT (the package gateway); the mesh origin is off");
    else {
      meshRoad = new MeshRoad({
        mesh,
        log: (l) => console.error(l),
        onChange: async (address) => { await router.setMeshAddress(address); },
      });
      void meshRoad.start();
    }
  }

  // Service supervision (docs/supervision.md): under SPACE_SUPERVISOR=space one user unit per app
  // (systemd on Linux, a LaunchAgent on macOS), kept in step with its manifest on every sync;
  // under operator, the operator's units as before. The manager is the host's, made above.
  const supervisor = new Supervisor({
    mode: config.supervisor,
    envDir: join(ws.run, "env"),
    manager,
    envFor: (app) => storage.envFor(app),
    probe: async (port, path) => {
      try {
        return (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2_000) })).ok ? "ok" : "down";
      } catch {
        return "down";
      }
    },
    log: (l) => console.error(`[services] ${l}`),
  });
  if (config.supervisor === "space" && !(await manager.available())) console.error(`[services] SPACE_SUPERVISOR=space, but services cannot start: ${manager.unavailable}`);
  // launchd appends to one file per app and never rotates it: keep each under its cap, hourly.
  if (config.supervisor === "space" && manager instanceof Launchctl) {
    const rotate = () => void manager.rotateLogs().then((apps) => apps.forEach((a) => console.error(`[services] ${a}: log rotated`)), (e) => console.error(`[services] log rotation: ${(e as Error).message}`));
    rotate();
    setInterval(rotate, 3_600_000).unref();
  }

  // Neither does what opens ai-space's own log where there is no journal (launchd, the Windows launcher).
  if (logsToFile()) {
    const rotate = () => {
      try {
        if (rotateOwnLog(join(ws.logs, "space.log"))) console.error("[services] space: log rotated");
      } catch (e) {
        console.error(`[services] space: log rotation: ${(e as Error).message}`);
      }
    };
    rotate();
    setInterval(rotate, 3_600_000).unref();
  }

  const backupTasks = (manifest: Manifest) => {
    const backup = backupUrl ? backupTask(manifest.app, parseBackupSpec(manifest.backup), taskDefaults) : undefined;
    if (backup && manifest.tasks.some((t) => t.name === BACKUP_TASK)) throw new Error(`task name "${BACKUP_TASK}" is reserved for ai-space's backup task; rename it, or set backup: false to bring your own`);
    return backup ? [backup] : [];
  };
  // Settings → Backups wrote a target to the environment (docs/backup.md#settings): open it, and have the tasks follow.
  const applyBackups = async () => {
    const next = backupConfig(env, config.name);
    const { url, s3 } = next;
    const moved = targetId(next) !== backupId;
    backupUrl = url;
    backupId = targetId(next);
    const target = openTarget({ backupUrl: url, ...(s3 ? { backupS3: s3 } : {}) });
    backups.target = target;
    if (moved && target) {
      await backups.store.clear();
      void rebuildIndex(backups.store, target, () => backups.target === target).catch((e) => console.error(`[backup] ${target.url} could not be read: ${(e as Error).message}`));
    }
    for (const { manifest } of registry.list()) {
      try {
        scheduler.syncManifest(Scheduler.schedulable(manifest), backupTasks(manifest));
      } catch (e) {
        console.error(`[backup] ${manifest.app}: ${(e as Error).message}`);
      }
    }
    scheduler.syncBuiltin(spaceManifest(taskDefaults, undefined, { backups: Boolean(url) }));
  };

  // Storage first, so a command task started right after sync already sees its DATABASE_URL.
  // Returns the tasks the services contribute for the app: its backup task, unless the manifest opts out.
  const provision = async (manifest: Manifest, localUrl?: string) => {
    if (manifest.app === SPACE_APP) throw new Error(`the app name "${SPACE_APP}" is reserved for ai-space itself`);
    for (const w of manifest.warnings ?? []) console.error(`[space] ${manifest.app}: ${MANIFEST_FILE}: ${w}`);
    const result = await storage.syncApp(manifest.app, parseStorageSpec(manifest.storage));
    for (const p of result.created) console.log(`[storage] ${manifest.app}: created ${p}`);
    for (const n of result.orphaned) console.log(`[storage] ${manifest.app}: ${n} left the manifest, kept as orphaned`);
    notify.syncApp(manifest.app, parseNotifySpec(manifest.notify, { title: manifest.title }));
    bus.syncApp(manifest.app, { events: manifest.events, provides: manifest.provides });
    const backup = backupTasks(manifest);
    // An app with an assistant opens on its direct origin for a viewer at this machine, through the panel's open entry.
    const localOpen = localOpenFor(manifest, localUrl, handoff);
    await registry.set(manifest.spec === 2 && packageRuntime.get(manifest.app)?.manifest.launch ? { ...manifest, url: `/_space/apps/${encodeURIComponent(manifest.app)}?${ENTRY_HINTS}` } : manifest, { localUrl, ...(localOpen ? { localOpen } : {}) });
    // After storage, so the unit's environment has the app's space.env. Never throws: a unit that
    // fails is recorded and shows on the Services list, the rest of the app still registers.
    if (manifest.spec !== 2) await supervisor.apply(manifest);
    void router.sync();
    return backup;
  };

  // What this machine registers for a manifest: boot and the sync routes go through the same step.
  const resolve = (manifest: Manifest) => manifest.spec === 2 ? manifest : applyEnvOverrides(manifest, env, { domain: config.router.domain });
  const loadApp = async (dir: string, changing = false): Promise<Manifest> => {
    if (!changing && packageLifecycle.list().some((c) => c.app === basename(dir) && c.state === "pending")) throw new Error("package is changing version");
    const operation = packageStore.installed(basename(dir));
    if (!operation) return loadManifest(dir);
    const installed = await packageInstaller.load(operation.app);
    if (installed.dir !== dir) throw new Error("package identity conflicts with an extra app directory");
    await packageRuntime.register(installed);
    return installed.manifest;
  };
  const syncDir = async (dir: string, changing = false) => {
    const loaded = await loadApp(dir, changing);
    const manifest = resolve(loaded);
    // A viewer at this machine opens a routed path url on loopback instead (docs/router.md#a-viewer-at-this-machine).
    const extra = await provision(manifest, loaded.spec === 2 ? undefined : loopbackUrl(loaded, env, { domain: config.router.domain }));
    scheduler.syncManifest(Scheduler.schedulable(manifest), extra);
  };

  // Everything under apps/ plus SPACE_APPS; read again by `POST /api/apps/sync`.
  // Each pass also refreshes the workspace skill links and the guide, so a session started by hand
  // sees every app's skills and the operator's latest AGENTS.local.md.
  const discover = async () => {
    const dirs = [...(await discoverApps(ws)), ...config.extraAppDirs];
    try {
      const links = await linkSkills(ws.home, SHARED_SKILLS, dirs);
      if (links.removed.length || links.renamed.length) console.error(`[space] skills: ${describeSkillLinks(links)}`);
      for (const p of (await syncGuide(ws.home, localMachine(ws.home, config.name))).updated) console.error(`[space] regenerated ${p}`);
    } catch (e) {
      console.error(`[space] skills: could not refresh the links in ${ws.home}: ${(e as Error).message}`);
    }
    return dirs;
  };
  registerPackage = async (dir) => {
    const app = basename(dir), before = registry.get(app)?.manifest;
    await syncDir(dir, true);
    await discover();
    if (!before) dashboards.arrived(app);
    else if (!before.widgets.length) dashboards.carded(app);
  };
  const skippedNames = new Set<string>();
  for (const dir of await discover()) {
    try {
      await syncDir(dir);
    } catch (e) {
      skippedNames.add(basename(dir));
      console.error(`[space] skipping ${dir}: ${(e as Error).message}`);
    }
  }
  // A peer named like a local app would make `<name>/` ambiguous on the panel.
  for (const p of peerConfigs) {
    if (registry.get(p.name)) {
      console.error(`[peers] peer "${p.name}" has the name of a local app; rename one of them`);
      process.exit(1);
    }
  }
  // ai-space's own tasks: the space.db snapshot and the weekly verification of every app's newest snapshot.
  scheduler.syncBuiltin(spaceManifest(taskDefaults, undefined, { backups: Boolean(backupUrl) }));
  // The team (docs/orders.md#team): the built-in Director and Engineer and the members the person adds.
  const team = new TeamStore(store.db);
  // What an agent may do (docs/permissions.md): the person's levels and switches, beside the team's rows.
  const permissions = new PermissionService({
    store: new PermissionStore(store.db, (agent) => team.byAgent(agent)?.permission),
    team,
    subjects: async () => policySubjects({ apps: registry.list(), projects: developStore.projects(), icons: await icons.overrides() }),
    machines: () => peers.names(),
    runs: agentRuns,
  });
  // After the built-in: tasks of an app whose directory disappeared while ai-space was down: no sync registered
  // it, so nothing would ever forget it. A skipped directory of that name is not gone, only broken.
  for (const app of scheduler.leftovers()) {
    if (skippedNames.has(app)) continue;
    const s = scheduler.forget(app);
    if (!s) continue;
    bus.forget(app);
    forgetRights(app);
    console.error(`[space] ${app}: no directory in the workspace, ${s.orphaned.length} task(s) orphaned`);
  }
  // The units of apps that left while the space was down; a skipped directory still owns its unit.
  for (const app of await supervisor.sweep(new Set([...registry.list().map((e) => e.manifest.app), ...skippedNames, ...packageStore.installed().map((o) => standalone.key(o.app))]))) console.error(`[services] ${app}: no app of that name, its unit was removed`);
  notify.start();
  bus.start();
  await scheduler.start();
  peers.start();
  // The workspace memory on every machine (docs/app-spec.md#memory-on-several-machines): while this Space lists peers,
  // it merges their memory with its own over the peer channel, beside the snapshot refresh.
  const memorySync = new MemorySync({
    dir: memoryDir(ws, { kind: "shared" }),
    statePath: join(ws.data, "memory-sync.json"),
    machine: config.name,
    peers: () => peers.names().flatMap((name) => {
      const c = peers.get(name);
      return c ? [{ name, down: c.health() !== "ok", request: (path: string, init?: RequestInit & { headers?: Record<string, string> }) => c.request(path, init) }] : [];
    }),
  });
  memorySync.start();
  // Installed and signed in: at boot and every hour, without spending tokens.
  probeRuntimes();
  const probeTimer = setInterval(probeRuntimes, 3_600_000);
  probeTimer.unref();
  void router.sync();

  const moodInbox = new Inbox(notifyStore.db);
  // A viewer at this machine opens its apps on loopback (docs/router.md#a-viewer-at-this-machine).
  // Only a person's client: an app's, an agent run's or a script's call hands the url on to people elsewhere.
  const isLocalViewer = (req: Request, server: unknown) => localViewer(req, server, { on: config.localOpen, client: (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }) });
  const panelRoutes = createPanelRoutes({
    localViewer: isLocalViewer,
    ...(config.router.direct ? { direct: { origins: () => router.directOrigins(), space: packageStore.spaceId, open: (app: string) => (handoff === "ticket" && opensSignedIn(registry.get(app)?.manifest) ? `/_space/open/${encodeURIComponent(app)}` : undefined), site: (app: string) => (packageRuntime.get(app)?.manifest.launch ? packageGateway.directSite(app) : undefined) } } : {}),
    // A package's origin on the mesh origin, where the panel probes `/_space/mesh` (docs/router.md#the-mesh-origin).
    ...(meshRoad ? { mesh: { site: (app: string) => (packageRuntime.get(app)?.manifest.launch ? packageGateway.meshSite(app) : undefined), space: packageStore.spaceId } } : {}),
    // "Add an app from a link" reads the page on whichever runtime this space has, as every other
    // model call does: a machine with only Codex has no `claude` to spawn.
    resolveLink: async (link) => {
      const r = await spaceCall(model, { prompt: linkPrompt(link), system: "You answer one request from an application. Reply with exactly what it asks for and nothing else.", model: spaceModel("app-link"), mode: "full", tag: "app-link", tools: ["WebFetch"], timeoutMs: 180_000, maxTokens: 1000 });
      if (!r.ok) throw new Error(r.error);
      return parseLinkAnswer(r.text);
    },
    sharedApps: (hidden) => peers.withAgents(packageCatalogue.views(hidden), hidden),
    sharedIcon: (connection, app) => packageCatalogue.icon(connection, app),
    packageCheckUrl: (app, check) => `http://127.0.0.1:${config.port}/api/panel/packages/apps/${encodeURIComponent(app)}/checks/${encodeURIComponent(check)}`,
    ws,
    registry,
    layout,
    widgets,
    ownWidgets: async (req) => (work && (await callerApp(req)) === null ? [work.widget(), ...madeWidgets.views()] : []),
    madeWidgets: { act: async (req, id, action, done) => ((await widgetOwner(req)) === undefined ? madeWidgets.act(id, action, done) : { ok: false, status: 403, error: "only the person ticks a check" }), refresh: (id) => madeWidgets.refresh(id) },
    // The Space's mood for the desk pets (docs/app-spec.md#space-mood); `feedback` is made below and read on a request.
    mood: new SpaceMood({
      running: () => agentRuns.running(),
      waiting: () => agentRuns.waiting(),
      recent: (ms) => agentRuns.list({ recentMs: ms, limit: 200 }),
      unread: () => moodInbox.summary().unread,
      alerts: (since) => moodInbox.alerts(since),
      feedback: () => {
        const c = feedback.counts();
        return c.later + c.review;
      },
      problems: () => ops.openProblems(),
      title: (agent) => {
        const builtin = builtinAgentViews().find((v) => v.id === agent);
        if (builtin) return { en: builtin.title, ...(builtin.i18n?.zh?.title ? { zh: builtin.i18n.zh.title } : {}) };
        const { app, name } = agentParts(agent), away = awayOf(app);
        if (away) {
          const there = [...peers.agents(new Set()), ...peers.implicitAgents(new Set())].find((v) => v.peer === away.peer && v.app === away.app && v.name === name);
          return there && { en: there.title, ...(there.i18n?.zh?.title ? { zh: there.i18n.zh.title } : {}) };
        }
        const m = registry.get(app)?.manifest;
        const a = agentOf(m, name);
        if (!m || !a) return undefined;
        const zh = m.i18n?.zh?.agents?.[a.name]?.title ?? (isImplicit(m, name) ? m.i18n?.zh?.title : undefined);
        return { en: a.title, ...(zh ? { zh } : {}) };
      },
    }),
    health,
    peers,
    icons,
    onCreate: syncDir,
    runningTasks: (app) => scheduler.runningTasks(app),
    onRemove: async (app) => {
      scheduler.forget(app);
      bus.forget(app);
      forgetRights(app);
      void router.sync();
    },
    supervision: { mode: supervisor.mode, lastOf: (app) => (supervisor.mode === "space" ? supervisor.lastOf(app) : undefined) },
    ...(supervisor.mode === "space"
      ? {
          stopService: async (app: string) => {
            try {
              await supervisor.remove(app);
              return { ok: true };
            } catch (e) {
              return { ok: false, error: (e as Error).message };
            }
          },
        }
      : config.serviceStop
        ? { stopService: (app: string) => runStopCommand(config.serviceStop, app) }
        : {}),
  });
  /** An event of ai-space itself (docs/events.md#events-of-ai-space-itself), published as the app `space`. */
  const publishSpace = (name: string, data: Record<string, unknown>) => scheduler.publish({ app: SPACE_APP, name, data });
  // `space/counterparts.changed` when an app's copies on connected Spaces change (docs/events.md#events-of-ai-space-itself).
  const stopCounterparts = watchCounterparts({ catalogue: packageCatalogue, client: serviceClient, apps: () => packageStore.installed().map((o) => o.app).filter((app) => localCounterparts(app)), publish: (data) => publishSpace("counterparts.changed", data) });
  // Run tokens: a conversation's SPACE_RUN_TOKEN, the only credential the delegation routes take from an agent.
  const runTokens = new RunTokens(agentRuns);
  // What this Space runs on is its manager's to change: no app, agent's turn, consumer or hub (auth/manager.ts).
  const spaceManager = managerGuard({
    token: config.apiToken,
    isDevice: (t) => Boolean(auth.verifyDevice(t)),
    isOther: async (t) => tokenEquals(t, config.hubToken) || runTokens.callerOf(t) !== undefined || Boolean(await storage.appForToken(t)) || Boolean(consumers.authenticate(t)),
  });
  // Webhooks (docs/hooks.md): a signed request from outside becomes one event.
  const hooks = new HooksService({ store: new HookStore(store.db), publish: (e) => scheduler.publish(e), tasks: () => store.listTasks() });
  const callerApp = (req: Request) => callerAppOf(req, { operatorToken: config.apiToken, hubToken: config.hubToken, isDevice: (t) => Boolean(auth.verifyDevice(t)), appForToken: (t) => storage.appForToken(t) });
  // The names this Space answers (DNS rebinding; src/space/auth/hosts.ts): guardHosts below, and the `self` routes that take the owner without a token.
  const knownHosts = hostRules({ panelHost: config.router.panelHost, domain: config.router.domain, allowed: config.allowedHosts, ...(config.router.direct ? { direct: config.router.direct.domain } : {}), ...(config.router.mesh ? { mesh: config.router.mesh.domain } : {}) });
  /** For routes under the gate's `self` policy that also take a run token: undefined for the owner, else the refusal. */
  const selfOwner = (refusal: string) => async (req: Request): Promise<Response | undefined> => {
    const unknown = unknownHost(req, knownHosts);
    if (unknown) return unknown;
    const refused = config.auth === "builtin" ? await gateCheck(req, "owner", { mode: config.auth, auth, operatorToken: config.apiToken, isAppCredential: async () => false }) : undefined;
    if (refused) return refused;
    return (await callerApp(req)) === null ? undefined : new Response(JSON.stringify({ ok: false, error: refusal }), { status: 403, headers: { "content-type": "application/json" } });
  };
  /** A hub acts as the owner on most `self` routes; the made widgets are not its to make, change or tick (docs/dashboards.md#made-widgets). */
  const widgetOwner = async (req: Request): Promise<Response | undefined> => {
    const refusal = "made widgets are the owner's or a turn's";
    return tokenEquals(bearer(req), config.hubToken) ? Response.json({ ok: false, error: refusal }, { status: 403 }) : selfOwner(refusal)(req);
  };
  // Dashboards and the components agents make for them (docs/dashboards.md), and how the shell around them looks (docs/interface.md).
  const componentStore = new ComponentStore(store.db);
  const componentExists = (id: string) => componentStore.get(id) !== null;
  const remoteOffer = new RemoteOffer(store.db);
  const dashboards = new DashboardService({ store: new DashboardStore(store.db), screens: () => layout.read().screens, catalogue: () => panelCatalogue({ registry, layout, peers, shared: (hidden) => peers.withAgents(packageCatalogue.views(hidden), hidden) }), componentExists, builtin: () => {
    const { hiddenWidgets, sizes } = layout.read();
    return [WORK_WIDGET, ...madeWidgets.cards()].filter((w) => !hiddenWidgets.includes(w.id)).map((w) => ({ ...w, size: sizes[w.id] ?? w.size }));
  }, used: (arriving) => registry.list().some((e) => e.manifest.app !== arriving) || conversationStore.any() || ordersStore.any(), onNew: () => remoteOffer.begin() });
  const shellInterface = new InterfaceService({ store: new InterfaceStore(store.db), dashboards, componentExists });
  const conversationOf = (runId: string) => {
    const run = agentRuns.get(runId);
    return (run && conversations?.ofRun(run)) ?? null;
  };
  const components = new ComponentService({ store: componentStore, tell: (news) => dashboards.tell(news), forget: (ref) => dashboards.forget(ref), conversationOf });
  // Widgets agents make (docs/dashboards.md#made-widgets), shown among the apps' and on the phone's Home Screen.
  const madeWidgets = new MadeWidgetService({
    store: new MadeWidgetStore(store.db),
    tell: (news) => dashboards.tell(news),
    forget: (ref, id) => {
      dashboards.forget(ref);
      layout.update({ hiddenWidgets: { [id]: false }, sizes: { [id]: null } });
    },
    conversationOf,
    scheduled: (by) => {
      // The run first: a new topic's first turn has no session in the topic's row yet.
      const topicId = ordersStore.topicOfRun(by.runId)?.id ?? delegations.bindingOf(by).topicId;
      return topicId === null ? [] : ordersStore.scheduledTexts(topicId);
    },
  });
  // The Develop page (docs/develop.md): made once the worktrees service exists, below; the chat route asks it for a Developer turn's directory.
  let develop: DevelopService | undefined;
  const developTurns = {
    turn: (id: number) => (develop ? develop.turn(id) : Promise.resolve({ ok: false as const, status: 503, error: "the Develop page is starting" })),
    place: (at: { session: number } | { project: number }) => (develop ? develop.place(at) : Promise.resolve({ ok: false as const, status: 503, error: "the Develop page is starting" })),
    started: (id: number, run: { id: string; message: string; runtime: string }) => develop?.started(id, run),
    sessionStarted: (id: number, sid: string) => develop?.sessionStarted(id, sid),
  };
  const sessionIndex = new SessionIndex(store.db);
  sessions.onRename((agent, from, to) => sessionIndex.rename(agent, from, to));
  const agents = createAgents({ machine: config.name, dbPath: config.dbPath, actionCatalogue: () => shortcuts.catalogue(), develop: developTurns,
    // The command box's model layer: the space's basic tier, slim, no tools or thinking (docs/shortcuts.md#model-interpretation).
    interpret: async (prompt, system, signal) => answerText(await spaceCall(model, { prompt, system, model: spaceModel("shortcut-interpret"), mode: "slim", tag: "shortcut-interpret", tools: [], timeoutMs: 20_000, maxTokens: 400, thinking: 0 }, { signal })),
    shortcuts: shortcutStore, holdApp: async (app) => packageRuntime.get(app) ? (await packageRuntime.acquire(app, false)).release : undefined, ws, registry, layout, sessions, runs: agentRuns, sent: sentMessages, runtimes, defaultModel: config.chatModel, baseDefaultModel, standIn: () => (modelPreferences.read() ? undefined : standIn(runtimes, config.chatModel)), appModel: (app) => ({ override: appModels.overrides(app).app, manifest: registry.get(app)?.manifest.model?.default }), envFor: appEnvFor, peers, icons, capabilities: () => [...bus.capabilities(), ...peers.capabilities()], sharedSkills: SHARED_SKILLS, browser: browserEnabled(env),
    conversations: () => conversations,
    isTalk: (agent, at) => talks?.holds(agent, at) ?? false,
    callerApp, agentCallers: config.agentCallers, localViewer: isLocalViewer, teamModel: (agent) => team.byAgent(agent)?.model, clipMode: (agent, mode) => permissions.clip(agent, mode),
    runTokens, apiUrl: `http://${reachHost(config.host)}:${config.port}`, teamRoster: () => team.list(), mayDelegate: (at) => delegations.mayStart(at),
    // Search over every agent's sessions (docs/sessions.md#search).
    index: sessionIndex,
    // Chat cards read and act on their app as the operator (docs/chat-cards.md).
    cardCall: async (app, capability, body) => {
      const r = await bus.call(SPACE_APP, app, capability, { body, contentType: "application/json", accept: "application/json" });
      return { status: r.status, body: new TextDecoder().decode(r.body) };
    } });
  const agentRoutes = agents.routes;
  // Feedback from app pages, and the Fix Engineer (`space/ui-fixer`) it hands the fixes to (docs/feedback.md).
  const chatRoute = (agentRoutes["/api/agents/:app/:agent/chat"] as { POST: Parameters<typeof localFixer>[0] }).POST;
  const todoPlaces = {
    name: config.name,
    bus,
    local: () => {
      const m = registry.get(TODO_APP)?.manifest;
      return m ? { provides: Boolean(m.provides?.some((c) => c.name === "add")), ...(m.url ? { url: m.url } : {}) } : undefined;
    },
    peers: () => peers.names().flatMap((name) => (peers.get(name) ? [{ name, client: peers.get(name)! }] : [])),
  };
  // The models the Fix Engineer can run on: this machine's chat runtimes, and a peer's as its snapshot lists them.
  const localFixerModels = () => runtimes.tierOptions().filter((o) => o.capabilities.chat && !o.unavailable).map(({ value, runtime, tier, model }) => ({ value, runtime, tier, model }));
  // A fix on this machine is an order for the Fix Engineer (docs/feedback.md#through-orders); the orders service is made below.
  let fixDesk: ReturnType<typeof fixOrders> | undefined;
  const feedback = new FeedbackService({
    store: new FeedbackStore(store.db),
    name: config.name,
    orders: { start: (o) => fixDesk!.start(o), conclude: (topic, state, summary) => fixDesk!.conclude(topic, state, summary) },
    imageDir: join(ws.data, "feedback", "images"),
    panelBase,
    app: (app) => {
      const m = registry.get(app)?.manifest;
      return m ? { title: m.title ?? m.app, ...(m.i18n?.zh?.title ? { zhTitle: m.i18n.zh.title } : {}), ...(m.repo ? { repo: m.repo } : {}), hasDeployCheck: Boolean(m.deploy?.check.length) } : undefined;
    },
    todo: () => todoSinkFor(todoPlaces),
    todoAt: (peer) => todoSinkFor(todoPlaces, peer),
    fixer: fixerPort(localFixer(heldChat(chatRoute), agentRuns), peerFixer((name) => {
      const c = peers.get(name);
      return c ? (path, init) => c.request(path, init) : undefined;
    })),
    machines: () => peers.names(),
    models: (machine) => (machine ? fixerModels(peers.get(machine)?.snapshot?.agents) : localFixerModels()),
    deploy: (app) => {
      const repo = registry.get(app)?.manifest.repo;
      return deployFromOrigin(ws.home, app, repo ? { repo } : {});
    },
  });
  // Orders (docs/orders.md): the built-in capture target `space/order`, topics sorted by one model call, and turns
  // of the Director (`space/director`) started in process through the chat route, as the Fix Engineer's are.
  const ordersStore = new OrdersStore(store.db, { dataDir: ws.data });
  // A session an order topic points at outlives the chat sessions' retention, for the agent that leads the topic.
  // Pages (docs/pages.md): W-Pages built in; a page's conversation is reached through the agents' routes in process.
  const pages = new Pages({ db: store.db, data: ws.data, serverPort: config.port, env, agentRoutes, peers });
  sessions.exempt((agent) => [...ordersStore.pinnedSessions(agent), ...pages.store.pinnedSessions(agent), ...(develop?.pinnedSessions(agent) ?? []), ...delegations.pinnedSessions(agent)]);
  /** An agent of this Space: a built-in one, or an app's (a delegate, a topic's lead). */
  const agentExists = (id: string) => {
    const { app, name } = agentParts(id);
    if (app === SPACE_APP) return builtinAgentViews().some((v) => v.id === id);
    return Boolean(agentOf(registry.get(app)?.manifest, name));
  };
  // Delegation (docs/orders.md#delegation): any agent's turn hands work to a team member or another agent through the
  // same chat route. One on another machine runs through the peer client, in process (docs/orders.md#on-another-machine).
  const delegateMachines = peerMachines(peers, () => connectionPeers.status());
  const delegationStore = new DelegationStore(store.db);
  const delegations = new DelegationService({
    store: delegationStore,
    team,
    runs: agentRuns,
    chat: heldChat(chatRoute),
    permissions: { resolve: (at) => permissions.resolve(at), askPerson: (run, ask) => agentRuns.askPerson(run, ask) },
    machines: delegateMachines,
    agentExists,
    agentTitle: (id) => {
      const { app, name } = agentParts(id);
      if (app === SPACE_APP) return builtinAgentViews().find((v) => v.id === id)?.title;
      const m = registry.get(app)?.manifest;
      const own = m?.agents.find((a) => a.name === name)?.title;
      // An app's assistant without a name of its own goes by the app's.
      return own && own !== name ? own : (m?.title ?? undefined);
    },
    // A Developer turn needs the Develop session its conversation belongs to.
    turnBody: (agent, session) => {
      const id = agent === DEVELOPER_AGENT ? developStore.sessionOfRun("", session)?.id : undefined;
      return id === undefined ? {} : { develop: id };
    },
    orders: {
      of: (session) => {
        const topic = ordersStore.topicOfSession(session);
        return { topicId: topic?.id ?? null, orderId: topic ? (ordersStore.ofTopic(topic.id).pop()?.id ?? null) : null, plan: topic?.mode === "plan" };
      },
      image: async (orderId, session) => {
        const o = ordersStore.get(orderId);
        const topic = o?.topicId != null ? ordersStore.topic(o.topicId) : undefined;
        if (!o?.imagePath || !o.imageMime || topic?.sessionId !== session) return undefined;
        const bytes = await Bun.file(o.imagePath).arrayBuffer().catch(() => null);
        return bytes ? { name: `order-${o.id}.${o.imageMime.split("/")[1]}`, mediaType: o.imageMime, data: Buffer.from(bytes).toString("base64") } : undefined;
      },
    },
    publish: publishSpace,
  });
  /** The worktree routes' caller from a bearer token: a running turn with its topic and delegation, if any; `stale`, or none. */
  const worktreeCaller = (token: string) => {
    const run = runTokens.callerOf(token);
    return run === undefined || run === "stale" ? run : delegations.bindingOf(run);
  };
  // What a conversation may run on, by name: the configured runtimes and the two of the gateway's own models, which no list names.
  const chatRuntimes = () => [...runtimes.list(), ...Object.values(GATEWAY_RUNTIMES).map((n) => runtimes.get(n)).filter((r) => r !== undefined)];
  // The models a team member, and an order topic, may take: this Space's chat runtimes and tiers.
  const chatModelOptions = () => runtimes.tierOptions().filter((o) => o.capabilities.chat).map(({ value, runtime, tier, model, unavailable }) => ({ value, runtime, tier, model, ...(unavailable ? { unavailable } : {}) }));
  const gatewayPicks = () => {
    const g = runtimes.gatewayChoices();
    return Object.entries(GATEWAY_RUNTIMES).filter(([kind]) => kind !== g?.missing).flatMap(([kind, runtime]) => (g?.models ?? []).filter((m) => !m.only || m.only === kind).map(({ model }) => ({ value: gatewayPick(model, runtime), runtime })));
  };
  const orders = new OrdersService({
    delegations,
    // A topic's own pick may be a model of the gateway too.
    modelOptions: () => [...chatModelOptions(), ...gatewayPicks()],
    // A topic's conversation keeps its runtime: the chat route refuses another one on a session.
    sessionRuntime: (sid, agent) => sessions.get(agent, sid)?.runtime ?? undefined,
    // A topic led by a member (docs/orders.md#the-command-desk-as-built): its agent must be here; the runtime its
    // new conversation starts on is what the agent list says, and each runtime's chat features grey plan and effort.
    agentExists,
    agentRuntime: (agent) => agents.runtimeOf(agent),
    chatFeatures: (runtime) => {
      const r = runtimes.get(runtime);
      return r ? chatFeatures(r) : undefined;
    },
    propose: async (prompt, system, signal) => answerText(await spaceCall(model, { prompt, system, model: appModels.resolve(SPACE_APP, ORDERS_SCHEDULE_TAG).model, mode: "slim", tag: ORDERS_SCHEDULE_TAG, tools: [], timeoutMs: PROPOSE_TIMEOUT_MS, maxTokens: 400, thinking: 0 }, { signal })),
    store: ordersStore,
    team,
    runs: agentRuns,
    chat: heldChat(chatRoute),
    decide: async (prompt, system, signal) => answerText(await spaceCall(model, { prompt, system, model: appModels.resolve(SPACE_APP, ORDERS_TOPIC_TAG).model, mode: "slim", tag: ORDERS_TOPIC_TAG, tools: [], timeoutMs: SORT_TIMEOUT_MS, maxTokens: 300, thinking: 0 }, { signal })),
    // A topic's goal check (docs/orders.md#goals): not the person's own call but a loop's, so the Space's daily budget may refuse it.
    evaluateGoal: (prompt, system, signal) => spaceCall(model, { prompt, system, model: appModels.resolve(SPACE_APP, ORDERS_GOAL_TAG).model, mode: "slim", tag: ORDERS_GOAL_TAG, tools: [], timeoutMs: GOAL_TIMEOUT_MS, maxTokens: 300, thinking: 0 }, { signal, budget: true }),
    messages: async (sid, agent) => {
      const { app, name } = agentParts(agent);
      return (await agents.sessionMessages(app, name, sid)) ?? [];
    },
    publish: publishSpace,
    // The topic is the reply target: a reply in the inbox becomes an order in it (docs/notify.md#replying-from-the-inbox).
    settled: (key) => notify.settleSpace(key),
    notify: async (n) => {
      await notify.sendSpace({ level: n.level ?? "warn", title: n.title, text: n.text, plain: n.plain, url: n.url, key: n.key, ...(n.channel ? { channels: [n.channel] } : {}), ...(n.topic ? { reply: { kind: "topic", topic: n.topic } } : {}) });
    },
    panelBase,
    channels: () => notify.channelViews().map((c) => c.name),
    onWaits: (topic) => conversations?.topicWaits(topic),
  });
  // Groups in Orders (docs/orders.md#groups): the person and several team members in one chat, turns through the same chat route.
  const orderGroups = new GroupService({
    store: ordersStore,
    team,
    runs: agentRuns,
    chat: heldChat(chatRoute),
    agentExists,
    publish: publishSpace,
    settled: (key) => notify.settleSpace(key),
    notify: async (n) => {
      await notify.sendSpace({ level: "warn", title: n.title, text: n.text, plain: n.plain, url: n.url, key: n.key, ...(n.channel ? { channels: [n.channel] } : {}) });
    },
    panelBase,
  });
  // Orders from GitHub issues (docs/orders.md#issues): one issue by hand, and a watcher of the repositories the person adds (off until one is).
  const orderIssues = new IssueService({ db: store.db, orders, store: ordersStore });
  // Worktrees (docs/worktrees.md): the platform makes and records the git worktree of a piece of work.
  const worktrees: WorktreeService = new WorktreeService({
    store: new WorktreeStore(store.db),
    home: ws.home,
    topicArchived: (id) => ordersStore.topic(id)?.archived,
    // The conversation it was made in (a delegate's, also when continued as a later delegation; a topic lead's), or a Develop session in its directory.
    worker: (w, by) => {
      const running = (runId: string | null | undefined) => !!runId && agentRuns.get(runId)?.status === "running";
      const made = w.delegationId === null ? undefined : delegationStore.get(w.delegationId);
      const d = made?.toSession ? (delegationStore.ofDelegate(made.toAgent, made.toSession) ?? made) : made;
      if (d && d.id !== by?.delegationId && (d.state === "running" || d.state === "waiting")) return `delegation #${d.id} (${d.toAgent})`;
      const topic = w.delegationId === null && w.agent !== null && w.topicId !== null ? ordersStore.topic(w.topicId) : undefined;
      if (topic && !(by?.topicId === topic.id && by.delegationId === null) && running(topic.runId)) return `the agent of topic #${topic.id}`;
      const s = developStore.sessions().find((x) => (x.cwd === w.path || x.cwd.startsWith(w.path + sep)) && (running(x.runId) || developCli.isOpen(x.id)));
      return s && `Develop session #${s.id}`;
    },
    publish: publishSpace,
    pr: (id) => worktreePrs.view(id),
  });
  // Usage and status of the Develop page (docs/develop.md#usage-and-status): a ledger row per Developer turn, the
  // Space's budget before one starts, the limit windows, notifications with the session as reply target, a model title.
  const developStore = new DevelopStore(store.db);
  // Each Developer turn's run and figures, for the transcript's past turns (docs/develop.md#transcript).
  const developTurnLog = new TurnLog(store.db);
  const developStatus = new DevelopStatus({
    store: developStore,
    status: new DevelopStatusStore(store.db),
    runs: agentRuns,
    ledger: (row) => void modelStore.add(row),
    budget: () => {
      const refused = model.overBudget(SPACE_APP);
      return refused ? { message: refused.message, resetsAt: refused.budget.resetsAt } : undefined;
    },
    price: (runtime, name) => {
      if (isGatewayRuntime(runtime)) return modelGateway.priceOf(name) ?? undefined;
      const vendor = kindTraits(runtimes.get(runtime)?.kind)?.priceVendor;
      return vendor ? activePrices().forVendor(vendor, name)?.price : undefined;
    },
    rest: (runtime) => runtimeHealth.resting("", runtime),
    settled: (key) => notify.settleSpace(key),
    notify: async (n) => {
      await notify.sendSpace({ level: n.level, title: n.title, text: n.text, plain: n.plain, url: n.url, key: n.key, reply: { kind: "develop", session: n.session } });
    },
    // A basic-tier call, slim: the Space's budget refuses it like any call of the Space's that runs on its own.
    title: async (message) => {
      const system = "You name a coding session from its first message. Answer with the title only: at most 8 words, in the message's language, no quotes, no period.";
      return answerText(await spaceCall(model, { prompt: message.slice(0, 4000), system, model: spaceModel(DEVELOP_TITLE_TAG), mode: "slim", tag: DEVELOP_TITLE_TAG, tools: [], timeoutMs: 20_000, maxTokens: 60, thinking: 0 }, { budget: true }));
    },
    shown: (session) => conversations !== undefined && openConversations.has(conversations.ofSession(session)),
    onLeave: (fn) => openConversations.onLeave(fn),
    panelBase,
    turns: developTurnLog,
  });
  // A session made on a new worktree works in the worktree's copy of the project's directory (a project may be a sub-directory of its repository).
  // Panels: changes, files and the pull request of a Develop session, and the snapshot before each turn (docs/develop.md#panels).
  const developRewinds = new RewindStore(store.db);
  const developPanels = new PanelService({ db: store.db, missed: (id, m) => developRewinds.addMissed(id, m), session: (id) => develop!.session(id), worktree: (id) => worktrees.get(id), prs: { view: (id) => worktreePrs.view(id), refresh: (id) => worktreePrs.refresh(id), /* the checks by name */ refreshChecks: (id) => worktreePrs.refreshChecks(id) } });
  // Preview (docs/develop.md#preview): what the Preview tab shows; it carries no page's traffic.
  const developPreview = new PreviewService({
    db: store.db,
    session: (id) => develop!.session(id),
    home: ws.home,
    apps: (local) => registry.list().map((e) => { const m = manifestFor(e, local, false); return { name: m.app, title: m.title ?? m.app, url: m.url }; }),
    spacePorts: () => [config.port],
  });
  // Chat or CLI (docs/develop.md#chat-or-cli): a session opened as its runtime's own CLI in the terminal, and back.
  const developCli = new DevelopCli({
    db: store.db,
    store: developStore,
    dataDir: ws.data,
    target: (s) => chatTarget(runtimes, builtinAgentViews(runtimes, baseDefaultModel()).find((v) => v.id === DEVELOPER_AGENT)?.runtime ?? "claude", s),
    running: (s) => !!s.runId && agentRuns.get(s.runId)?.status === "running",
    chatEnv: () => ({ ...process.env }),
    terminalEnv: () => sessionEnv(env, { SPACE_HOME: ws.home }),
    terminalEnabled: () => terminal.enabled,
    terminal: { write: (id, data) => terminal.write(id, data), kill: (id, reason) => terminal.kill(id, reason) },
    systemPrompt: developerSystemPrompt,
    snapshot: { before: (s) => developPanels.beforeTurn(s), started: (id, runId) => void developPanels.turnStarted(id, runId) },
    record: (sid, prev, title, runtime, model, cwd) => sessions.record(DEVELOPER_AGENT, sid, prev, title, runtime, model, undefined, undefined, cwd),
    index: (sid, messages) => sessionIndex.available && sessionIndex.put(DEVELOPER_AGENT, sid, messages),
    changed: (id) => {
      developStatus.cliUsed(id);
      developStatus.changed(id, {});
    },
  });
  // Rewind: going back to before a turn, in the files and the conversation, and its undo (docs/develop.md#checkpoints-and-rewind).
  const developRewind = new RewindService({ store: developStore, rewinds: developRewinds, runs: agentRuns, runtimeKind: (name) => runtimes.get(name)?.kind, turns: developTurnLog });
  // Commit, push and create a pull request, each on the person's own request (docs/develop.md#hand-in-commit-push-pull-request).
  const developHandIn = new HandInService({
    target: (id) => developPanels.target(id),
    pr: { known: (id, branch) => developPanels.lastPr(id, branch), refresh: (id) => developPanels.refreshPr(id) },
    busy: (cwd) => developRewind.busy({ cwd }),
    ask: (prompt, system) => spaceCall(model, { prompt, system, model: spaceModel(DEVELOP_COMMIT_TAG), mode: "slim", tag: DEVELOP_COMMIT_TAG, tools: [], timeoutMs: 45_000, maxTokens: 500, thinking: 0 }, { budget: true }),
  });
  develop = new DevelopService({
    store: developStore,
    hooks: developStatus,
    cli: developCli,
    runs: agentRuns,
    turns: { before: (s) => developPanels.beforeTurn(s), started: (id, runId) => void developPanels.turnStarted(id, runId) },
    rewind: developRewind,
    worktrees: {
      add: async (repo, name, base) => {
        const main = await worktrees.mainCheckout(repo);
        const { worktree } = await worktrees.add({ repo, ...(name ? { name } : {}), ...(base ? { base } : {}) }, { topicId: null, delegationId: null, agent: null });
        return { id: worktree.id, path: join(worktree.path, relative(main, repo)), branch: worktree.branch };
      },
      prBase: (repo, n) => pullRequestBase(runGh, repo, n),
      branches: (repo) => recentBranches(repo),
      get: (id) => worktrees.get(id),
      restore: (id) => worktrees.restore(id),
    },
  });
  // Their pull requests (docs/worktrees.md#pull-requests): gh on a timer; failing checks and review comments sent to the topic on request.
  const worktreePrs: WorktreePrs = new WorktreePrs({
    db: store.db,
    worktree: (id) => worktrees.get(id),
    publish: publishSpace,
    // The topic is the reply target, as for an order's needs-you (docs/notify.md#replying-from-the-inbox).
    notify: async (n) => {
      await notify.sendSpace({ level: n.level, title: n.title, text: n.text, url: n.url, key: n.key, ...(n.topic ? { reply: { kind: "topic", topic: n.topic } } : {}) });
    },
    send: async (topicId, text) => (await orders.submit({ text, topicId, via: "pr" })).order.id,
  });
  // Comments on a worktree's diff, sent to its topic as one order (docs/worktrees.md#changes).
  const worktreeComments = new CommentService(new CommentStore(store.db), {
    order: async (topicId, text) => ({ order: (await orders.submit({ text, topicId, via: "review" })).order.id }),
    topicState: (id) => ordersStore.topic(id)?.state,
    runningDelegation: (id) => {
      const d = delegations.view(id);
      return d && (d.state === "running" || d.state === "waiting") ? { label: d.label, agent: d.to.agent } : undefined;
    },
  });
  // Races (docs/orders.md#race): one brief on two or three models, each racer in its own worktree, the results delivered once.
  const races = new RaceService({
    store: new RaceStore(store.db),
    delegations,
    delegationStore,
    modelOptions: chatModelOptions,
    topicOf: (session) => ordersStore.topicOfSession(session)?.id ?? null,
    // A racer's worktrees, oldest first, each with its diff counted.
    worktrees: (delegationId) => raceWorktrees(worktrees.list({ delegationId, removed: true }).reverse()),
    // The person named the winner on the panel: the topic's lead hears it as an order, to continue the winner.
    personPicked: async (race, message) => {
      if (race.topicId !== null) await orders.submit({ text: message, topicId: race.topicId, via: "race" });
    },
  });
  // ai-space's own entry in the bus (docs/events.md#events-of-ai-space-itself): its events and the order target.
  bus.syncBuiltin(SPACE_APP, SPACE_BUS_SPEC, { order: captureHandler(orders) });
  // Claude Code sessions started outside ai-space, told of by the plugin's hooks (docs/work.md#work-started-outside-ai-space).
  const outside = new OutsideSessions();
  const outsideToken = await hookToken(ws.home);
  const asks = new Asks({ runs: agentRuns, orders: () => orders, outside });
  conversations = new ConversationService({
    store: conversationStore,
    open: openConversations,
    origins: () => talkStore.origins(),
    runs: agentRuns,
    sessions,
    orders: ordersStore,
    patchTopic: (t, patch) => (t.kind === "group" ? orderGroups.patch(t.id, patch) : orders.renameTopic(t.id, patch)),
    develop: developStore,
    developService: develop,
    peers: conversationPeers,
    spaceId: packageStore.spaceId,
    delegateWaits: (session) => delegations.activity(session).waiting,
    outside,
    askOf: (c) => asks.line(c),
    planOf: (run) => runPlans.of(run),
    // Like a Develop session's title: a basic-tier call the Space's budget can refuse.
    askTitle: async (prompt) => answerText(await spaceCall(model, { prompt, system: TITLE_SYSTEM, model: spaceModel(TITLE_TAG), mode: "slim", tag: TITLE_TAG, tools: [], timeoutMs: 20_000, maxTokens: 60, thinking: 0 }, { budget: true })),
  });
  work = new WorkService({ name: config.name, conversations, asks, peers: conversationPeers, hub: peers });
  // Other machines' conversations that wait or ended (docs/work.md#being-told), once the person turned it on.
  workNotices = new WorkNotices({ db: store.db, conversations, peers: conversationPeers, open: openConversations, setting: () => developStatus.notifySetting(), notify: (n) => notify.sendSpace(n), settled: (key) => notify.settleSpace(key), panelBase });
  conversationPeers.start();
  // Where a talk's address leads: the panel, or this Server on its own machine when no host names one.
  const talkBase = panelBase || `http://localhost:${config.port}`;
  talks = new TalkService({
    store: talkStore, runs: agentRuns, conversations, develop, projects: developStore, permissions, chat: chatRoute, agentCallers: config.agentCallers, base: talkBase,
    app: (name) => {
      const m = registry.get(name)?.manifest;
      if (!m) return undefined;
      return { title: m.title ?? m.app, ...(m.i18n?.zh?.title ? { zh: m.i18n.zh.title } : {}), agents: (m.agents.length ? m.agents.map((a) => a.name) : [IMPLICIT_NAME]).map((a) => `${m.app}/${a}`) };
    },
    notify: async (n) => void (await notify.sendSpace(n)),
  });
  talks.resume();
  // Agents talked to from Feishu (docs/messengers.md), with whom delegations may start too.
  const messengerAgents = () => [
    ...builtinAgentViews().map((v) => ({ id: v.id, title: v.title })),
    ...registry.list().filter(({ manifest }) => manifest.status !== "archived").flatMap(({ manifest }) => manifest.agents.map((a) => ({ id: `${manifest.app}/${a.name}`, title: a.title ?? a.name }))),
  ].filter((a) => !notStarted(a.id));
  const feishu: MessengerService = new MessengerService({ platform: "feishu", title: "Feishu", store: new MessengerStore(store.db, "feishu"), runs: agentRuns, conversations, permissions, chat: chatRoute, agents: messengerAgents, secrets: () => feishuSettings.secrets() });
  const feishuSettings: FeishuSettings = new FeishuSettings({ service: feishu, env, envFile: ws.envFile });
  // A conversation that waits for the person, or ended (docs/notify.md#conversations), by the Develop page's setting.
  new ConversationNotices({
    runs: agentRuns,
    conversations,
    open: openConversations,
    delegationOf: (run) => delegationStore.ofRun(run),
    onDelegation: (fn) => delegations.onChange(fn),
    onHeld: (fn) => delegations.onHeld(fn),
    isTalk: (id) => talkStore.origins().has(id),
    setting: () => developStatus.notifySetting(),
    notify: async (n) => void (await notify.sendSpace(n)),
    settled: (key) => notify.settleSpace(key),
    panelBase,
  });
  // Once the start is over: a call for each, one after the other.
  setTimeout(() => conversations?.nameOlder(), 20_000).unref();
  orders.start();
  // Fix requests queued before a restart start now that their orders have somewhere to go.
  fixDesk = fixOrders(orders, ordersStore, team);
  feedback.resume();
  worktreePrs.start();
  orderGroups.start();
  orderIssues.start();
  delegations.start();
  races.start();
  pages.start();
  const feedbackScript = buildFeedbackScript({ dev });
  const uiKit = loadUiKit({ dev });
  packageGateway.uiKit = (req) => uiKitResponse(req, uiKit);
  const barScript = buildBarScript({ dev });
  packageGateway.barScript = (req, embedder) => barResponse(req, barScript, embedder);
  const feedbackLists = {
    service: feedback,
    apps: () =>
      registry
        .list()
        .map((e) => e.manifest)
        .filter((m) => m.url && m.status !== "archived")
        .map((m) => ({ app: m.app, title: m.title ?? m.app, ...(m.i18n?.zh?.title ? { zh: m.i18n.zh.title } : {}), status: m.status }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    machines: () => [{ value: "", label: config.name }, ...peers.names().map((n) => ({ value: n, label: n }))],
    models: localFixerModels,
  };
  // Apps on a peer ask that peer whether to show the button: the switches set here are sent there.
  const feedbackPeers = new PeerFeedbackSync({
    hubName: config.name,
    peers: () => peers.names().flatMap((name) => {
      const c = peers.get(name);
      return c ? [{ name, request: (path: string, init?: RequestInit & { headers?: Record<string, string> }) => c.request(path, init) }] : [];
    }),
    log: (line) => console.error(line),
  });
  const feedbackRoutes = createFeedbackRoutes({ ...feedbackLists, script: feedbackScript, peers: feedbackPeers, routerKey });
  packageGateway.feedback = (app, req) => {
    const path = new URL(req.url).pathname;
    const route = feedbackRoutes[path]?.[req.method as "GET" | "POST"];
    if (!route) return new Response("Not found", { status: 404 });
    const headers = new Headers(req.headers);
    headers.set(APP_HEADER, app);
    headers.set(ROUTER_KEY_HEADER, routerKey);
    return route(new Request(req, { headers }));
  };
  // The hub's forwarding to its peers' agents and apps (docs/peers.md), here because the assistant reaches its agent on a peer through it.
  const peerRoutes = createPeerRoutes({ hub: peers, layout, registry, sent: sentMessages, callerApp, agentCallers: config.agentCallers, connections: { find: (peer, app) => packageCatalogue.find(peer, app), request: (id, meta, body, signal) => packageLinks.request(id, meta, body, signal) }, rename: (from, to) => renamePeer({ hub: peers, db: store.db, envFile: ws.envFile, env, taken: (name) => Boolean(registry.get(name)), publish: (data) => publishSpace("peer.renamed", data) }, from, to) });
  // The assistant on every app's own origin (docs/assistant.md#routes): bound to the manifest's agent and permission, through the router or the package gateway.
  const assistantChoiceSources = { choices: new AssistantChoices(store.db), name: config.name, local: (app: string, agent: string) => agents.localChoices(app, agent), peers };
  // A direct site (no access layer) runs the assistant only where loopback without a credential is the operator already.
  const assistantTrust = { ...(config.router.direct ? { directDomain: config.router.direct.domain } : {}), directTrusted: config.auth === "external" && !config.apiToken };
  const assistantApp = createAssistantAppRoutes({
    routerKey,
    manifest: (app) => registry.get(app)?.manifest,
    choices: assistantChoiceSources,
    agents: agentRoutes,
    peerAgents: peerRoutes,
    panel: panelRoutes,
    cardApp: (token) => agents.cardTokenApp(token),
    clipMode: (agent, mode) => permissions.clip(agent, mode),
    speech: { service: speech, token: config.apiToken, appForToken: (t) => storage.appForToken(t), dictationSeconds: () => dictationLength.seconds, corrections: () => spokenCorrections.on },
    script: buildAssistantScript({ dev }),
    trust: assistantTrust,
    isTalk: (agent, at) => talks?.holds(agent, at) ?? false,
    sessions: assistantSessions,
  });
  // The page side of the conversations apps start: the same gates.
  const talkPages = createTalkPageRoutes({ service: talks, script: buildTalkScript({ dev }), base: talkBase, routerKey, trust: assistantTrust, sessions: assistantSessions });
  packageGateway.talks = talkPages.gateway;
  packageGateway.assistant = (app, req, server) => assistantApp.gateway(app, req, server as never);
  // A shell in the workspace root, opt-in; on a peer it is offered to the hub only while enabled here.
  const terminal = new TerminalService({ config: config.terminal, cwd: ws.home, store: new TerminalStore(store.db), env, extraEnv: { SPACE_HOME: ws.home } });
  if (config.terminal.enabled && !terminal.backend) console.error("[terminal] enabled, but this runtime has no Bun.Terminal and no python3 on PATH; sessions cannot open");
  // A shell kept for a hub to come back to ends with the grant it was opened under (docs/terminal.md#peers), as its open sockets do.
  packageConnections.onChange((id, change) => { if (change.kind === "reset" || (change.kind === "grants" && change.revokedScopes.includes("terminal"))) terminal.endOf(connectionCaller(id)); });
  // A Develop session's terminal starts in the session's directory, resolved here from its id (docs/terminal.md#working-directory).
  const terminalRoutes = createTerminalRoutes({ service: terminal, name: config.name, hub: peers, developCwd: async (id) => { try { const s = develop!.session(id); return (await develop!.view(s)).missing ? null : s.cwd; } catch { return null; } },
    // Chat or CLI: the session's runtime CLI instead of a shell, made ready by the Develop side
    developCli: async (id) => { try { const s = develop!.session(id); return (await develop!.view(s)).missing ? { ok: false, status: 404, error: `no Develop session #${id} with a directory on this machine` } : await developCli.start(s); } catch (e) { return { ok: false, status: (e as { status?: number }).status ?? 404, error: (e as Error).message }; } } });
  // This machine's screen, opt-in like the terminal (docs/desktop.md); offered to a hub while enabled here.
  const desktop = new DesktopService({ config: config.desktop, dataDir: ws.data, store: new DesktopStore(store.db), env });
  // A peer's link (mesh direct or relayed, or through the hub) from the mesh status as last read; reading it here
  // also starts a fresh read (at most one per ten seconds) for the next listing.
  const peerLink = createLinkOf({
    peer: (name) => peers.get(name)?.config,
    connection: (id) => packageConnections.get(id),
    mesh: () => { void mesh.status(); return mesh.cached(); },
    via: (id) => packageLinks.viaOf(id),
  });
  // A panel on this very machine views its own screen (`here`): the local-open rule's test of the request, whether or not
  // SPACE_LOCAL_OPEN hands out loopback addresses.
  const desktopRoutes = createDesktopRoutes({ service: desktop, name: config.name, hub: peers, link: peerLink, localViewer: (req, server) => localViewer(req, server, { client: (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }) }) });
  // Agents' browser, opt-in (docs/browser.md); only a person's client opens the view a page is taken over in.
  const browser = new BrowserService({
    env,
    notify: async (t) => {
      publishSpace("browser.asked", { id: t.id, name: t.name });
      await notify.sendSpace({ level: "warn", title: t.name, text: t.reason, url: browserPage(t.id), key: `browser:${t.id}` });
    },
  });
  const browserRoutes = createBrowserRoutes({ service: browser, hub: peers, person: (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }) });
  // Live Desk (docs/livedesk.md): a realtime model that hears, sees and acts on this machine's screen; off by default,
  // its socket only for a person's client or panel on this machine (the desktop's `here` test).
  const livedesk = createLivedesk({ env, dataDir: ws.data, gateway: modelGateway, model, speech, delegateModel: () => appModels.resolve(SPACE_APP, LIVEDESK_DELEGATE_TAG).model, localViewer: (req, server) => localViewer(req, server, { client: (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }) }) });

  const developRoutes = createDevelopRoutes({ service: develop, sent: sentMessages, callerApp, runtimes: () => Object.fromEntries(chatRuntimes().map((r) => [r.name, { kind: r.kind, ...chatFeatures(r) }])), status: developStatus,
    // Search in the Developer's sessions only (docs/sessions.md#search), through the agents' route in process.
    search: async (q, limit) => (sessionIndex.available ? sessionIndex.search(q, { agent: DEVELOPER_AGENT, limit }) : []), rewind: developRewind });

  // The watch over this Space (docs/ops.md): what fails, on this machine and its peers, found and said once.
  const hostReader = new HostReader(ws.data);
  const ops = new OpsWatch(new OpsStore(store.db), {
    services: () => Promise.all(registry.list().flatMap(({ manifest: m }) => (m.service?.health ? [{ app: m.app, title: m.title ?? m.app, status: m.status, port: m.service.port, path: m.service.health }] : [])).map(async ({ port, path, ...s }) => ({ ...s, health: s.status !== "active" ? "unknown" : await health.check(port, path) }))),
    tasks: () => store.listTasks(),
    runs: (id) => store.listRuns(id),
    host: (now) => hostReader.read(now),
    peers: () => peers.status().map((p) => {
      const seen = peers.get(p.name)?.snapshot?.ops;
      return { name: p.name, health: p.health === "ok" ? "ok" : "down", via: p.via, ...(p.asOf ? { asOf: p.asOf } : {}), ...(p.error ? { error: p.error } : {}), ...(seen ? { ops: seen } : {}) };
    }),
    // A package's check is read through its gateway (`readCheck`), so it needs no address here.
    checks: () => registry.list().flatMap((entry) => checkViews(entry, () => "")),
    readCheck: async (c) => {
      const init = { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) };
      const r = isPackage(c.app) ? await packageGateway.request(c.app, c.path, init) : await fetch(c.url, init);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    get backups() { return Boolean(backupUrl); },
    outbound: () => notify.channelViews().some((c) => c.name === DEFAULT_CHANNEL && c.enabled),
    reported: (t) => Boolean(config.notifyTasks) || (t.notify?.when.includes("error") ?? false),
    send: async (n) => void (await notify.sendSpace(n)),
    url: () => (panelBase ? `${panelBase}/#/settings/status` : undefined),
  });

  // This Space as a peer (docs/peers.md): the same /api/peer/* handlers behind SPACE_HUB_TOKEN over HTTPS and behind a
  // connection's scopes over its channel. Packages stay out of both: a connection shares them by its own app grant, which
  // together with its `agents` scope lets it talk with their agents.
  const talksWith = (connection: string, app: string) => packageConnections.allows(connection, app) && packageConnections.allowsScope(connection, "agents");
  /** Whose conversations a hub reads and answers: an app's that is still here, a package's where the caller may talk with it. */
  const sharesTalks = (app: string, req: Request) => Boolean(registry.get(app)) && (!isPackage(app) || talksWith(requestConnection(req) ?? "", app));
  const peerServe = { name: config.name, id: packageStore.spaceId, panel: panelRoutes, agents: agentRoutes, away: agents.awayRoutes, develop: developRoutes, allowApp: (app: string) => !isPackage(app), talksWith, hasApp: (app: string) => app === SPACE_APP || Boolean(registry.get(app)), servicePort: (app: string) => registry.get(app)?.manifest.service?.port, appModels: createPeerAppModelRoutes(appModelRouteOpts), tasks: createPeerTaskRoutes({ scheduler, store, runtimes }), conversations: createPeerConversationRoutes(conversations, sharesTalks), work: createPeerWorkRoutes(work, sharesTalks), feedback: createFeedbackPeerServeRoutes(feedbackLists), memory: createMemoryPeerRoutes({ dir: memoryDir(ws, { kind: "shared" }), machine: config.name }), inventory: () => peerRow(runtimeHealth, runtimes), readiness: { here: readiness.here, routes: createPeerReadinessRoutes(readiness) }, permissions: createPeerPermissionRoutes(permissions), ledger: createPeerUsageRoutes({ service: model, name: config.name, skipApps: () => packageStore.installed().map((o) => o.app) }), bus, events: store, pages: pages.peerRoutes, ops: () => ops.view(), ...(terminal.enabled ? { terminal: terminalRoutes } : {}), ...(desktop.configured ? { desktop: desktopRoutes } : {}), ...(browser.enabled ? { browser: createPeerBrowserRoutes(browser) } : {}), ...(config.peerModel.length ? { model: createPeerModelRoutes({ service: model, allow: config.peerModel }), modelInfo: peerModelInfo } : {}) };
  packageLinks.peer = createConnectionPeerServe({ routes: createPeerServeHandlers(peerServe), allows: (id, scope) => packageConnections.allowsScope(id, scope) });

  // Every route table with the callers it serves under SPACE_AUTH=builtin (docs/auth.md#access-policy); later tables win a shared key.
  const packageRoutes = createPackageRoutes({ installer: packageInstaller, token: config.apiToken, trustedKeys: packageTrustKeys, runtime: packageRuntime, lifecycle: packageLifecycle, activate: activatePackage });
  const studioRoutes = createStudioRoutes({ ...studioDeps, token: config.apiToken });
  const catalogRoutes = createAppCatalogRoutes(appCatalog, config.apiToken);
  // The page, packed for a slow network (docs/panel.md#compressed-answers). One that does not build is left to Bun's own import, whose page says why.
  const web = dev ? undefined : await buildPages().catch((e: unknown) => {
    console.error(`[web] the page could not be built and packed: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  });
  // Remote access (docs/remote.md): off until the person turns it on. Its entry serves the table below behind a check of its own.
  const remoteAccess = new RemoteAccess({
    home: ws.home, auth, websocket: terminalWebSocket, log: (l) => console.log(l),
    ...(config.relay ? { relay: config.relay } : {}),
    routes: () => packReads(routes) as Record<string, unknown>,
    app: (req, server) => packageGateway.remote(req, server),
    onOrigin: (origin) => packageGateway.setRemoteBase(origin),
    endApps: () => packageGateway.endRemote(),
  });
  const { routes, policies } = composeRoutes(
    [
      ["app", createRoutes({
        scheduler,
        store,
        runtimes,
        token: config.apiToken,
        health: { version, ...revision },
        resolve,
        load: loadApp,
        onManifest: provision,
        discover,
        onGone: async (app) => {
          await supervisor.remove(app).catch((e) => console.error(`[services] ${app}: unit not removed: ${(e as Error).message}`));
          registry.remove(app);
          bus.forget(app);
          forgetRights(app);
          void router.sync();
          console.log(`[space] ${app}: directory gone, deregistered`);
        },
        appForToken: (t) => storage.appForToken(t),
      })],
      ["app", createSpeechRoutes({ service: speech, token: config.apiToken, appForToken: (t) => storage.appForToken(t), dictationSeconds: () => dictationLength.seconds, corrections: () => spokenCorrections.on })],
      ["owner", createDictationLengthRoutes(dictationLength)],
      ["owner", createCorrectionsRoutes({
        corrections: spokenCorrections,
        terms: () => speech.terms,
        ask: async (prompt, system) => answerText(await spaceCall(model, { prompt, system, model: spaceModel(CORRECTIONS_TAG), mode: "slim", tag: CORRECTIONS_TAG, tools: [], timeoutMs: 12_000, maxTokens: 400, thinking: 0 }, { budget: true })) ?? "",
        addTerm: async (term) => {
          const file = Bun.file(join(ws.home, PROVIDERS_FILE));
          const next = addTermText((await file.exists()) ? await file.text() : undefined, term, env);
          await writeFileAtomic(join(ws.home, PROVIDERS_FILE), next.text, (await file.exists()) ? { mode: (await file.stat()).mode & 0o777 } : {});
          await reloadSpeech();
          return next.terms;
        },
      })],
      ["app", createBusRoutes({ bus, store: busStore, events: store, token: config.apiToken, appForToken: (t) => storage.appForToken(t), remote, consumers })],
      ["owner", createShortcutRoutes({ shortcuts })],
      ["owner", createStorageRoutes({ storage, token: config.apiToken })],
      ["owner", createBackupRoutes({
        store: backups.store,
        get target() { return backups.target; },
        get enabled() { return Boolean(backupUrl); },
        token: config.apiToken,
        maxAgeMs: config.backupMaxAgeMs,
        taskFor: (app) => {
          const t = store.findTask(app, BACKUP_TASK);
          return t ? { id: t.id, nextRunAt: t.state.nextRunAt, enabled: effectiveEnabled(t), orphaned: t.orphaned } : undefined;
        },
        runNow: (id) => scheduler.runNow(id),
        apps: () => scheduler.apps().filter((app) => store.findTask(app, BACKUP_TASK)?.orphaned === false),
      })],
      // Settings → Backups: where snapshots go, from the browser, the manager only.
      ["owner", createBackupSettingsRoutes({
        name: config.name,
        home: ws.home,
        envFile: ws.envFile,
        env,
        manager: spaceManager,
        apply: applyBackups,
        tasks: () => store.listTasks().filter((t) => t.name === BACKUP_TASK && !t.orphaned && effectiveEnabled(t)).map((t) => t.id),
        runNow: (id) => scheduler.runNow(id),
        running: () => scheduler.running(),
      })],
      ["app", createNotifyRoutes({ notify, store: notifyStore, token: config.apiToken, appForToken: (t) => storage.appForToken(t), replies: { topic: topicReplyPort(orders, ordersStore), session: sessionReplyPort({ chat: chatRoute, runs: agentRuns }), develop: developReplyPort({ chat: chatRoute, runs: agentRuns, service: develop! }) }, publish: publishSpace })],
      ["owner", createInventoryRoutes({
        health: runtimeHealth,
        runtimes,
        peers: () => peers.names().map((name) => ({ machine: name, stale: peers.get(name)?.health() !== "ok", inventory: peers.get(name)?.snapshot?.inventory })),
        probe: () => Promise.all([probeAll(), peers.refreshAll()]).then(() => undefined),
        onRuntimeAdded: async (spec) => {
          await Promise.all([probeOnce(), codexTiers([spec])]);
        },
        home: ws.home,
        manager: spaceManager,
        env,
      })],
      ["owner", createCliInstallRoutes({ installs: cliInstalls, manager: spaceManager })],
      ["owner", createCliLoginRoutes({ logins: cliLogins, manager: spaceManager })],
      ["owner", createReadinessRoutes({
        name: config.name,
        ...readiness,
        peers: () => {
          const agents = peers.agents(new Set());
          return peers.names().map((name) => {
            const p = peers.get(name);
            return { machine: name, stale: p?.health() !== "ok", readiness: p?.snapshot?.readiness, inventory: p?.snapshot?.inventory, assistant: agents.find((a) => a.peer === name && a.app === SPACE_APP && a.name === "assistant") };
          });
        },
        recheckPeer: async (machine) => {
          const p = peers.get(machine);
          if (!p) return false;
          // An older peer has no such route: its snapshot is read again all the same.
          await p.request("/api/peer/model/readiness", { method: "POST", signal: AbortSignal.timeout(30_000) }).then((r) => r.body?.cancel(), () => {});
          await p.refresh();
          return true;
        },
        manager: spaceManager,
      })],
      // Settings → Model gateway (docs/model-gateway.md#settings): the built-in model gateway from the browser, operator only.
      ["owner", createGatewaySettingsRoutes({
        gateway: modelGateway,
        speech: {
          config: () => speech.config,
          source: () => speech.status().source,
          configError: () => speech.status().configError,
          cells: () => speech.cells(),
          speak: async (provider, text) => speech.speak({ app: "settings", tag: "settings-test" }, { text, voices: [], provider }),
          transcribe: async (provider, file) => (await speech.transcribe({ app: "settings", tag: "settings-test" }, { file, filename: "test.wav", language: "", context: "", provider })).result,
        },
        reloadSpeech,
        runtimes,
        home: ws.home,
        envFile: ws.envFile,
        env,
        manager: spaceManager,
        claude: foundClaude,
        ...("reason" in gatewayBase(config.host, config.port) ? { unavailable: (gatewayBase(config.host, config.port) as { reason: string }).reason } : {}),
        onRuntimeAdded: () => probeRuntimes(),
      })],
      ["owner", createModelPreferenceRoutes(modelPreferences, plainDefaults)],
      // The peers' ledgers whatever `peers` holds now: a connection peer joins it once its catalogue is read, after boot.
      ["app", createModelRoutes({ service: model, token: config.apiToken, appForToken: (t) => storage.appForToken(t), resolveModel: (app, tag) => appModels.resolve(app, tag), machines: machineCells, servesPeers: config.peerModel, space: config.name, peerLedgers: new PeerLedgers(peers, config.name) })],
      ["owner", createAppModelRoutes(appModelRouteOpts)],
      // Apps may read the budgets (the room left today); setting one is the owner's (the route refuses an app's token).
      ["app-read", createBudgetRoutes({ budgets: modelBudgets, knownApp: (app) => Boolean(registry.get(app)), callerApp })],
      ["app", createChatRoutes({ service: chat, token: config.apiToken, appForToken: (t) => storage.appForToken(t), widget })],
      ["owner", createKeptChatRoutes({ store: chat.store, callerApp })],
      // The pick of machine and model per app agent, for the panel's agent chat and the assistant widget (docs/assistant.md); the routes check the caller.
      ["app", createAssistantRoutes({ ...assistantChoiceSources, callerApp })],
      ["public", createIdentityRoutes({ version, id: packageStore.spaceId, name: config.name, token: config.apiToken, uptime: () => uptime.summary() })],
      ["owner", createUptimeRoutes({ uptime, token: config.apiToken, appForToken: (t) => storage.appForToken(t) })],
      ["owner", createOpsRoutes({ watch: ops, name: config.name, token: config.apiToken, appForToken: (t) => storage.appForToken(t) })],
      ["owner", panelRoutes],
      // Which Spaces dial this one from the browser's network, for the panel's direct probe (docs/router.md#the-near-hint).
      ["owner", createNearRoutes({ on: config.directAuto, client: (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }), spaces: (address) => packageLinks.near(address) })],
      ["owner", packageRoutes],
      ["owner", createActivityRoutes({ token: config.apiToken, tasks: () => scheduler.running(), modelCalls: () => model.inFlight(), agentTurns: () => agentRuns.running().filter((r) => r.runtime !== NO_RUNTIME), terminals: () => terminal.status().active, packageChanges: () => packageInstaller.busy + packageLifecycle.busy })],
      ["owner", studioRoutes],
      ["owner", catalogRoutes],
      // Of those, making and changing apps is open to a turn too, under the switch `apps`; the wrapper checks for the owner itself (docs/permissions.md#switches).
      ["self", openToRuns({ ...packageRoutes, ...studioRoutes, ...catalogRoutes, ...elsewhereRoutes }, appRules({ ws, store: packageStore, titleOf: (app, lang) => { const m = registry.get(app)?.manifest; return (lang === "zh" ? m?.i18n?.zh?.title : undefined) ?? m?.title; }, trustedKeys: packageTrustKeys }), {
        tokens: runTokens,
        allow: (run, name, ask, gone) => permissions.allow(run, name, ask, gone),
        projectOf: (runId) => developStore.sessionOfRun(runId, null)?.projectId,
        owner: selfOwner("apps are made and installed by the owner, or by a turn with its run token"),
      })],
      ["owner", createPackagePanelRoutes({ installer: packageInstaller, token: config.apiToken, trustedKeys: packageTrustKeys, runtime: packageRuntime, lifecycle: packageLifecycle, activate: activatePackage, gateway: packageGateway, links: packageLinks, localViewer: isLocalViewer })],
      ["owner", createConnectionRoutes({ links: packageLinks, token: config.apiToken })],
      // Counterparts and service tokens for apps (docs/cross-machine.md#service-tokens); a request under a token checks the token itself.
      ["app", createCounterpartRoutes({ client: serviceClient, callerApp })],
      ["self", createServiceForwardRoutes(serviceClient)],
      // The private network as the local client sees it, for Settings › Status and `space mesh status` (docs/mesh.md).
      ["owner", createMeshRoutes({ mesh, connections: () => packageConnections.list(), token: config.apiToken })],
      ["owner", createPackageOpenRoutes(packageGateway, config.apiToken, isLocalViewer)],
      ["owner", createRouterRoutes({ router })],
      ["owner", createUsageRoutes({ service: usage, knownApp: (app) => Boolean(registry.get(app)), routerKey })],
      // The direct and mesh origins' probes (docs/router.md#the-direct-origin, #the-mesh-origin): through the router only, CORS for the panels allowed to ask.
      ["public", createDirectProbeRoutes({ spaceId: packageStore.spaceId, routerKey, allowed: directOriginRule({ connections: () => packageConnections.list(), panelHost: config.router.panelHost, extra: config.router.direct?.origins }) })],
      ["owner", feedbackRoutes],
      // The assistant on app pages: each route checks the router's word, the page's origin and the access layer's login itself (docs/assistant.md#trust).
      ["self", assistantApp.routes],
      ["owner", pages.routes],
      ["owner", createOrdersRoutes({ service: orders, store: ordersStore, team, callerApp, channels: () => notify.channelViews().map((c) => c.name), delegations: (sid) => delegations.ofTree(sid), imports: { dataDir: ws.data, spaceName: config.name }, directorRuntime: () => builtinAgentViews(runtimes, baseDefaultModel()).find((v) => v.id === DIRECTOR_AGENT)?.runtime ?? "", capabilities: () => Object.fromEntries(chatRuntimes().map((r) => [r.name, chatFeatures(r)])), groups: orderGroups })],
      ["owner", createIssueRoutes({ issues: orderIssues, orders, store: ordersStore, callerApp })],
      ["owner", createPermissionRoutes({ service: permissions, callerApp })],
      ["owner", createMicrophoneRoutes({ store: microphones, callerApp })],
      ["owner", createTalkGrantRoutes({ service: talks, callerApp })],
      ["app", createTalkRoutes({ service: talks, callerApp })],
      ["self", talkPages.routes],
      ["owner", createTeamRoutes({
        team,
        callerApp,
        modelOptions: chatModelOptions,
        // The agents a member may be: this Space's own and its apps', and its peers' with whether this Space may run them there.
        agents: () => [
          ...builtinAgentViews().map((v) => ({ id: v.id, title: v.title, description: v.description ?? "", builtin: true })),
          ...registry.list().filter(({ manifest }) => manifest.status !== "archived").flatMap(({ manifest }) => manifest.agents.map((a) => ({ id: `${manifest.app}/${a.name}`, title: a.title ?? a.name, description: a.description ?? "" }))),
          ...peers.agents(new Set()).map((a) => {
            const peer = a.peer ?? "";
            const access = delegateMachines.access(peer);
            return { id: a.id, title: a.title, description: a.description ?? "", peer, ...(a.stale ? { offline: true } : {}), ...(!access.ok && access.reason !== "offline" ? { unavailable: access.error } : {}), models: a.modelOptions ?? [] };
          }),
        ],
      })],
      // Delegation routes check their own callers: a turn's run token, or the owner (docs/orders.md#who-may-call).
      ["self", createDelegationRoutes({
        service: delegations,
        races,
        tokens: runTokens,
        owner: selfOwner("delegations are read by the owner or the delegating turn"),
      })],
      // One command of an app on another machine, for its agent running here: that turn's run token alone (docs/model-machines.md#the-app-there-the-conversation-here).
      ["self", createAwayRoutes({ tokens: runTokens, peers })],
      // Worktree routes, the same way: a turn's run token bound to its topic and delegation, or the owner (docs/worktrees.md#who-may-call).
      ["self", createWorktreeRoutes({
        service: worktrees,
        runCaller: worktreeCaller,
        owner: selfOwner("worktrees are the owner's or the turn's that works in them"),
      })],
      // Dashboards and components: the owner, or an agent's turn with its run token (docs/dashboards.md#who-may-call).
      ["self", createDashboardRoutes({ service: dashboards, runCaller: (t) => runTokens.callerOf(t), owner: selfOwner("dashboards are the owner's or a turn's") })],
      ["self", createComponentRoutes({ service: components, runCaller: (t) => runTokens.callerOf(t), owner: selfOwner("components are the owner's or a turn's") })],
      ["self", createMadeWidgetRoutes({ service: madeWidgets, runCaller: (t) => runTokens.callerOf(t), owner: widgetOwner })],
      ["self", createInterfaceRoutes({ service: shellInterface, runCaller: (t) => runTokens.callerOf(t), owner: selfOwner("the interface is the owner's or a turn's") })],
      ["self", createWorktreePrRoutes({
        prs: worktreePrs,
        worktree: (id) => worktrees.get(id),
        runCaller: worktreeCaller,
        owner: selfOwner("a worktree's pull request is the owner's or the turn's that works in it"),
      })],
      // A worktree's diff and the person's comments on it (docs/worktrees.md#changes), the same callers.
      ["self", createChangesRoutes({
        service: worktrees,
        comments: worktreeComments,
        runCaller: worktreeCaller,
        owner: selfOwner("a worktree's changes are the owner's or the turn's that works in them"),
      })],
      ["owner", createLogsRoutes({ template: config.serviceLogs, token: config.apiToken, knownApp: (app) => Boolean(registry.get(app)), ...(logsToFile() && !env.SPACE_SERVICE_LOGS?.trim() ? { spaceTemplate: ownLogTemplate(join(ws.logs, "space.log")) } : {}), ...(supervisor.mode !== "space" ? {} : manager instanceof Launchctl ? { appTemplate: manager.logsTemplate() } : { unitOf: (app: string) => manager.unitName(app) }) })],
      ["owner", createServiceRoutes({ supervisor, hasService: (app) => { const e = registry.get(app); return e ? Boolean(e.manifest.service) : undefined; }, manifest: (app) => registry.get(app)?.manifest })],
      ["owner", agentRoutes],
      ["self", createOutsideRoutes({ sessions: outside, token: outsideToken })],
      ["owner", createWorkRoutes({ service: work, notices: workNotices, callerApp })],
      ["owner", createConversationRoutes({
        service: conversations,
        callerApp,
        reads: {
          chat: handlerOf(agentRoutes, "/api/agents/:app/:agent/sessions/:sid", "GET"),
          peer: handlerOf(peerRoutes, "/api/peers/:peer/agents/:app/:agent/sessions/:sid", "GET"),
          develop: handlerOf(developRoutes, "/api/develop/sessions/:id/transcript", "GET"),
        },
      })],
      ["owner", developRoutes],
      ["owner", createDevelopPanelRoutes({ panels: developPanels, callerApp })],
      ["owner", createDevelopHandInRoutes({ handin: developHandIn, callerApp, person: (r) => personsClient(r, { isDevice: (t) => Boolean(auth.verifyDevice(t)) }) })],
      ["owner", createDevelopCliRoutes({ cli: developCli, service: develop!, callerApp })],
      // Preview: the Preview tab's address, the app the session is the source of, the frame's token and a look at a page's headers;
      // and the token check a page in the frame makes, public (docs/develop.md#preview).
      ["owner", createDevelopPreviewRoutes({ preview: developPreview, callerApp, localViewer: isLocalViewer })],
      ["public", createPreviewCheckRoutes(developPreview)],
      ["owner", createDevelopRewindRoutes({ rewind: developRewind, callerApp })],
      // The agents' memory, for Settings › Memory and `space memory` (docs/app-spec.md#memory).
      ["owner", createMemoryRoutes({ ws, registry, machine: config.name, sync: memorySync, builtinShared: Object.entries(BUILTIN_MEMORY).filter(([, m]) => m === "shared").map(([name]) => `${SPACE_APP}/${name}`) })],
      // A rename moves what this hub keeps under the peer's name and tells the apps (docs/peers.md#renaming-a-peer).
      ["owner", peerRoutes],
      ["owner", terminalRoutes],
      ["owner", desktopRoutes],
      ["owner", browserRoutes],
      ["owner", livedesk.routes],
      // `space peer migrate` on a hub (docs/peers.md#moving-a-legacy-peer); the peer's side is the adopt route below.
      ["owner", createMigrateRoutes({ token: config.apiToken, deps: { hub: peers, connections: packageConnections, links: packageLinks, connectionPeers, catalogue: packageCatalogue, envFile: ws.envFile, env, ...(panelBase ? { hubUrl: panelBase } : {}), ...(config.router.domain ? { domain: config.router.domain } : {}) } })],
      // The built-in model gateway: its own token check (ai-space's issued tokens) and loopback only (docs/model-gateway.md).
      ["self", createGatewayRoutes(modelGateway)],
      ["self", createPeerServeRoutes({ token: config.hubToken, ...peerServe, adopt: createAdoptHandler({ connections: packageConnections, links: packageLinks, env, envFile: ws.envFile, isPeer: (id) => peers.names().some((n) => peers.get(n)?.config.spaceId === id || peers.get(n)?.snapshot?.id === id), log: (l) => console.log(l) }) })],
      ["public", createWebRoutes(web)],
      ["public", createUiKitRoutes(uiKit)],
      ["public", { [BAR_PATH]: { GET: (req: Request) => barResponse(req, barScript, null) } }],
      ["owner", createRemoteRoutes({ remote: remoteAccess, offer: remoteOffer, manager: spaceManager })],
      ["public", createHookReceiverRoutes({ hooks })],
      ["owner", createHookRoutes({ hooks, manager: spaceManager })],
      ["owner", createMessengerRoutes({ feishu, settings: feishuSettings, agents: messengerAgents, manager: spaceManager })],
      ["owner", createAuthRoutes({ mode: config.auth, auth, onLogout: () => assistantSessions.endAll() })],
      // The panel's entry that opens an app signed in on its direct origin (docs/assistant.md#signing-in-on-the-direct-origin).
      ["owner", handoff ? createAssistantOpenRoutes({ mode: handoff, app: (name) => registry.get(name), origins: () => router.directOrigins(), sessions: assistantSessions, panelSession: (req) => auth.verify(cookieValue(req, SESSION_COOKIE))?.id, localViewer: isLocalViewer }) : {}],
    ],
    {
      ...Object.fromEntries(AUTH_PUBLIC.map((k) => [k, "public" as const])),
      ...Object.fromEntries(AUTH_SELF.map((k) => [k, "self" as const])),
      "/healthz": "public",
      "/api/chat/widget.js": "public",
      "/api/chat/widget.css": "public",
      "/_space/usage.js": "public",
      // The built-in apps' stylesheet (docs/ui-kit.md): static, the same for every app.
      "/_space/ui.css": "public",
      // The system bar on a source app's page (docs/app-spec.md#the-system-bar): static; it answers a page of the app's own site only.
      [BAR_PATH]: "public",
      // The page script of the conversations apps start (docs/talks.md#on-the-page): static; the start itself checks its caller.
      [TALK_SCRIPT]: "public",
      // Heartbeats arrive through the router from app pages, which hold no panel session; they only count time in use.
      "/_space/usage/beat": "public",
      // The feedback button on app pages (docs/feedback.md): the router names the app, the page holds no session;
      // a write is same-origin only, and nothing is sent unless Settings turned feedback on for that app.
      "/_space/feedback.js": "public",
      "/_space/feedback/config": "public",
      "/_space/feedback/recent": "public",
      "/_space/feedback": "public",
      // The selection overlay of the pages' preview (docs/pages.md#serving-and-trust): static, loaded by a sandboxed frame that holds no session.
      "/pages/overlay.js": "public",
      // A preview's own files: the signature in the path is the permission, the sandboxed frame holds no session (src/space/pages/preview.ts).
      "/pages/open/*": "self",
      // Probed from another Space's panel before any sign-in and with no access layer in front; it only names this Space.
      "/_space/direct": "public",
      "/_space/mesh": "public",
      // Preview: a page in the Develop page's frame checks the panel's token; it answers only the origin the token was made for.
      "/_space/preview/check": "public",
      // Checked by the connection's own token and the remote space's id.
      "/api/connections/channel": "self",
      // What apps read about the space today (ai-usage, ai-spark, voice-chat), with their app token.
      "/api/apps": "app-read",
      "/api/apps/:app": "app-read",
      "/api/peers/:peer/apps/:app": "app-read",
      "/api/services": "app-read",
      "/api/peers": "app-read",
      "/api/agents": "app-read",
      // How long this Space has run (docs/usage.md#uptime).
      "/api/space/uptime": "app-read",
      // What the watch found, for the desk pet and the agent boards (docs/ops.md#routes).
      "/api/ops": "app-read",
      // An app runs its own agents from its page through its own proxy, with its token (docs/panel.md#apps-and-their-agents);
      // the routes refuse another app's agents.
      "/api/agents/:app/:agent/chat": "app",
      "/api/agents/:app/:agent/runs": "app",
      "/api/agents/:app/:agent/runs/:id": "app",
      "/api/agents/:app/:agent/runs/:id/events": "app",
      "/api/agents/:app/:agent/runs/:id/stop": "app",
      "/api/agents/:app/:agent/runs/:id/steer": "app",
      "/api/agents/:app/:agent/runs/:id/approvals/:rid": "app",
      "/api/agents/:app/:agent/watch": "app",
      "/api/agents/:app/:agent/sessions": "app",
      "/api/agents/:app/:agent/sessions/:sid": "app",
      "/api/agents/:app/:agent/sessions/:sid/image": "app",
      "/api/agents/:app/:agent/sessions/:sid/file": "app",
      // The peers' agents for an app listed in SPACE_AGENT_CALLERS; the route checks the caller (peers/api.ts).
      "/api/peers/:peer/agents/:app/:agent/chat": "app",
      "/api/peers/:peer/agents/:app/:agent/runs": "app",
      "/api/peers/:peer/agents/:app/:agent/runs/:id": "app",
      "/api/peers/:peer/agents/:app/:agent/runs/:id/events": "app",
      "/api/peers/:peer/agents/:app/:agent/runs/:id/stop": "app",
      "/api/peers/:peer/agents/:app/:agent/runs/:id/steer": "app",
      "/api/peers/:peer/agents/:app/:agent/runs/:id/approvals/:rid": "app",
      "/api/peers/:peer/agents/:app/:agent/watch": "app",
      "/api/peers/:peer/agents/:app/:agent/sessions": "app",
      "/api/peers/:peer/agents/:app/:agent/sessions/:sid": "app",
      "/api/peers/:peer/agents/:app/:agent/sessions/:sid/image": "app",
      "/api/peers/:peer/agents/:app/:agent/sessions/:sid/file": "app",
      "/api/checks": "app-read",
      "/api/panel/packages/apps/:app/checks/:check": "app-read",
      // An app's /api/ paths on a peer, as an app on this machine reaches another app's port directly (ai-usage, asset-center);
      // over a package connection only the owner or the app of the same name (peers/api.ts).
      "/api/peers/:peer/apps/:app/proxy/*": "app",
    },
  );

  // Panel routes carry no token: a write from another site's page is refused (src/space/auth/caller.ts).
  // Under SPACE_AUTH=builtin each route also needs the caller its policy names (src/space/auth/gate.ts).
  // Each module types its own table; the merged one is a plain record, hence the cast.
  // A name this space does not know, without a credential, is refused (DNS rebinding; src/space/auth/hosts.ts).
  const served = guardHosts(guardBrowserWrites(gateRoutes(packReads(routes), policies, { mode: config.auth, auth, operatorToken: config.apiToken, isAppCredential: async (t) => Boolean(await storage.appForToken(t)) || Boolean(consumers.authenticate(t)) })), policies, {
    rules: knownHosts,
    hasCredential: async (req) => {
      const t = bearer(req);
      if (!t) return false;
      return tokenEquals(t, config.apiToken) || tokenEquals(t, config.hubToken) || Boolean(auth.verifyDevice(t)) || runTokens.known(t) || Boolean(await storage.appForToken(t)) || Boolean(consumers.authenticate(t));
    },
    log: (l) => console.error(l),
  }) as Record<string, unknown>;
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    // Bun closes a connection idle for 10 s by default, which cuts a chat stream during a long tool
    // call; 255 s is the maximum, and the chat heartbeat (20 s) keeps proxies in between alive.
    idleTimeout: 255,
    // The web UI is bundled once at boot; SPACE_DEV=1 turns on Bun's dev server (hot reload) instead.
    development: dev,
    routes: served as never,
    websocket: terminalWebSocket,
    fetch: () => new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 404, headers: { "content-type": "application/json" } }),
  });
  // The second listener (docs/mesh.md#a-second-listener): under SPACE_MESH=1, this node's own mesh address and the
  // same port, serving only /healthz and the connection channel, the very handlers above. Not when the main
  // listener already binds every interface.
  let meshListener: MeshListener | undefined;
  if (env.SPACE_MESH?.trim() === "1") {
    if (["0.0.0.0", "::", ""].includes(config.host)) console.log(`[mesh] SPACE_MESH=1 ignored: SPACE_HOST=${config.host} already listens on every interface`);
    else {
      meshListener = new MeshListener({ mesh, port: server.port ?? config.port, routes: { "/healthz": served["/healthz"], "/api/connections/channel": served["/api/connections/channel"] } as MeshRoutes, websocket: terminalWebSocket, log: (l) => console.log(l) });
      void meshListener.start();
    }
  }
  await writeHookFile(ws.home, `http://${reachHost(config.host)}:${server.port ?? config.port}`, outsideToken).catch((e) => console.error(`[work] sessions started outside ai-space will not show: ${(e as Error).message}`));
  feishuSettings.start();
  void remoteAccess.start().catch((e) => console.error(`[remote] ${(e as Error).message}`));
  const gatewayAt = gatewayBase(config.host, server.port ?? config.port);
  modelGateway.listen("base" in gatewayAt ? gatewayAt.base : undefined, "reason" in gatewayAt ? gatewayAt.reason : undefined);
  // The probe at boot may have looked before the gateway had an address: what answers through it is looked at again now.
  void runtimeHealth.probe(probeTargets(runtimes).filter(({ spec }) => "gateway" in spec && spec.gateway === "space"));
  if (modelGateway.enabled && "reason" in gatewayAt) console.error(`[model-gateway] ${gatewayAt.reason}`);
  console.log(`[space] listening on http://${config.host}:${server.port} · workspace ${ws.home} · apps ${registry.list().length}${peers.names().length ? ` · peers ${peers.names().join(", ")}` : ""}${config.hubToken ? " · serving /api/peer as " + config.name : ""}${terminal.enabled ? ` · terminal ${terminal.backend}` : ""}${router.enabled ? ` · router ${config.router.backend} :${config.router.port}` : ""} · services by ${supervisor.mode} · runtimes ${runtimes.describe()} (${loaded.source})${gatewayLoaded.loaded ? ` · model gateway ${gatewayLoaded.loaded.config.providers.map((p) => p.name + (gatewayLoaded.loaded!.config.off[p.name] ? " (off)" : "")).join(", ")}` : ""}`);
  uptime.start({ version, edition: EDITION });
  ops.start();

  // A restart must not cut the work in flight: no new runs are started, then the task runs and the
  // model calls apps are blocked on get SPACE_DRAIN_SECONDS to finish. The server keeps serving while
  // they do, because a command task in flight still calls /api/model/run. What is still going when the
  // grace is over is aborted and recorded, so nothing disappears silently. The unit must give the
  // process more than this: KillMode=mixed (children survive until the drain is over) and a
  // TimeoutStopSec above SPACE_DRAIN_SECONDS. See deploy/ai-space.service and docs/scheduler.md.
  let stopping = false;
  const shutdown = async () => {
    // A second signal while the drain runs must not start it again over closed databases.
    if (stopping) return;
    stopping = true;
    clearInterval(probeTimer);
    console.log("[space] shutting down");
    scheduler.stop();
    feishu.close();
    orders.stop();
    orderIssues.stop();
    delegations.stop();
    pages.stop();
    conversationPeers.stop();
    bus.stop();
    notify.stop();
    peers.stop();
    memorySync.stop();
    terminal.stop();
    desktop.stop();
    livedesk.service.stop();
    const watched = ops.stop();
    router.stop();
    connectionPeers.close();
    stopCounterparts();
    serviceClient.close();
    serviceTokens.close();
    packageCatalogue.close();
    packageLinks.close();
    packageGateway.close();
    meshListener?.stop();
    void remoteAccess.stop();
    meshRoad?.stop();
    const at = Date.now();
    const [runs, calls, chats] = await Promise.all([scheduler.drain(config.drainMs), model.drain(config.drainMs), agentRuns.shutdown(config.drainMs)]);
    console.log(`[space] drained in ${Date.now() - at}ms: ${runs.finished} run(s) finished, ${runs.aborted} aborted; ${calls.finished} model call(s) finished, ${calls.interrupted} interrupted; ${chats.finished} chat turn(s) finished, ${chats.interrupted} interrupted`);
    // Conversations' live processes waiting for their next turn (docs/runtimes.md#live-chat).
    cliLogins.close();
    cliInstalls.close();
    void runtimes.closeLive(); // not awaited: the shutdown does not wait for them to exit
    server.stop();
    await packageInstaller.drain();
    await packageLifecycle.drain();
    await packageRuntime.close(config.drainMs);
    await bus.idle();
    await browser.stop();
    await notify.idle();
    await shortcuts.idle();
    uptime.stop();
    await watched;
    conversations?.close();
    store.close();
    busStore.close();
    shortcutStore.close();
    notifyStore.close();
    modelStore.close();
    chatStore.close();
    await backups.db.close();
    claudeSettings.sweep(); // their tokens end with this process
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  return { supervisor, store, storage, scheduler, bus, busStore, notify, notifyStore, model, modelStore, chat, chatStore, registry, peers, server, backups, agentRuns };
}
if (import.meta.main) {
  // The unit runs `bun src/index.ts` with no word: that is `start`. `bin/space` with no word passes an empty
  // one, which is the conversation in a terminal and `help` elsewhere (src/cli/main.ts).
  process.exit(await run(process.argv.length > 2 ? process.argv.slice(2) : ["start"], { boot }));
}
