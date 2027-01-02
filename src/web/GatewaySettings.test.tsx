import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { GatewayInfo, GatewayPreset, GatewayProviderInfo, GatewaySpeechInfo } from "./api.ts";
import { ImageLine, SpeechLines } from "./GatewayMedia.tsx";
import { addedText, AddProvider, PriceList, GroupsEditor, knownMessages, ModelChooser, ProviderRow, RemoveForm } from "./GatewaySettings.tsx";
import { GatewayLink } from "./MachineClis.tsx";
import { translate } from "./messages.ts";
import { GATEWAY_PRESETS } from "../space/gateway/config.ts";
import { servesOf } from "../space/gateway/kinds.ts";
import { presetList } from "../space/gateway/vendors.ts";
import { VendorMark } from "./VendorMark.tsx";

const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate("en", key, vars);
const zh = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate("zh", key, vars);
const noop = () => {};
const run = async () => true;

const base: GatewayProviderInfo = { name: "ds", preset: "deepseek", label: "DeepSeek", messages: "https://api.deepseek.com/anthropic", auth: "bearer", key: { state: "workspace", last4: "abcd", page: true, variable: "SPACE_GATEWAY_DS_KEY" }, disabled: false, models: ["deepseek-v4-pro"], kinds: { "deepseek-v4-pro": "text" }, kindSet: [], serves: { text: true, asr: "its transcription is /v1/tools/asr", tts: "its speech is /v1/tools/tts", image: "the vendor documents none" }, usedBy: { groups: [], tiers: [], emptied: [] } };

test("a provider row: its state, bases, models, and its key only as set and its last four characters", () => {
  const html = renderToStaticMarkup(<ProviderRow start p={base} editable busy={false} run={run} lang="en" t={t} />);
  expect(html).toContain('<span class="fold-title">DeepSeek<small>ds</small></span><span class="fold-value">1 models</span>');
  expect(html).toContain("messages https://api.deepseek.com/anthropic");
  expect(html).toContain("Key set …abcd");
  expect(html).toContain("Models: deepseek-v4-pro");
  for (const b of ["Test", "Models and addresses", "Replace key", "Turn off", "Remove"]) expect(html).toContain(`>${b}</button>`);
  expect(html).toContain("a few tokens billed");
  // From the environment: said so, and its key is not replaced here.
  const env = renderToStaticMarkup(<ProviderRow start p={{ ...base, key: { state: "environment", page: false, variable: "DEEPSEEK_API_KEY", last4: "wxyz" } }} editable busy={false} run={run} lang="en" t={t} />);
  expect(env).toContain("Key set by the environment (DEEPSEEK_API_KEY) …wxyz");
  expect(env).toMatch(/<button class="btn2" disabled="">Replace key<\/button>/);
  const off = renderToStaticMarkup(<ProviderRow start p={{ ...base, disabled: true, off: "turned off" }} editable busy={false} run={run} lang="en" t={t} />);
  expect(off).toContain("Turned off");
  expect(off).toContain(">Turn on</button>");
  const resting = renderToStaticMarkup(<ProviderRow start p={{ ...base, resting: { until: new Date(Date.now() + 600_000).toISOString(), kind: "quota" } }} editable busy={false} run={run} lang="en" t={t} />);
  expect(resting).toContain("Resting (quota used up), back in 10 min");
  // Closed, a provider is one line: its trouble shows there, what can be done does not.
  const closed = renderToStaticMarkup(<ProviderRow p={{ ...base, off: "no key" }} editable busy={false} run={run} lang="en" t={t} />);
  expect(closed).toContain('<span class="fold-value warn">Off: no key</span>');
  expect(closed).toContain('aria-expanded="false"');
  expect(closed).not.toContain("gw-actions");
  // A file the page cannot edit: Test only.
  const ro = renderToStaticMarkup(<ProviderRow start p={base} editable={false} busy={false} run={run} lang="en" t={t} />);
  expect(ro).not.toContain(">Models and addresses</button>");
  expect(ro).toContain(">Test</button>");
});

