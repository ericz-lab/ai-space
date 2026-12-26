import { expect, test } from "bun:test";
import { GATEWAY_PRESETS, GATEWAY_SITES, parseGatewayYaml } from "./config.ts";
import type { GatewayKind } from "./types.ts";
import { customList, fetchModelList, presetList, redact, testProvider, VENDORS, vendorNames } from "./vendors.ts";

test("vendors with a China and an international site: the preset's base is one of the two, and the page gets both", () => {
  for (const [name, sites] of Object.entries(GATEWAY_SITES)) {
    expect(GATEWAY_PRESETS[name]).toBeDefined();
    expect([sites.intl.messages, sites.cn.messages]).toContain(GATEWAY_PRESETS[name]!.messages);
    expect(sites.intl.messages).not.toBe(sites.cn.messages);
  }
  const list = presetList();
  expect(list.find((p) => p.name === "minimax")?.sites?.cn.messages).toBe("https://api.minimaxi.com/anthropic");
  expect(list.find((p) => p.name === "deepseek")?.sites).toBeUndefined();
});

test("the other site is a base override on the preset: the file keeps preset and base", () => {
  const { config } = parseGatewayYaml("providers:\n  minimax:\n    preset: minimax\n    messages: https://api.minimaxi.com/anthropic\n    apiKeyEnv: MM_KEY\n", { MM_KEY: "k" });
  const p = config.providers.find((x) => x.name === "minimax");
  expect(p?.preset).toBe("minimax");
  expect(p?.messages).toBe("https://api.minimaxi.com/anthropic");
});

test("Volcengine Ark: a preset per way of paying, each with its own base and the model names that base takes", () => {
  const list = presetList();
  const ark = ["ark", "ark-coding", "ark-plan"].map((n) => list.find((p) => p.name === n)!);
  expect(ark.map((p) => p.messages)).toEqual(["https://ark.cn-beijing.volces.com/api/compatible", "https://ark.cn-beijing.volces.com/api/coding", "https://ark.cn-beijing.volces.com/api/plan"]);
  for (const p of ark) {
    expect(p.auth).toBe("bearer");
    // No model list is documented, so the page offers the documented ids.
    expect(p.hasList).toBe(false);
    expect(p.defaults.length).toBeGreaterThan(0);
    expect(p.openai).toBeUndefined();
  }
  // Pay-as-you-go takes dated Model IDs; the plans take the plan's own names.
  expect(ark[0]!.defaults).toContain("doubao-seed-2-1-pro-260915");
  expect(ark[1]!.defaults).toContain("ark-code-latest");
  const { config } = parseGatewayYaml("providers:\n  ark-coding:\n    preset: ark-coding\n    apiKeyEnv: ARK_KEY\n    models: [ark-code-latest]\n", { ARK_KEY: "k" });
  expect(config.providers[0]?.messages).toBe("https://ark.cn-beijing.volces.com/api/coding");
});

test("OpenRouter: Messages and an OpenAI-style base on one key, its model list read from the OpenAI base", () => {
  const p = presetList().find((x) => x.name === "openrouter")!;
  expect(p.messages).toBe("https://openrouter.ai/api");
  expect(p.openai).toBe("https://openrouter.ai/api/v1");
  expect(p.hasList).toBe(true);
  // The plain list leaves out speech, transcription and image-only models: each is read from a list of its own kind.
  expect(VENDORS.openrouter!.list({ messages: p.messages, openai: p.openai })).toEqual({
    url: "https://openrouter.ai/api/v1/models",
    auth: "bearer",
    byKind: [
      { url: "https://openrouter.ai/api/v1/models?output_modalities=transcription", kind: "asr" },
      { url: "https://openrouter.ai/api/v1/models?output_modalities=speech", kind: "tts" },
      { url: "https://openrouter.ai/api/v1/models?output_modalities=image", kind: "image" },
    ],
  });
});

// ---------------------------------------------------------------- every row of the tables

const BASES: { messages?: string; openai?: string }[] = [{}, { messages: "https://m.test/anthropic" }, { openai: "https://o.test/v1" }, { messages: "https://m.test/anthropic", openai: "https://o.test/v1" }];

