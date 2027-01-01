import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import Settings, { type SettingsState } from "./Settings.tsx";
import { SECTION_LABEL, type SettingsSection } from "./SettingsNav.tsx";
import { LangContext, translate } from "./i18n.ts";

const noop = () => {};
const SECTIONS = Object.keys(SECTION_LABEL) as SettingsSection[];
const state = (over: Partial<SettingsState> = {}): SettingsState => ({
  sections: SECTIONS,
  hostSets: [],
  hostRows: [],
  picked: "general",
  page: null,
  setPage: noop,
  appModelsApp: null,
  openAppModel: noop,
  tasksApp: null,
  setTasksApp: noop,
  pick: noop,
  ...over,
});
const render = (s: SettingsState, lang: "en" | "zh" = "en", directByHost?: boolean, client?: Parameters<typeof Settings>[0]["client"], phone = false) =>
  renderToStaticMarkup(
    <LangContext.Provider value={lang}>
    <Settings state={s} open onClose={noop} onLang={noop} prefs={{}} onTogglePref={noop} pet="claude" onPet={noop} hiddenWidgets={["w"]} onShowHiddenWidgets={noop} directOpen={false} onDirectOpen={noop} {...(directByHost === undefined ? {} : { directByHost })} {...(client ? { client } : {})} phone={phone} meshOpen={false} onMeshOpen={noop} onModelSaved={noop} onPackagesChange={noop} nameOf={(_k, key) => key} />
    </LangContext.Provider>,
  );
const title = (s: SettingsSection) => `<h3 class="setpage-title">${translate("en", SECTION_LABEL[s])}</h3>`;

for (const section of SECTIONS) {
  test(`Settings shows the ${section} section under its title, its entry current in the navigation`, () => {
    const html = render(state({ picked: section }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain(title(section));
    expect(html).toContain(`aria-current="page" data-section="${section}"`);
  });
}

test("a section the panel does not offer shows General", () => {
  const html = render(state({ picked: "gone", sections: ["general", "models"] }));
  expect(html).toContain(title("general"));
  expect(html).not.toContain('data-section="account"');
});

test("General holds the panel's own switches and the hidden widgets' row", () => {
  const html = render(state());
  for (const k of ["settings.hover", "settings.pet", "settings.widgets", "settings.directOpen", "settings.meshOpen", "settings.language", "settings.voiceLanguage"] as const) expect(html).toContain(translate("en", k));
  expect(html).toContain(translate("en", "settings.hiddenWidgets", { n: 1 }));
});

test("on a phone the shell's General leaves out what does nothing there: the hover details and the desk pet", () => {
  const html = render(state(), "en", undefined, undefined, true);
  for (const k of ["settings.hover", "settings.pet", "pet.builtin.claude"] as const) {
    expect(render(state())).toContain(translate("en", k));
    expect(html).not.toContain(translate("en", k));
  }
  expect(html).toContain(translate("en", "settings.widgets"));
});

test("a host that checks the direct origin itself hides that switch and its note; the mesh one stays", () => {
  const html = render(state(), "en", true);
  expect(html).not.toContain(translate("en", "settings.directOpen"));
  expect(html).not.toContain(translate("en", "settings.directOpenHelp"));
  expect(html).toContain(translate("en", "settings.meshOpen"));
});

test("in the desktop client's view of the shell a row leads to the client's own settings; in a browser, and where the client adds its sections, none does", () => {
  const nav = globalThis.navigator;
  const as = (userAgent: string) => Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
  try {
    as("Mozilla/5.0 Safari/605.1.15");
    expect(render(state())).not.toContain('data-section="desktop-client"');
    as("Mozilla/5.0 Safari/605.1.15 AISpaceDesktop/0.5.9");
    expect(render(state())).toContain('data-section="desktop-client"');
    expect(render(state({ hostSets: [{ id: "client", title: "Desktop Client", items: [{ id: "voice", title: "Voice" }] }] }))).not.toContain('data-section="desktop-client"');
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
  }
});

test("a section of the desktop client is a row in the menu and a place on the page, never its content", () => {
  const hostSets = [{ id: "client", title: "Desktop Client", items: [{ id: "voice", title: "Voice" }] }];
  const client = { draw: (id: string, name: string) => <i data-place={id}>{name}</i>, shown: null, awaited: false };
  const html = render(state({ picked: "client:voice", hostSets }), "en", undefined, client);
  expect(html).toContain('aria-current="page" data-section="client:voice"');
  expect(html).toContain('<h4 class="setnav-group">Desktop Client</h4>');
  expect(html).toContain('<i data-place="voice">Voice</i>');
  expect(html).not.toContain("setpage-title");
  // Until the client has named its sections, nothing else is shown in the asked one's stead.
  const awaited = render(state({ picked: "client:voice" }), "en", undefined, { ...client, awaited: true });
  expect(awaited).not.toContain("setpage-title");
  expect(awaited).not.toContain("aria-current");
});

test("a sub-page replaces the section with a back row named after it", () => {
  const html = render(state({ picked: "automation", page: "events" }));
  expect(html).not.toContain('class="setpage-title"');
  expect(html).toContain(translate("en", SECTION_LABEL.automation));
  const tasks = render(state({ picked: "automation", page: "tasks", tasksApp: "notes" }));
  expect(tasks).toContain(translate("en", "tasks.title"));
});

test("Appearance offers the widget style, color (saved by default) or mono, in both languages", () => {
  for (const lang of ["en", "zh"] as const) {
    const html = render(state({ picked: "appearance" }), lang);
    const row = /<label class="setrow">([^<]*)<select class="setselect">(.*?)<\/select>/g;
    const rows = [...html.matchAll(row)];
    const widget = rows.find((m) => m[1] === translate(lang, "appearance.widgetStyle"));
    expect(widget, lang).toBeDefined();
    expect(widget![2]).toBe(`<option value="color" selected="">${translate(lang, "appearance.widgetColor")}</option><option value="mono">${translate(lang, "appearance.widgetMono")}</option>`);
  }
  expect(translate("zh", "appearance.widgetStyle")).not.toBe(translate("en", "appearance.widgetStyle"));
});