test("removing: what names it is listed; the page's own key is deleted by default, one from the environment never", () => {
  const used = renderToStaticMarkup(<RemoveForm p={{ ...base, usedBy: { groups: ["fast"], tiers: ["advanced"], emptied: [] } }} busy={false} onRemove={noop} onCancel={noop} t={t} />);
  expect(used).toContain("used by groups fast and tiers advanced");
  expect(used).toContain('type="checkbox" checked=""');
  expect(used).toContain("SPACE_GATEWAY_DS_KEY");
  const hand = renderToStaticMarkup(<RemoveForm p={{ ...base, key: { state: "workspace", page: false, variable: "MY_KEY" } }} busy={false} onRemove={noop} onCancel={noop} t={t} />);
  expect(hand).toContain('type="checkbox"/>');
  expect(hand).not.toContain('checked=""');
  const env = renderToStaticMarkup(<RemoveForm p={{ ...base, key: { state: "environment", page: false, variable: "DEEPSEEK_API_KEY" } }} busy={false} onRemove={noop} onCancel={noop} t={t} />);
  expect(env).not.toContain("checkbox");
  expect(env).toContain("comes from the environment");
});

test("adding: the vendors to pick from first, then the picked one's key; the rest is under More options", () => {
  const presets: GatewayPreset[] = [{ name: "zai", label: "Z.ai (GLM)", messages: "https://api.z.ai/api/anthropic", auth: "bearer", hasList: false, defaults: ["glm-5.4"] }, { name: "openai", label: "OpenAI", openai: "https://api.openai.com/v1", auth: "bearer", hasList: true, defaults: [] }];
  const add = (start?: string) => renderToStaticMarkup(<AddProvider presets={presets} taken={["zai"]} busy={false} run={run} onDone={noop} t={t} start={start} />);
  const pick = add();
  for (const label of ["Z.ai (GLM)", "OpenAI", "Custom address"]) expect(pick).toContain(`>${label}</button>`);
  expect(pick).not.toContain("password");
  const html = add("zai");
  const more = html.indexOf("<details");
  expect(html.indexOf('type="password"')).toBeLessThan(more);
  expect(html.indexOf('value="zai-2"')).toBeGreaterThan(more);
  expect(html).toContain('placeholder="https://api.z.ai/api/anthropic"');
  expect(html).toMatch(/type="checkbox" checked=""\/> glm-5.4/);
  expect(html).toContain("never shown again");
  // An address of one's own has no answers to hide.
  const own = add("");
  expect(own).not.toContain("<details");
  expect(own).toContain("Messages base");
  expect(own).toContain("Optional for a local server");
});

test("a provider without a Messages base: its line, its row and the form say it is not for conversations", () => {
  const presets: GatewayPreset[] = [
    { name: "deepseek", label: "DeepSeek", messages: "https://api.deepseek.com/anthropic", auth: "bearer", hasList: true, defaults: [] },
    { name: "openai", label: "OpenAI", openai: "https://api.openai.com/v1", auth: "bearer", hasList: true, defaults: [] },
  ];
  const p: GatewayProviderInfo = { ...base, name: "myoai", preset: undefined, label: undefined, messages: undefined, openai: "https://api.deepseek.com/v1", serves: { text: "no messages base", asr: true, tts: true, image: true } };
  const row = (over: Partial<GatewayProviderInfo> = {}, start = true, editable = true, say = t) => renderToStaticMarkup(<ProviderRow start={start} p={{ ...p, ...over }} presets={presets} editable={editable} busy={false} run={run} lang="en" t={say} />);
  expect(row({}, false)).toContain('<span class="fold-value">1 models, not for conversations</span>');
  expect(row()).toContain("Only for: speech to text, text to speech, pictures. Conversations need an Anthropic-style address (Messages base), and this provider has none.");
  expect(row({}, true, true, zh)).toContain("对话需要 Anthropic 格式的地址（Messages 地址）");
  // The vendor's own Messages base is one press away where the presets know it, in a file the page can edit.
  expect(row()).toContain(">Use https://api.deepseek.com/anthropic</button>");
  expect(row({}, true, false)).not.toContain(">Use https://");
  expect(row({ openai: "https://llm.example.com/v1" })).not.toContain(">Use https://");
  // Gemini's has a realtime socket and nothing else.
  expect(row({ openai: undefined, serves: { text: "no messages base", asr: "none", tts: "none", image: "none" } })).toContain("Only for: realtime");
  expect(renderToStaticMarkup(<ProviderRow start p={base} presets={presets} editable busy={false} run={run} lang="en" t={t} />)).not.toContain("onversations");
  const add = (start: string) => renderToStaticMarkup(<AddProvider presets={presets} taken={[]} busy={false} run={run} onDone={noop} t={t} start={start} />);
  expect(add("openai")).toContain("Conversations need an Anthropic-style address");
  expect(add("deepseek")).not.toContain("Conversations need");
  // An address of one's own says it once there is one.
  expect(add("")).not.toContain("Conversations need");
});