test("every vendor row: a preset, a label, a documented source, model ids, and a list only from a base it was given", () => {
  const labels = new Set<string>();
  for (const [name, v] of Object.entries(VENDORS)) {
    expect([name, GATEWAY_PRESETS[name] !== undefined]).toEqual([name, true]);
    expect([name, v.label.length > 0 && !labels.has(v.label)]).toEqual([name, true]);
    labels.add(v.label);
    expect([name, v.source]).toEqual([name, expect.stringMatching(/^https:\/\/[a-z0-9.-]+\.[a-z]+\/\S+$/)]);
    expect([name, new Set(v.defaults).size]).toEqual([name, v.defaults.length]);
    for (const id of v.defaults) expect([name, id]).toEqual([name, expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)]);
    // A vendor that documents no list offers its documented ids; one with a list needs none.
    const listed = BASES.some((b) => v.list(b) !== undefined);
    expect([name, listed || v.defaults.length > 0]).toEqual([name, true]);
    for (const b of BASES) {
      const l = v.list(b);
      if (!l) continue;
      // The URL is built on a base the provider has, never on a fixed host.
      const base = [b.messages, b.openai, b.messages?.replace(/\/anthropic$/, "")].find((x) => x && l.url.startsWith(`${x}/`));
      expect([name, b, base !== undefined]).toEqual([name, b, true]);
      for (const k of l.byKind ?? []) expect([name, k.url.startsWith(l.url)]).toEqual([name, true]);
      // The Anthropic shape is asked with x-api-key; the OpenAI shape with a bearer token.
      if (l.anthropic) expect([name, l.url.endsWith("/v1/models") || l.url.includes("/v1/models?")]).toEqual([name, true]);
    }
  }
  // Every preset the page offers is listed with the vendor's label and the list it really has.
  for (const p of presetList()) {
    const v = VENDORS[p.name];
    expect([p.name, p.label]).toEqual([p.name, v?.label ?? p.name]);
    expect([p.name, p.hasList]).toEqual([p.name, Boolean(v?.list({ messages: p.messages, openai: p.openai }))]);
    expect([p.name, p.defaults]).toEqual([p.name, v?.defaults ?? []]);
    expect([p.name, p.auth]).toEqual([p.name, GATEWAY_PRESETS[p.name]!.auth ?? "bearer"]);
  }
});

test("the list each vendor kind reads, for every combination of bases", () => {
  const seen: Record<string, (string | undefined)[]> = {};
  for (const [name, v] of Object.entries(VENDORS)) seen[name] = BASES.map((b) => { const l = v.list(b); return l && `${l.auth}${l.anthropic ? "+anthropic" : ""} ${l.url}`; });
  expect(seen).toEqual({
    anthropic: [undefined, "x-api-key+anthropic https://m.test/anthropic/v1/models?limit=1000", undefined, "x-api-key+anthropic https://m.test/anthropic/v1/models?limit=1000"],
    deepseek: [undefined, "bearer https://m.test/models", undefined, "bearer https://m.test/models"],
    zai: [undefined, undefined, undefined, undefined],
    zhipu: [undefined, undefined, undefined, undefined],
    kimi: [undefined, "bearer https://m.test/v1/models", undefined, "bearer https://m.test/v1/models"],
    minimax: [undefined, "x-api-key+anthropic https://m.test/anthropic/v1/models", undefined, "x-api-key+anthropic https://m.test/anthropic/v1/models"],
    dashscope: [undefined, undefined, undefined, undefined],
    openai: [undefined, undefined, "bearer https://o.test/v1/models", "bearer https://o.test/v1/models"],
    gemini: [undefined, undefined, undefined, undefined],
    groq: [undefined, undefined, "bearer https://o.test/v1/models", "bearer https://o.test/v1/models"],
    ark: [undefined, undefined, undefined, undefined],
    "ark-coding": [undefined, undefined, undefined, undefined],
    "ark-plan": [undefined, undefined, undefined, undefined],
    openrouter: [undefined, undefined, "bearer https://o.test/v1/models", "bearer https://o.test/v1/models"],
  });
  for (const auth of ["bearer", "x-api-key"] as const) {
    expect(BASES.map((b) => customList({ ...b, auth }))).toEqual([undefined, { url: "https://m.test/anthropic/v1/models", auth, anthropic: true }, { url: "https://o.test/v1/models", auth: "bearer" }, { url: "https://o.test/v1/models", auth: "bearer" }]);
  }
});