test("the Messages base an OpenAI-style address goes with: by the presets' hosts, and none where one host has several", () => {
  const presets = presetList();
  expect(knownMessages("https://api.deepseek.com/v1", presets)).toBe("https://api.deepseek.com/anthropic");
  expect(knownMessages("https://api.openai.com/v1", presets)).toBeUndefined();
  expect(knownMessages("https://ark.cn-beijing.volces.com/api/v3", presets)).toBeUndefined();
  for (const typed of ["", "api.deepseek", undefined]) expect(knownMessages(typed, presets)).toBeUndefined();
});

test("what is said after adding: in use only with a Messages base and a model for conversations", () => {
  const presets = presetList();
  const of = (name: string) => presets.find((p) => p.name === name);
  expect(addedText("ds", servesOf({ preset: "deepseek", messages: of("deepseek")!.messages }), true, t)).toBe("Added ds; the gateway uses it now.");
  expect(addedText("ds", servesOf({ messages: "https://x.example/anthropic" }), false, t)).toBe("Added ds. Choose its models to use them in conversations.");
  expect(addedText("myoai", servesOf({ openai: "https://x.example/v1" }), true, t)).toBe("Added myoai, not for conversations.");
});

test("vendor marks: every preset has its own, in the text's color and hidden from screen readers; any other address a globe", () => {
  const mark = (preset?: string) => renderToStaticMarkup(<VendorMark preset={preset} />);
  // A preset added without a mark fails here: find its mark, or name it as one that takes the globe.
  const WITHOUT: string[] = [];
  const drawn = new Map(Object.keys(GATEWAY_PRESETS).map((name) => [name, mark(name).replace(/ data-vendor="[^"]*"/, "")]));
  expect([...drawn].filter(([, html]) => html === mark()).map(([name]) => name)).toEqual(WITHOUT);
  for (const html of [mark(), mark("no-such-vendor"), ...drawn.values()]) {
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("currentColor");
    expect(html).not.toMatch(/#[0-9a-f]{3}|url\(|href|<title|<style|<script/i);
  }
  expect(mark("no-such-vendor")).toBe(mark());
  expect(mark("toString")).toBe(mark());
  // Volcengine Ark's three presets are one vendor; no other two share a mark.
  expect(drawn.get("ark-coding")).toBe(drawn.get("ark")!);
  expect(drawn.get("ark-plan")).toBe(drawn.get("ark")!);
  expect(new Set(drawn.values()).size).toBe(drawn.size - 2);
});

test("the marks stand before the name: the vendors to pick, a provider's line, the speech order and the pictures", () => {
  const presets: GatewayPreset[] = [{ name: "openai", label: "OpenAI", openai: "https://api.openai.com/v1", auth: "bearer", hasList: true, defaults: [] }];
  const pick = renderToStaticMarkup(<AddProvider presets={presets} taken={[]} busy={false} run={run} onDone={noop} t={t} />);
  expect(pick).toMatch(/data-vendor="openai"[^>]*>(?:<path[^>]*><\/path>)+<\/svg>OpenAI<\/button>/);
  expect(pick).toMatch(/<svg class="vendor-mark"[^>]*viewBox="0 0 16 16".*<\/svg>Custom address<\/button>/);
  const row = renderToStaticMarkup(<ProviderRow p={base} editable busy={false} run={run} lang="en" t={t} />);
  expect(row).toMatch(/data-vendor="deepseek".*<\/svg><span class="fold-title">DeepSeek/);
  // Speech and pictures go by the preset of the provider named, whatever its name is.
  const vendors = gw({ providers: [{ ...base, name: "oa", preset: "openai", serves: { text: "no messages base", asr: true, tts: true, image: true } }] });
  const speech = renderToStaticMarkup(<SpeechLines start g={vendors} editable initial={speechInfo({ custom: [studio], order: { asr: [{ gateway: "oa", model: "whisper-1" }], tts: [{ provider: "voice-studio" }], live: [] } })} t={t} />);
  expect(speech).toMatch(/data-vendor="openai"[^>]*><path[^>]*><\/path><\/svg><b>oa<\/b>/);
  expect(speech).toMatch(/<svg class="vendor-mark"[^>]*viewBox="0 0 16 16"(?:(?!<b>).)*<\/svg><b>voice-studio<\/b>/);
  expect(renderToStaticMarkup(<ImageLine start g={vendors} editable busy={false} t={t} />)).toMatch(/data-vendor="openai"[^>]*><path[^>]*><\/path><\/svg><b>oa<\/b>/);
});

test("adding a vendor with two sites: the Site switch, its own site selected; vendors without one have no switch", () => {
  const sites = { intl: { messages: "https://api.minimax.io/anthropic" }, cn: { messages: "https://api.minimaxi.com/anthropic" } };
  const presets: GatewayPreset[] = [{ name: "minimax", label: "MiniMax", messages: "https://api.minimax.io/anthropic", auth: "bearer", hasList: true, defaults: ["MiniMax-M3"], sites }];
  const html = renderToStaticMarkup(<AddProvider start={presets[0]!.name} presets={presets} taken={[]} busy={false} run={run} onDone={noop} t={t} />);
  expect(html).toContain(">Site<");
  expect(html).toMatch(/class="btn2 primary" aria-pressed="true" title="https:\/\/api.minimax.io\/anthropic">International</);
  expect(html).toMatch(/class="btn2" aria-pressed="false" title="https:\/\/api.minimaxi.com\/anthropic">China</);
  expect(html).toContain("A key works only on the site it was made on.");
  const plain = renderToStaticMarkup(<AddProvider start="minimax" presets={[{ ...presets[0]!, sites: undefined }]} taken={[]} busy={false} run={run} onDone={noop} t={t} />);
  expect(plain).not.toContain(">Site<");
});

test("prices: each model's input / output with its source on hover; models without one named", () => {
  const html = renderToStaticMarkup(<PriceList p={{ ...base, models: ["deepseek-v4-pro", "odd-one"], prices: { "deepseek-v4-pro": { input: 1.32, output: 3.96, cacheRead: 0.044, source: "models.dev deepseek" }, "odd-one": null } }} t={t} />);
  expect(html).toContain("deepseek-v4-pro $1.32 / $3.96");
  expect(html).toContain("from models.dev deepseek");
  expect(html).toContain("cache read $0.044");
  expect(html).toContain("No price: odd-one");
  const units = renderToStaticMarkup(<PriceList p={{ ...base, models: [], prices: { "whisper-1": { perMinute: 0.006, source: "price file" }, "gpt-image-2": { input: 5, output: 40, perImage: 0.04, source: "price file" } } }} t={t} />);
  expect(units).toContain("whisper-1 $0.0060 per minute");
  expect(units).toContain("gpt-image-2 $5 / $40, $0.04 per picture");
});

test("the model chooser: ticked models and a field for ids typed by hand; groups with their order and the controls to change it", () => {
  const chooser = renderToStaticMarkup(<ModelChooser selected={["a/b-1"]} onChange={noop} fetchList={async () => ({ source: "vendor", models: [], defaults: [] })} busy={false} t={t} />);
  expect(chooser).toContain("Load the vendor&#x27;s list");
  expect(chooser).toMatch(/checked=""\/> a\/b-1/);
  expect(chooser).toContain('placeholder="Model ids, typed by hand"');
  const groups = renderToStaticMarkup(<GroupsEditor groups={{ fast: ["ds/a", "glm/b"] }} models={["ds/a", "glm/b", "glm/c"]} tiers={{ basic: "fast" }} editable busy={false} onSave={noop} t={t} />);
  expect(groups).toContain("<b>fast</b>");
  expect(groups.indexOf("ds/a")).toBeLessThan(groups.indexOf("glm/b"));
  expect(groups).toContain('aria-label="Move up" disabled=""');
  // A tier uses it: it cannot be removed here.
  expect(groups).toMatch(/<button class="btn2 danger" disabled="" title="A tier uses this group/);
  expect(groups).toContain('<option value="glm/c">glm/c</option>');
});

test("Models links to Gateway; the section is in both languages", () => {
  expect(renderToStaticMarkup(<GatewayLink names={["gw", "gw-2"]} onOpen={noop} t={t} />)).toContain("gw, gw-2 take their tiers from a model gateway");
  expect(renderToStaticMarkup(<GatewayLink names={[]} onOpen={noop} t={zh} />)).toContain("设置 → 模型网关");
  expect(zh("settings.section.gateway")).toBe("模型网关");
});

test("kinds: a provider says what it serves and why not; the chooser marks each ticked model's kind, one click to change", () => {
  const row = renderToStaticMarkup(<ProviderRow start p={{ ...base, models: ["deepseek-v4-pro", "x-tts"], kinds: { "deepseek-v4-pro": "text", "x-tts": "tts" } }} editable busy={false} run={run} lang="en" t={t} />);
  expect(row).toContain("x-tts (text to speech)");
  expect(row).toContain('class="gw-chip on"');
  expect(row).toMatch(/class="gw-chip no" title="its speech is \/v1\/tools\/tts">✕ text to speech/);
  const chooser = renderToStaticMarkup(<ModelChooser selected={["whisper-1", "chat"]} kinds={{ "whisper-1": "asr" }} onKinds={noop} onChange={noop} fetchList={async () => ({ source: "vendor", models: [], defaults: [] })} busy={false} t={t} />);
  expect(chooser).toContain('aria-label="whisper-1 is speech to text; click to make it text to speech"');
  expect(chooser).toContain('aria-label="chat is text; click to make it speech to text"');
  expect(zh("gateway.kind.image")).toBe("图片");
});

test("a vendor's OpenAI-style base is offered, with the key caveat and its page, never added by itself", () => {
  const presets: GatewayPreset[] = [{ name: "zhipu", label: "Zhipu", messages: "https://open.bigmodel.cn/api/anthropic", auth: "bearer", hasList: false, defaults: [], openaiOffer: { cn: "https://open.bigmodel.cn/api/paas/v4", note: "speech and pictures", source: "https://docs.z.ai/devpack/faq" } }];
  const html = renderToStaticMarkup(<AddProvider start={presets[0]!.name} presets={presets} taken={[]} busy={false} run={run} onDone={noop} t={t} />);
  // A preset with a note in the dictionaries shows it in the page's language; any other shows the note as sent.
  expect(html).toContain("OpenAI-style base for speech, transcription and pictures");
  expect(html).toContain("does not say this key works there too");
  expect(html).toContain('href="https://docs.z.ai/devpack/faq"');
  expect(html).toContain(">Use https://open.bigmodel.cn/api/paas/v4</button>");
  expect(html).not.toContain("openai https://open.bigmodel.cn/api/paas/v4");
});

test("a provider whose preset leaves that base out offers it on its own row, for its site, in one click", () => {
  const preset: GatewayPreset = {
    name: "minimax", label: "MiniMax", messages: "https://api.minimax.io/anthropic", auth: "bearer", hasList: true, defaults: [],
    sites: { intl: { messages: "https://api.minimax.io/anthropic" }, cn: { messages: "https://api.minimaxi.com/anthropic" } },
    openaiOffer: { intl: "https://api.minimax.io/v1", cn: "https://api.minimaxi.com/v1", note: "pictures only", source: "https://platform.minimax.io/docs" },
  };
  const mm: GatewayProviderInfo = { ...base, name: "minimax", preset: "minimax", label: "MiniMax", messages: "https://api.minimaxi.com/anthropic" };
  const row = renderToStaticMarkup(<ProviderRow start p={mm} preset={preset} editable busy={false} run={run} lang="zh" t={zh} />);
  expect(row).toContain("可用于图片");
  expect(row).toContain(">使用 https://api.minimaxi.com/v1</button>");
  // Already added, or not the owner's to change: nothing is offered.
  expect(renderToStaticMarkup(<ProviderRow start p={{ ...mm, openai: "https://api.minimaxi.com/v1" }} preset={preset} editable busy={false} run={run} lang="zh" t={zh} />)).not.toContain("使用 https://");
  expect(renderToStaticMarkup(<ProviderRow start p={mm} preset={preset} editable={false} busy={false} run={run} lang="zh" t={zh} />)).not.toContain("使用 https://");
});

const gw = (over: Partial<GatewayInfo> = {}): GatewayInfo => ({ file: "/w/gateway.yaml", exists: true, answers: true, providers: [base], groups: {}, tiers: {}, models: [], imageModels: [], textModels: [], asrModels: [], ttsModels: [], presets: [], runtimes: [], offer: { claude: false }, ...over });
const oa = { name: "oa", label: "OpenAI", serves: { asr: true as const, tts: true as const, live: "not spoken", image: true as const }, liveModels: [], asrModels: ["whisper-1"], ttsModels: ["tts-1"], imageModels: ["gpt-image-1"], voices: { "tts-1": ["alloy", "nova"] } };
const speechInfo = (over: Partial<GatewaySpeechInfo> = {}): GatewaySpeechInfo => ({ file: "/w/providers.yaml", exists: false, source: "builtin", custom: [], order: { asr: [], tts: [], live: [] }, providers: [oa], ...over });
const studio = { name: "voice-studio", kind: "voice-studio", serves: { asr: true, tts: true, live: true }, machine: "", located: true, testable: true };

test("the Pictures group adds a picture model to a provider that can draw: the documented ids, or one typed", () => {
  const mm: GatewayProviderInfo = { ...base, name: "minimax", preset: "minimax", openai: "https://api.minimaxi.com/v1", models: ["MiniMax-M3"], kinds: { "MiniMax-M3": "text" }, serves: { text: true, asr: "no", tts: "no", image: true }, imageOffer: ["MiniMax-H3-Image"] };
  const html = renderToStaticMarkup(<ImageLine start g={gw({ providers: [mm, base] })} editable busy={false} onAddModel={noop} t={zh} />);
  expect(html).toContain("能画图（0 个图片模型）");
  expect(html).toContain(">+ MiniMax-H3-Image</button>");
  expect(html).toContain('placeholder="厂商控制台里的图片模型 ID"');
  // Only where it can draw, and only for the owner.
  expect(html.match(/gw-addmodel/g)?.length).toBe(1);
  expect(renderToStaticMarkup(<ImageLine start g={gw({ providers: [mm] })} editable={false} busy={false} onAddModel={noop} t={zh} />)).not.toContain("gw-addmodel");
});

test("speech, nothing of the space's own: the gateway's providers to add, what can do live, nothing named that is not there", () => {
  for (const tr of [t, zh]) {
    const html = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={speechInfo()} onAddProvider={noop} t={tr} />);
    expect(html).not.toMatch(/voice-studio/i);
    expect(html).toContain(tr("speechg.liveCan"));
    expect(html).toContain(`<span class="fold-value">${tr("gateway.none")}</span>`);
    expect(html).toContain('<option value="g:oa">oa · OpenAI</option>');
  }
  // No provider at all can: the plain empty state with a way to add one.
  const none = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={speechInfo({ providers: [{ ...oa, serves: { asr: "no openai base", tts: "no openai base", live: "not spoken", image: "no openai base" } }] })} onAddProvider={noop} t={zh} />);
  expect(none).toContain(zh("speechg.nothing"));
  expect(none).toContain(zh("gateway.addCan"));
  // No dictionary string names a provider.
  for (const tr of [t, zh]) for (const k of ["speechg.orderHelp", "speechg.nothing", "speechg.liveNote", "imageg.none"] as const) expect(tr(k)).not.toMatch(/voice.?studio/i);
});

test("speech with a custom provider: a line says who answers; opened, the order with its controls, live too, tests that cost", () => {
  const info = speechInfo({ source: "file", exists: true, custom: [studio], order: { asr: [{ provider: "voice-studio" }, { gateway: "oa", model: "whisper-1" }], tts: [{ gateway: "oa", model: "tts-1", voice: "nova" }, { provider: "voice-studio" }], live: [{ provider: "voice-studio" }] } });
  const html = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={info} t={zh} />);
  expect(html).toContain('<span class="fold-value">voice-studio → oa</span>');
  expect(html).toContain('<span class="fold-value">oa → voice-studio</span>');
  expect(html).toMatch(/<b>voice-studio<\/b> <small class="cli-dim">在本机<\/small>/);
  expect(html).toContain(zh("speechg.liveTitle"));
  expect(html).toContain('<span class="fold-value">voice-studio</span>');
  expect(html).toContain('<option value="nova" selected="">nova</option>');
  expect(html).toContain('aria-label="把 voice-studio 移出这个顺序"');
  expect(html.match(/>测试<\/button>/g)?.length).toBe(4);
  expect(html).toContain("云端厂商会收少量费用");
  // Closed: the lines alone.
  const closed = renderToStaticMarkup(<SpeechLines g={gw()} editable initial={info} t={zh} />);
  expect(closed).toContain("voice-studio → oa");
  expect(closed).not.toContain("gw-order-list");
  // One provider has nothing to reorder.
  const one = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={{ ...info, order: { asr: [{ provider: "voice-studio" }], tts: [{ provider: "voice-studio" }], live: [] } }} t={t} />);
  expect(one).not.toContain('aria-label="Move up"');
  expect(one).toContain('aria-label="Take voice-studio out of this order"');
  // Somewhere else, or nowhere: said so, and nowhere is marked on the line.
  const away = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={{ ...info, custom: [{ ...studio, machine: "gpu-box" }] }} t={t} />);
  expect(away).toContain("On gpu-box");
  const lost = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={{ ...info, custom: [{ ...studio, located: false }] }} t={t} />);
  expect(lost).toContain("Not found on this machine or its peers");
  expect(lost).toContain('<span class="fold-value warn">voice-studio → oa</span>');
  // A file the page cannot edit: no controls.
  const ro = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={{ ...info, readOnly: "one line" }} t={t} />);
  expect(ro).not.toContain("aria-label=\"Move up\"");
});

test("live: a vendor whose live transcription is spoken can be added; with recordings only, the line says when the words come", () => {
  const gem = { name: "gem", label: "Gemini", serves: { asr: "no", tts: "no", live: true as const, image: "no" }, liveModels: ["gemini-transcribe-live-1"], asrModels: [], ttsModels: [], imageModels: [], voices: {} };
  const only = speechInfo({ providers: [oa, gem], order: { asr: [{ gateway: "oa", model: "whisper-1" }], tts: [], live: [] } });
  const html = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={only} t={zh} />);
  expect(html).toContain(`<span class="fold-value">${zh("speechg.liveWhole")}</span>`);
  expect(html.match(/<option value="g:gem">/g)).toHaveLength(1);
  const on = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={{ ...only, order: { ...only.order, live: [{ gateway: "gem", model: "gemini-transcribe-live-1" }] } }} t={zh} />);
  expect(on).toContain('<span class="fold-value">gem</span>');
  expect(on).toContain('<option value="gemini-transcribe-live-1" selected="">');
});

test("the Speech group with a vendor whose voices are many: pick a documented one or type another", () => {
  const mm = { name: "minimax", label: "MiniMax", serves: { asr: true as const, tts: true as const, live: "not spoken", image: "no openai base" }, liveModels: [], asrModels: ["asr-1.0"], ttsModels: ["speech-2.8-hd"], imageModels: [], voices: { "speech-2.8-hd": ["English_Graceful_Lady", "Chinese (Mandarin)_News_Anchor"] }, voicesOpen: true };
  const info = speechInfo({ providers: [oa, mm], order: { asr: [{ gateway: "minimax", model: "asr-1.0" }], tts: [{ gateway: "minimax", model: "speech-2.8-hd", voice: "my-cloned-voice" }, { gateway: "oa", model: "tts-1", voice: "nova" }], live: [] } });
  const html = renderToStaticMarkup(<SpeechLines start g={gw()} editable initial={info} t={t} />);
  expect(html).toMatch(/<input class="field sm" list="gw-voices-minimax"[^>]*value="my-cloned-voice"\/>/);
  expect(html).toContain('<datalist id="gw-voices-minimax"><option value="English_Graceful_Lady"></option><option value="Chinese (Mandarin)_News_Anchor"></option></datalist>');
  // A fixed list stays a choice.
  expect(html).toContain('<option value="nova" selected="">nova</option>');
});