test("redact: a key of four characters or more never survives, wherever and however often it appears", () => {
  for (const key of ["", "a", "abc", "abcd", "sk-123456"]) {
    for (const text of [key, `x${key}y`, `${key}${key}`, `start ${key} mid ${key}`, "nothing here"]) {
      const out = redact(text, key);
      if (key.length >= 4) expect([key, text, out.includes(key), out.split("[key]").length - 1]).toEqual([key, text, false, text.split(key).length - 1]);
      else expect([key, text, out]).toEqual([key, text, text]);
    }
  }
  expect(redact("text", undefined)).toBe("text");
});

/** A fetch answering by URL, recording each request's headers. */
function fakeFetch(answers: Record<string, Response | Error>, seen: { url: string; headers: Record<string, string>; body?: unknown }[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: { ...(init?.headers as Record<string, string>) }, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const a = answers[url];
    if (a instanceof Error) throw a;
    return a?.clone() ?? new Response("no", { status: 404 });
  }) as typeof fetch;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a list entry's kind is what its output modalities say, for every combination of them", () => {
  const modalities = ["text", "image", "speech", "transcription"];
  const entries: Record<string, unknown>[] = [];
  const want: Record<string, GatewayKind> = {};
  for (let mask = 0; mask < 1 << modalities.length; mask++) {
    const out = modalities.filter((_, i) => mask & (1 << i));
    const id = `m-${out.join("+") || "none"}`;
    entries.push({ id, architecture: { output_modalities: out } });
    const kind: GatewayKind | undefined = out.includes("image") && !out.includes("text") ? "image" : out.length === 1 && out[0] === "speech" ? "tts" : out.length === 1 && out[0] === "transcription" ? "asr" : undefined;
    if (kind) want[id] = kind;
  }
  entries.push({ id: "no-arch" }, { id: "odd", architecture: { output_modalities: "image" } });
  // Ids must be strings of 1 to 200 characters.
  entries.push({ id: "" }, { id: "x".repeat(201) }, { id: 5 }, null as unknown as Record<string, unknown>, { id: "y".repeat(200) });
  return fetchModelList({ url: "https://o.test/models", auth: "bearer" }, "sk-secret", fakeFetch({ "https://o.test/models": json({ data: entries }) })).then((r) => {
    expect(r).toEqual({ ok: true, models: [...entries.filter((e) => typeof e?.id === "string" && (e.id as string).length > 0 && (e.id as string).length <= 200).map((e) => e.id as string)].sort(), kinds: want });
  });
});

test("fetchModelList: auth headers per shape, lists of one kind merged, failures with the key taken out", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const answers = {
    "https://o.test/models": json({ data: [{ id: "a" }, { id: "tts-1" }] }),
    "https://o.test/models?k=asr": json({ data: [{ id: "whisper" }] }),
    "https://o.test/models?k=tts": json({ data: [{ id: "tts-1", architecture: { output_modalities: ["text"] } }] }),
    "https://o.test/models?k=image": json({ error: "nope" }, 500),
  };
  const list = { url: "https://o.test/models", auth: "bearer" as const, byKind: [{ url: "https://o.test/models?k=asr", kind: "asr" as const }, { url: "https://o.test/models?k=tts", kind: "tts" as const }, { url: "https://o.test/models?k=image", kind: "image" as const }] };
  expect(await fetchModelList(list, "sk-secret", fakeFetch(answers, seen))).toEqual({ ok: true, models: ["a", "tts-1", "whisper"], kinds: { whisper: "asr", "tts-1": "tts" } });
  expect(seen[0]!.headers).toEqual({ accept: "application/json", authorization: "Bearer sk-secret" });
  await fetchModelList({ url: "https://m.test/v1/models", auth: "x-api-key", anthropic: true }, "sk-secret", fakeFetch({}, seen));
  expect(seen.at(-1)!.headers).toEqual({ accept: "application/json", "x-api-key": "sk-secret", "anthropic-version": "2023-06-01" });
  await fetchModelList({ url: "https://m.test/v1/models", auth: "bearer" }, undefined, fakeFetch({}, seen));
  expect(seen.at(-1)!.headers).toEqual({ accept: "application/json" });
  const fail = (answer: Response | Error) => fetchModelList({ url: "https://x.test/models", auth: "bearer" }, "sk-secret", fakeFetch({ "https://x.test/models": answer }));
  expect(await fail(json({ error: { message: "bad key sk-secret" } }, 401))).toEqual({ ok: false, error: "HTTP 401: bad key [key]" });
  expect(await fail(json({ error: "plain" }, 429))).toEqual({ ok: false, error: "HTTP 429: plain" });
  expect(await fail(json({ message: "msg" }, 500))).toEqual({ ok: false, error: "HTTP 500: msg" });
  expect(await fail(json({ message: `${"m".repeat(300)}cut` }, 500))).toEqual({ ok: false, error: `HTTP 500: ${"m".repeat(300)}` });
  expect(await fail(new Response("  not json  ", { status: 502 }))).toEqual({ ok: false, error: "HTTP 502: not json" });
  expect(await fail(new Response("", { status: 503 }))).toEqual({ ok: false, error: "HTTP 503" });
  expect(await fail(json({ models: [] }))).toEqual({ ok: false, error: "the answer has no data list" });
  expect(await fail(new Error("connect to sk-secret refused"))).toEqual({ ok: false, error: "connect to [key] refused" });
});