test("the Image group: who can draw and why not, the picture model to test with, no picture tier, the URL rule", () => {
  const p = { ...base, name: "oa", models: ["gpt-image-1", "dall-e-3"], kinds: { "gpt-image-1": "image" as const, "dall-e-3": "image" as const }, serves: { text: "no messages base", asr: true as const, tts: true as const, image: true as const } };
  const html = renderToStaticMarkup(<ImageLine start g={gw({ providers: [base, p], imageModels: ["oa/gpt-image-1", "oa/dall-e-3"] })} editable busy={false} t={t} />);
  expect(html).toContain("<b>oa</b> can draw (2 picture models)");
  expect(html).toContain("the vendor documents none");
  // The select only picks the test's model: the first is picked, there is no empty choice and no Save.
  expect(html).toContain("Test with");
  expect(html).toContain('<option value="oa/gpt-image-1" selected="">oa/gpt-image-1</option><option value="oa/dall-e-3">oa/dall-e-3</option>');
  expect(html).not.toContain(">Save</button>");
  expect(html).not.toContain("gw-warn");
  expect(html).toContain(">Make a test picture</button>");
  const empty = renderToStaticMarkup(<ImageLine start g={gw()} editable busy={false} onAddProvider={noop} t={zh} />);
  expect(empty).toContain(zh("gateway.addCan"));
  expect(empty).not.toContain("生成一张测试图");
  // An old tiers.image in gateway.yaml: said to be ignored, in both languages.
  for (const tr of [t, zh]) expect(renderToStaticMarkup(<ImageLine start g={gw({ providers: [p], imageModels: ["oa/gpt-image-1"], tiers: { image: "oa/gpt-image-1" } })} editable busy={false} t={tr} />)).toContain(tr("imageg.tierIgnored", { model: "oa/gpt-image-1" }).replace(/'/g, "&#x27;"));
});