test("testProvider: one request per base, each outcome reported with its time", async () => {
  let t = 0;
  const now = () => (t += 10);
  const seen: { url: string; headers: Record<string, string>; body?: unknown }[] = [];
  const both = { messages: "https://m.test", openai: "https://o.test/v1", auth: "x-api-key" as const };
  const ok = fakeFetch({ "https://m.test/v1/messages": json({ id: "msg" }), "https://o.test/v1/models": json({ data: [{ id: "a" }, { id: "b" }] }) }, seen);
  expect(await testProvider(both, "sk-secret", "m1", ok, now)).toEqual([
    { base: "messages", ok: true, ms: 10, status: 200, detail: "m1" },
    { base: "openai", ok: true, ms: 10, detail: "2 models" },
  ]);
  expect(seen[0]).toEqual({ url: "https://m.test/v1/messages", headers: { accept: "application/json", "x-api-key": "sk-secret", "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: { model: "m1", max_tokens: 1, messages: [{ role: "user", content: "Hi" }] } });
  expect(await testProvider(both, "sk-secret", undefined, ok, now)).toEqual([
    { base: "messages", ok: false, ms: 0, error: "pick a model to test with: the Messages API needs one" },
    { base: "openai", ok: true, ms: 10, detail: "2 models" },
  ]);
  const bad = fakeFetch({ "https://m.test/v1/messages": json({ error: { message: "no model" } }, 404), "https://o.test/v1/models": json({}, 401) });
  expect(await testProvider(both, "sk-secret", "m1", bad, now)).toEqual([
    { base: "messages", ok: false, ms: 10, status: 404, error: "HTTP 404: no model" },
    { base: "openai", ok: false, ms: 10, error: "HTTP 401: {}" },
  ]);
  const down = fakeFetch({ "https://m.test/v1/messages": new Error("reset by sk-secret") });
  expect(await testProvider({ messages: "https://m.test", auth: "bearer" }, "sk-secret", "m1", down, now)).toEqual([{ base: "messages", ok: false, ms: 10, error: "reset by [key]" }]);
  expect(await testProvider({ auth: "bearer" }, "k", "m1", down, now)).toEqual([]);
});

test("a provider is called by its vendor; two of one vendor by their plan, two of one plan by their own names", () => {
  const names = (...providers: { name: string; preset?: string }[]) => [...vendorNames(providers).values()];
  expect(names({ name: "claude", preset: "anthropic" }, { name: "k", preset: "kimi" }, { name: "my-proxy" })).toEqual(["Anthropic", "Kimi", "my-proxy"]);
  expect(names({ name: "a", preset: "ark" }, { name: "b", preset: "ark-coding" })).toEqual(["Volcengine Ark (pay-as-you-go)", "Volcengine Ark (Coding Plan)"]);
  expect(names({ name: "work", preset: "anthropic" }, { name: "home", preset: "anthropic" })).toEqual(["work", "home"]);
});
