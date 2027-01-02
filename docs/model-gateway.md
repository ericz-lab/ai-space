# Model gateway

Status: implemented in `src/space/gateway/` (the built-in model gateway: Anthropic Messages, OpenAI Chat Completions and Responses, OpenAI audio and OpenAI Images, passthrough only). Another gateway can be used [by its address](#other-gateways).

## Terms

| term | what it is | here |
| --- | --- | --- |
| **AI runtime** | an agent CLI with its own loop and tools | Claude Code, Codex CLI, Antigravity CLI, DeepSeek Harness, ai-space's own harness ([runtimes.md](runtimes.md)) |
| **model gateway** | sits between the model vendors and what calls them: holds the keys, picks the vendor, fails over, records what answered. Not a runtime: an app's call that names one of its models needs no runtime, and a runtime may use its Messages API | the built-in one (this page), or [another one](#other-gateways) by its address |
| **model provider** | the vendor behind a gateway | DeepSeek, Zhipu, Kimi, MiniMax, OpenAI, … |

Two ways reach the built-in model gateway:

- **An app names a gateway model** (`ds/deepseek-chat`, a picture model `oa/gpt-image-1`, a group `fast`) in `/api/model/run` or `/api/model/image`, and the model service calls the gateway directly, with no runtime ([model.md](model.md#models)). Speech already worked this way: the speech service calls the gateway's providers with no runtime ([Speech](#speech)). A call to the gateway always names its model.
- **A runtime uses the gateway's Messages API**: Claude Code with `gateway: space` ([Claude Code](#claude-code-gateway)), for chat, agent tasks and answers with tools.

Which one a text call takes is the app's choice, per call, by the model it names.

Three different things have "gateway" in their name, so this page always writes "model gateway". The package gateway (`src/space/packages/gateway.ts`, [app-packages.md](app-packages.md)) opens app origins. The Space Router (`src/space/router/`, [router.md](router.md)) gives apps hostnames. Neither of them has anything to do with models.

## Why one is built in

A space whose operator holds API keys for several vendors had to install a gateway of its own to point Claude Code at them, or else write one `anthropic-api` runtime per vendor with no failover. A Claude Code process also could not report which vendor answered its calls. The built-in model gateway covers what a space needs most: the keys live in one file, a group of models is tried in order, and what answered is kept per run. It does this with no global configuration. Every Claude Code process that uses it gets the gateway's address and a token of its own in its environment and its `--settings`. `~/.claude`, `~/.codex`, the shell profile and the environment of the service are never written.

## Passthrough, and what that means

The built-in model gateway forwards a request in the protocol it arrived in. It rewrites only the `model` field (a group or `provider/model` becomes the provider's own model name) and the auth header (the caller's token becomes the provider's key). The vendor's answer goes back unchanged: status, headers (minus hop-by-hop ones), body, and an SSE stream byte for byte. It never translates between Anthropic Messages, OpenAI Chat, OpenAI Responses or Gemini.

What follows from that:

- **Claude Code, the tiers and apps' answers work only with vendors that have an Anthropic Messages endpoint.** Claude Code speaks only Messages. A model of a vendor that offers only OpenAI's APIs runs in conversations on [Space's own harness](harness.md#openais-apis), which speaks them itself. A gateway that translates protocols can, [by its address](#other-gateways).
- **No Codex.** Codex speaks only OpenAI Responses. The built-in gateway serves Claude Code, the Space harness and direct API calls only.
- **Claude Code's server-side tools are the vendor's.** WebSearch and WebFetch in Claude Code are server tools that Anthropic's API runs. On another vendor's Messages endpoint they work only if that vendor implements them, and most do not.
- **Experimental betas are off.** A Claude Code process on the built-in gateway gets `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`, Claude Code's own switch for gateways whose upstream refuses pre-release fields (its [LLM gateway documentation](https://code.claude.com/docs/en/llm-gateway-protocol.md) names it as the fix for "Extra inputs are not permitted"). `anthropic-beta` and `anthropic-version` are still forwarded verbatim, as that documentation requires.
- **No token counting where the vendor has none.** `count_tokens` is forwarded like any other request. A vendor without the endpoint answers with its own error, which goes back unchanged. Claude Code then "falls back to a character-based estimate of context usage" (same documentation), so nothing breaks; `/context` shows approximate counts.
- **No subscription accounts.** The gateway uses API keys. It never bridges a Claude, ChatGPT or other subscription sign-in.

## Configuration

The usual way is Settings → Model gateway ([Settings](#settings)): add a provider with its key, tick its models, test it, set the tiers. That writes `<workspace>/gateway.yaml` and, for a key typed there, the workspace `.env` ([Keys](#keys)); nothing has to be edited by hand and nothing needs a restart. The file stays the source of truth, and hand edits are kept.

`<workspace>/gateway.yaml`. It is a file of its own, not a key of `runtimes.yaml` or `providers.yaml`: both parsers refuse unknown keys, so an older ai-space rolled back onto the workspace would lose its runtimes or its speech. With no file there is no built-in gateway, and nothing changes for the space.

```yaml
providers:
  deepseek:
    preset: deepseek              # optional: the bases of a vendor checked against its docs (below)
    apiKeyEnv: DEEPSEEK_API_KEY   # the variable that holds the key, never the key itself
    models: [deepseek-chat]       # optional: listed in /v1/models; any deepseek/<model> is forwarded
  mine:                           # example: a vendor without a preset, its bases written out
    messages: https://llm.example.com/anthropic   # base that speaks Anthropic Messages
    auth: x-api-key               # optional: x-api-key or bearer (default) on the messages base
    apiKeyEnv: MINE_API_KEY
  openai:
    preset: openai                # openai: https://api.openai.com/v1 (text in conversations, audio, images)
    apiKeyEnv: OPENAI_API_KEY
groups:
  fast: [deepseek/deepseek-chat, mine/mine-small]   # tried in order
tiers:                            # optional: what answers each tier for Claude Code ([below](#tiers))
  basic: fast
  advanced: mine/mine-large
```

- A provider declares which bases it has. `messages` is the base Claude Code's `ANTHROPIC_BASE_URL` would be: `/v1/messages` is appended. `openai` is an OpenAI-style base: `/audio/speech`, `/audio/transcriptions`, `/images/generations`, `/images/edits`, `/chat/completions` and `/responses` are appended. The bases decide what the gateway can forward to that provider.
- `auth` says how the key travels on the `messages` base. The default is `Authorization: Bearer`, which is what Claude Code sends for `ANTHROPIC_AUTH_TOKEN` and what the vendors below document. The `openai` base always uses a bearer.
- `apiKeyEnv` names a variable from the environment or the workspace `.env`. A provider whose variable is empty stays listed but is off, with a warning at boot, as a speech provider is. A provider without `apiKeyEnv` gets no auth header, for a local server.
- `disabled: true` turns a provider off and keeps it in the file (Settings → Model gateway's **Turn off**). It is listed, off, with the reason "turned off".
- `providers:` may be empty or absent: the file loads, and the gateway answers that it has no provider yet.
- Model ids are `provider/model` or a group's name. A group's members are `provider/model` each. A group may not be named like a provider, and a provider may not be named like a runtime of `runtimes.yaml`: an app's `name/model` goes to that runtime ([model.md](model.md#models)), so the provider could never be named. Such a file does not load (the reason names both), and Settings → Model gateway refuses to add such a provider.
- Validation is strict. An unknown key, a URL with a query or credentials, a group member naming a provider the file lacks, or a key written in place of a variable name stops the file from loading. The gateway then answers 503 with the reason, and the space keeps running. A tier is the exception ([below](#tiers)).

### The API of a text model

Which API a provider's text models are asked in: OpenAI Responses for OpenAI's own models (`gpt-6…`, not `gpt-oss`) where it has an `openai` base, else Messages where it has a `messages` base, else OpenAI Chat Completions. OpenAI's models come first because, since GPT-6.2, they take tools in Responses alone (Chat Completions refuses them at every effort), and other gateways translate Messages into Chat Completions. `textApi` says another, for the whole provider or for single models:

```yaml
  router:
    messages: https://llm.example.com
    openai: https://llm.example.com/v1
    models: [glm-5, kimi-k3]
    textApi: { kimi-k3: chat }   # or one word for all: messages, chat, responses
```

Each needs its base. It is written by hand only; Settings keeps it. The gateway itself forwards what arrives.

The API decides which harness runs a model in a conversation. Claude Code speaks Messages alone, so it is offered for those models only. The Space harness speaks all three and runs every model. A GPT model behind a gateway whose Messages address does answer for it can go to Claude Code with `textApi: { <model>: messages }`.

A group is asked in Messages if one of its members speaks it, else in Chat Completions, else in Responses, and only the members that speak the group's API should be in it. An ai-space from before this key refuses a `gateway.yaml` that has it.

### Kinds

Each model a provider lists is for one thing: `text` (Messages), `asr` (speech to text), `tts` (text to speech), `image` (pictures) or `realtime` (a voice session on a standing socket, [Realtime](#realtime)). The gateway forwards any path to any provider; the kind decides where Settings offers a model: the text tiers and groups take text models, the [Speech group](#speech-group) speech models, the [Image group](#image-group) picture models.

```yaml
providers:
  oa:
    preset: openai
    apiKeyEnv: OPENAI_API_KEY
    models: [gpt-5, whisper-1, my-voice]
    kinds: { my-voice: tts }      # only what differs from the rule below
```

A model's kind is, in order:

1. `kinds:` in the file: what the owner set in Settings, or accepted from the vendor's list. Each key must be one of the provider's `models`, each value one of the five.
2. A rule the vendor documents for its own ids: the table in `DOCUMENTED_KINDS` (`src/space/gateway/kinds.ts`), with its pages, for `openai`, `groq`, `zhipu`, `zai`, `minimax`, `ark` and `ark-plan` ([below](#speech-and-pictures)).
3. Otherwise `text`.

A kind is never guessed from how a name looks: `whisper-1` on a provider without a preset is text until the owner says otherwise. A file with `models:` only loads as before, every model text unless rule 2 covers it. Settings writes only kinds that differ from the rule; changing one is one click on its chip, and setting it back to the rule drops it from the file.

**From the vendor's list.** OpenRouter's documented `GET /models` leaves out speech, transcription and picture models; they come from `?output_modalities=speech`, `transcription` and `image` (its [OpenAPI document](https://openrouter.ai/openapi.json)). **Load the vendor's list** reads those three lists too and gives their models that kind; an entry of the main list whose `architecture.output_modalities` is `["image"]` alone is a picture model, one that also outputs text stays text. Other vendors' lists say nothing of kind, so their models get rule 2 or text, to be corrected in the page.

**What a provider serves.** Text needs a `messages` base, or an `openai` base for conversations on the Space harness alone. Speech and pictures need an `openai` base and a vendor with the endpoint in the shape the gateway forwards; where a preset's vendor lacks one, the page says why (`PRESET_LACKS` in `kinds.ts`). The exception is a preset whose speech the speech layer reaches with a kind of its own (`NATIVE_SPEECH`: `minimax`), which serves ASR and TTS with either base ([Speech](#speech)). `GET /v1/models` adds `kind` to each entry (`text`, `asr`, `tts`, `image`; a group stays `kind: "group"`), so a client that ignores it is unaffected.

### Tiers

`tiers:` says which model or group answers each ai-space tier through this gateway, for a runtime with `gateway: space` (Claude Code; a deprecated `anthropic-api` one too) and for [the Space harness](runtimes.md#the-space-harness). Each of the four tiers (`basic`, `junior`, `intermediate`, `advanced`) is any provider's model or a group, so one gateway can serve advanced from GLM and intermediate from DeepSeek. An app that names a gateway model uses no tier: it names the model.

- **No picture tier.** A picture call names its picture model ([model.md](model.md#models)). An older file's `tiers.image` still loads, stays in the file (saving the text tiers keeps it), is read by nothing, and is shown with a warning at boot and on the Pictures group; Settings refuses to set one.
- **Resolution order**, for a runtime with `gateway: space`: the runtime's own `models:` pin in `runtimes.yaml`, else the gateway's tier, else (Claude Code and the Space harness) the nearest of those, a lower one first ([Claude Code](#claude-code-gateway)). An `anthropic-api` runtime with neither answers "no model for tier" as before; for pictures its tier is its own pin, never a picture tier.
- **Checks**: a text tier needs a provider with a `messages` base (a group: at least one member that has it), and a `provider/model` must name a provider of the file. A tier that fails this, for example after its provider was removed, does not stop the file from loading. It stays, with a warning at boot, and its calls fail with the gateway's reason. A tier that is not a string, or an unknown tier name, does stop the file from loading.
- **Read per call**: runtimes read the gateway's tiers on each call (Claude Code: each process), so a tier saved in Settings applies from the next call without a restart. The same holds for every change Settings → Model gateway makes: the running gateway reads the file again after each save. An open live chat keeps its process, and its tiers, until it ends.

### Presets

A preset fills in the bases only. The key always comes from `apiKeyEnv`, and a base written in the file wins over the preset. Each one was checked against the vendor's own documentation on 2026-11-23:

| preset | base | auth | source |
| --- | --- | --- | --- |
| `anthropic` | messages `https://api.anthropic.com` | `x-api-key` | https://platform.claude.com/docs/en/api/overview |
| `deepseek` | messages `https://api.deepseek.com/anthropic` | bearer (either is accepted) | https://api-docs.deepseek.com/guides/anthropic_api |
| `zai` | messages `https://api.z.ai/api/anthropic` | bearer | https://docs.z.ai/scenario-example/develop-tools/claude |
| `zhipu` | messages `https://open.bigmodel.cn/api/anthropic` | bearer | https://docs.bigmodel.cn/cn/guide/develop/claude |
| `kimi` | messages `https://api.moonshot.ai/anthropic` | bearer | https://platform.kimi.ai/docs/guide/claude-code-kimi.md |
| `minimax` | messages `https://api.minimax.io/anthropic` | bearer | https://platform.minimax.io/docs/token-plan/claude-code.md |
| `dashscope` | messages `https://dashscope.aliyuncs.com/apps/anthropic` (pay-as-you-go) | bearer | https://help.aliyun.com/zh/model-studio/claude-code |
| `openai` | openai `https://api.openai.com/v1` | bearer | https://developers.openai.com/api/reference/resources/audio |
| `groq` | openai `https://api.groq.com/openai/v1` (audio) | bearer | https://console.groq.com/docs/speech-to-text |
| `ark` | messages `https://ark.cn-beijing.volces.com/api/compatible` (Volcengine Ark, pay-as-you-go) | bearer | https://docs.volcengine.com/docs/ark/ai-tools-claude-code?lang=zh |
| `ark-coding` | messages `https://ark.cn-beijing.volces.com/api/coding` (Ark Coding Plan) | bearer | https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-claude-code?lang=zh |
| `ark-plan` | messages `https://ark.cn-beijing.volces.com/api/plan` (Ark Agent Plan) | bearer | https://docs.volcengine.com/docs/ark/agent-plan-personal-claude-code?lang=zh |
| `openrouter` | messages `https://openrouter.ai/api`, openai `https://openrouter.ai/api/v1` (audio) | bearer | https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration |
| `gemini` | realtime `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` (the Live API; checked 2026-12-15); openai `https://generativelanguage.googleapis.com/v1beta/openai` (its OpenAI-compatible chat, for `chat/completions` only: no speech or pictures there; checked 2026-12-16) | `x-goog-api-key` header on the socket, bearer on the openai base | https://aistudio.google.com/docs/live-api/get-started-websocket |

The four rows from `ark` down were checked on 2026-11-24.

**Volcengine Ark** has one base per way of paying, and its docs warn that a plan's quota is not used on another base (calls there are billed). Pick the preset that matches the key. Pay-as-you-go takes the dated Model IDs of Ark's model list (`doubao-seed-2-1-pro-260915`); the two plans take the plan's own names (`doubao-seed-2.1-pro`, `ark-code-latest`). Ark's plan pages describe the plans as for AI tools such as Claude Code, and the Agent Plan overview says its text models are not for API calls, so use a plan preset with a Claude Code runtime, not a direct call from an app. Ark's Claude Code pages set the key as `ANTHROPIC_AUTH_TOKEN` (bearer); its Messages API page shows `x-api-key`. The presets have no `openai` base. Ark's pictures are at `https://ark.cn-beijing.volces.com/api/v3/images/generations` (pay-as-you-go; the Agent Plan's at `…/api/plan/v3`), offered in Settings as a base to add ([below](#speech-and-pictures)); there is no `/images/edits`, and Doubao speech is on another host with its own protocol. BytePlus ModelArk, the international site, is not a preset.

**OpenRouter** serves every model as `author/model` (`anthropic/claude-sonnet-4.5`) on one key. Its docs say Claude Code is made for Anthropic models and that other vendors' models "may not work correctly" through the Messages endpoint; the gateway forwards whatever is asked. Its `openai` base has `audio/speech` and `audio/transcriptions`. Pictures are `POST /api/v1/images`, not `/images/generations`, so the picture operation does not work through it. Its speech answers mp3 or pcm only, and ai-space's speech asks for wav, so OpenRouter is offered for transcription only.

Not covered by a preset, so the base must be written out: DashScope's workspace and plan hosts, and any other vendor. For the Z.ai, Zhipu, Kimi, MiniMax and DashScope endpoints, none of those pages say whether `x-api-key` is accepted or whether `count_tokens` exists. The bearer default is what they document.

#### Speech and pictures

Which presets have OpenAI-style `audio/transcriptions`, `audio/speech` and `images/generations`, read from each vendor's documentation on 2026-11-24. "yes" means the endpoint exists in the shape the gateway forwards; the ids are the ones the page offers before a list is read (`DOCUMENTED_KINDS`, `DOCUMENTED_VOICES` in `src/space/gateway/kinds.ts`).

| preset | transcriptions | speech | images/generations | source |
| --- | --- | --- | --- | --- |
| `openai` | yes: `whisper-1`, `gpt-transcribe`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` (and its dated id), `gpt-4o-transcribe-diarize` | yes: `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` (and its dated id); voices alloy, ash, ballad, coral, echo, fable, onyx, nova, sage, shimmer, verse, marin, cedar | yes: `gpt-image-2.6-sunburst`, `gpt-image-2.6-flare`, `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1`, `gpt-image-1-mini`, `chatgpt-image-latest`, `dall-e-2`, `dall-e-3` | https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create, https://developers.openai.com/api/reference/resources/audio/subresources/speech/methods/create, https://developers.openai.com/api/reference/resources/images |
| `groq` | yes: `whisper-large-v3`, `whisper-large-v3-turbo` | yes, wav only: `canopylabs/orpheus-v1-english` (autumn, diana, hannah, austin, daniel, troy), `canopylabs/orpheus-arabic-saudi` (abdullah, fahad, sultan, lulwa, noura, aisha) | no | https://console.groq.com/docs/speech-to-text, https://console.groq.com/docs/text-to-speech/orpheus |
| `openrouter` | yes (ids from `?output_modalities=transcription`) | no: mp3 or pcm only | no: `POST /api/v1/images` | https://openrouter.ai/openapi.json |
| `zhipu` | on `https://open.bigmodel.cn/api/paas/v4` (offered): `glm-asr-2512` (clips up to 30 s) | same base: `glm-tts`; voices tongtong, chuichui, xiaochen, jam, kazi, douji, luodo | same base: `glm-image`, `cogview-4-250304`, `cogview-4`, `cogview-3-flash`; URLs only | https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E8%AF%AD%E9%9F%B3%E8%BD%AC%E6%96%87%E6%9C%AC, https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E6%96%87%E6%9C%AC%E8%BD%AC%E8%AF%AD%E9%9F%B3, https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%9B%BE%E5%83%8F%E7%94%9F%E6%88%90 |
| `zai` | on `https://api.z.ai/api/paas/v4` (offered): `glm-asr-2512` | no | same base: `glm-image`; URLs only | https://docs.z.ai/api-reference/audio/audio-transcriptions, https://docs.z.ai/api-reference/image/generate-image |
| `minimax` | not forwarded (`/v1/speech_to_text`, its own shape): served by the speech layer's [`minimax` kind](speech.md#kinds) with this provider's key and host, `asr-1.0` | not forwarded (`t2a_v2`, hex audio in JSON): served by the same kind, `speech-2.8-turbo`, `speech-2.8-hd`, `speech-2.6-*`, `speech-02-*`, `speech-01-*`; voices offered from the system voices both sites list (English_Graceful_Lady, Chinese (Mandarin)_News_Anchor, …), any other id typed | on `https://api.minimax.io/v1` (international) or `https://api.minimaxi.com/v1` (China, the host of its messages base), offered: `MiniMax-H3-Image`, `MiniMax-H3-Image-Highspeed`; `b64_json` | https://platform.minimax.io/docs/api-reference/image-generation-h3-generations.md, https://platform.minimax.io/docs/api-reference/speech-to-text.md, https://platform.minimax.io/docs/api-reference/speech-t2a-http.md, https://platform.minimax.io/docs/faq/system-voice-id.md |
| `ark` | no: speech is on openspeech.bytedance.com | no: likewise | on `https://ark.cn-beijing.volces.com/api/v3` (offered): `doubao-seedream-5-5-261028`, `doubao-seedream-5-0-pro-260628`, `doubao-seedream-5-0-flash-260915`, `doubao-seedream-4-0-260415` (the dated Model IDs of https://www.volcengine.com/docs/82379/1330310); `b64_json` | https://docs.volcengine.com/docs/82379/1541523 |
| `ark-plan` | no | no | on `https://ark.cn-beijing.volces.com/api/plan/v3` (offered): `doubao-seedream-5.5`, `doubao-seedream-5.0-pro`, `doubao-seedream-5.0-flash`, with the Agent Plan key | https://docs.volcengine.com/docs/ark/agent-plan-personal-visual-models?lang=zh |
| `ark-coding` | no | no | no: a Coding Plan key is for coding tools only | https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-claude-code?lang=zh |
| `deepseek` | no: `/v1/tools/asr` | no: `/v1/tools/tts` | no | https://api-docs.deepseek.com |
| `dashscope` | no: through chat completions | no: its own API | no: its own API | https://help.aliyun.com/zh/model-studio/ |
| `anthropic`, `kimi` | no | no | no | |

**Offered, not added.** `openai`, `groq` and `openrouter` carry their `openai` base in the preset. For Zhipu, Z.ai, MiniMax and the two Ark presets the base above is not added by the preset: their docs do not say that the key for the Anthropic-compatible base works on it too, and for GLM's Coding Plan they say it does not (https://docs.z.ai/devpack/faq). Settings → Model gateway shows it on the provider as **Use …**, with that caveat and the vendor's page, and the provider's **Test** says whether the key works there. On a vendor with two sites the offer follows the site picked ([below](#china-and-international-sites)); where the vendor documents the base on one site only, the page says the other site's key will not work there. The list is `OPENAI_OFFERS` in `kinds.ts`.

**Not verified:** whether one key works on both bases for a Zhipu, Z.ai or MiniMax pay-as-you-go account; OpenRouter's `/images/generations` as an alias; whether the Agent Plan's pictures answer `b64_json` (a URL answer is fetched under the rule in [Images](#images)).

#### China and international sites

MiniMax, Kimi and DashScope each run a China site and an international site, and an account (with its key) works on one of them only: a key made on platform.minimaxi.com gets `401 invalid api key` at `api.minimax.io`. Settings → Model gateway shows a **Site** switch (International / China) for these presets when adding or editing a provider. Picking the preset's own site leaves the base alone; picking the other writes its base as the provider's `messages` override, so `gateway.yaml` stays `preset:` plus a base. Z.ai and Zhipu are the same pair, kept as two presets.

| preset | international | China |
| --- | --- | --- |
| `minimax` | `https://api.minimax.io/anthropic` (the preset's) | `https://api.minimaxi.com/anthropic` |
| `kimi` | `https://api.moonshot.ai/anthropic` (the preset's) | `https://api.moonshot.cn/anthropic` |
| `dashscope` | `https://dashscope-intl.aliyuncs.com/apps/anthropic` | `https://dashscope.aliyuncs.com/apps/anthropic` (the preset's) |

Each base answered an unauthenticated Messages call with 401 or 403 on 2026-11-24. The list is `GATEWAY_SITES` in `src/space/gateway/config.ts`.

## Prices

What a call through the built-in gateway costs is worked out by the gateway itself, per answer: the tokens the vendor's `usage` reported, and for pictures their number, at the price of the model that answered, at that provider. A run's answers are summed in its [trace](#trace-not-a-second-ledger) (`costUsd`), and the model service (a call that names a gateway model) and the `claude-code` runtime put that figure on the ledger row, for text and for [pictures](#images). An answer from a model without a price makes the whole run unpriced (the trace lists it under `unpriced`), so the row has no cost rather than a low one. A price is one provider's tariff for one model. It comes from the price module ([prices.md](prices.md#the-order)), in this order:

1. `<workspace>/gateway-prices.yaml`, the owner's price for `provider/model`;
2. the same file's `provider/*`, for every model of that provider (a relay's discount, a plan);
3. ai-space's price catalogue ([prices.md](prices.md#the-catalogue), fetched daily): [Model Watch](#from-model-watch)'s copy of the vendor's own pricing page for this provider's site, then the vendor's list price when the provider is that vendor's own host (`api.openai.com`, `api.anthropic.com`, `api.deepseek.com`, `api.minimax.io`);
4. [models.dev](https://models.dev)'s catalogue, for the models.dev provider that matches the provider: by preset and [site](#china-and-international-sites) (`minimax` → `minimax` or `minimax-cn`, `kimi` → `moonshotai` or `moonshotai-cn`, `dashscope` → `alibaba` or `alibaba-cn`, `zhipu` → `zhipuai`, `zai`, `deepseek`, `anthropic`, `openai`, `groq`), or, for a provider written out with its URL, the one models.dev lists at that host when exactly one does. The model id is matched exactly, then ignoring case; a variant is never priced from a similar name.

```yaml
# gateway-prices.yaml: input, output[, cache read, cache write], USD per million tokens
deepseek/deepseek-v4-pro: [1.32, 3.96, 0.044, 1.32]
relay/*: [0.5, 2]                          # every model of provider "relay"
# or a mapping, for what is not priced by the token (USD)
ark/doubao-seedream-5: { perImage: 0.03 }  # per picture made
openai/whisper-1: { perMinute: 0.006 }     # per minute of audio transcribed
openai/tts-1: { perMillionChars: 15 }      # per million characters spoken
openai/gpt-image-2: { input: 5, output: 40 }
```

A mapping takes `input`, `output` (together), `cacheRead`, `cacheWrite`, `perImage`, `perMinute` and `perMillionChars`. A unit price takes over from the tokens of an answer that has that unit: a picture answer with a `perImage` price costs that per picture; without one it is priced by the tokens it reported (OpenAI's GPT image models report them), and one that reported none is unpriced. models.dev has no prices for pictures or speech; they come from the file. A missing cache price is the input price. models.dev's long-context tiers apply: once a call's prompt (input, cache reads and writes) is over a tier's size, the whole call is at that tier's prices. The file is its own, not a key of `gateway.yaml`, whose parser refuses unknown keys, so an older ai-space keeps its gateway on a rollback. It is looked at every minute and before each call, and re-read when it changed; a file that does not parse keeps the prices read before, and Settings shows why. models.dev is fetched at boot when the cached copy (`run/models-dev-prices.json`, only the prices) is missing or a day old, and once a day after; a failed fetch keeps the copy. The catalogue is fetched the same way ([prices.md](prices.md#the-catalogue)). Settings → Model gateway lists each provider's models, and the other models the file prices for it, with their price and source, and names the ones without a price.

**Speech** through the gateway ([Speech](#speech)) is priced the same way: the model that answered, its `perMinute` or `perMillionChars`, else the tokens the transcription reported. A `price:` on the speech provider in providers.yaml still wins, and OpenAI's list prices ([speech.md](speech.md#prices)) still apply when the gateway has no price and the provider is OpenAI's own host.

### From Model Watch

Model Watch (the `model-watch` app, on the owner's Mac) reads the vendors' pricing pages every day. Its prices are part of ai-space's price catalogue as `src/space/prices/tables/model-watch.json`: each page with its URL, host, currencies and check time, and each row as printed (model id and name, variant, currency, unit, input, cached input and output, the printed text), plus when the file was synced. ai-space never asks Model Watch at run time, on this machine or a peer; a machine prices from the catalogue it fetched daily, or the copy of the version it runs ([prices.md](prices.md#the-catalogue)).

To publish new prices, on the machine that runs Model Watch:

```sh
bun run sync-prices            # reads ~/.ai-space/data/model-watch/main.db read-only
bun run sync-prices path/to/main.db
```

The script (`scripts/sync-model-watch-prices.ts`) needs no running app. It writes the rows of enabled pages that are still on their page, ordered by page and row key, one row per line, so the diff shows only what changed; it prints the rows added, removed and changed, and leaves the file untouched when nothing did. Commit the file in a pull request; merged, the catalogue is published and every Space prices from it within a day ([prices.md](prices.md#model-watch) has the proposed daily job and its guard).

- **Which page prices which provider**, by the page's host and the provider's base (`MODEL_WATCH_SITES`): `platform.minimax.cn` prices MiniMax's China bases (`api.minimax.cn`, `api.minimaxi.com`), never `api.minimax.io`; `docs.bigmodel.cn` the `zhipu` preset, not `zai`; `platform.kimi.com` Kimi's China base `api.moonshot.cn`; Volcengine's pay-as-you-go page the `ark` preset (`/api/compatible` and `/api/v3`), not the Coding Plan or the Agent Plan, which are subscriptions and stay unpriced unless gateway-prices.yaml prices them; `api-docs.deepseek.com` DeepSeek. OpenAI's, Anthropic's and Gemini's pages are left to models.dev.
- **Which row is which model**: the same id in any case, else the one whose id, then whose name, is the same once both drop case, a trailing date (`-261028`) and everything but letters and digits (Ark's `正式版` reads as `-ga`). When two models of a page come out alike, neither is used: a price is never taken from another model.
- **Variants**: the default condition (`非音频`, `文本输入`, `单图生成`, `高峰时段`) is the price; the other conditions (`音频`, `视频`, `图片输入`, `图层拆分`, `空闲时段`) are left out; an input-length band from 0 is the base and a higher band a long-context `tiers` entry; the smallest picture-size band (`P ≤ …`) is the price of a picture and the larger bands are left out; a discount past a size is ignored. Any other variant (an output-length band, for one) prices nothing, so that model falls through to models.dev.
- **Units**: `1M tokens` gives input, output and cache read; `image` gives `perImage` (the output side); `minute` and `hour` give `perMinute`; `10K characters` and `1M characters` give `perMillionChars`. Rows per second, video, 3D file, request, song or voice are not used and are listed under the providers in Settings → Model gateway.
- **Currency**: the ledger is USD. A USD page is used as is. A CNY page is converted at `SPACE_GATEWAY_USD_PER_CNY` (USD for one CNY, such as `0.14`), set in the workspace `.env` or the service environment; ai-space never guesses a rate. Without it a model that models.dev prices in USD keeps that price; one only Model Watch prices is shown in Settings in CNY, marked as waiting for a rate, and its calls stay unpriced.

Settings → Model gateway says where each price came from (the source, and for Model Watch when its page was read), what a converted price was on the page, when the file was synced, and the rate. The Usage page shows a sum that left out unpriced gateway calls as "+ n unpriced", and one of only those as "unpriced", never as $0.

### Earlier calls follow the prices

The ledger keeps each gateway call's answers (`price_basis` on `model_calls` and `speech_calls`: per answer the `provider/model` that answered, its tokens, pictures, seconds and characters; no content). When a price changes (the file is edited, the catalogue comes back different, Settings changes `gateway.yaml`) and at every boot, ai-space costs those rows again at the prices then in force, so the usage page's totals, its history and a row's cost all follow; a row that was unpriced becomes priced once its model has a price. The costs are worked out again when a price changes, not on every read. A row whose answers name a provider no longer in `gateway.yaml` keeps its cost: today's prices cannot speak for it. A call with more than 5000 answers keeps its cost and no answers. A gateway row is never filled in by the GPT list-price estimate ([model.md](model.md#gpt-cost-estimates)): its cost is the gateway's or none.

Not done: a peer's calls are re-priced by the peer, at its own prices; live dictation does not go through the gateway and is not priced here.

## Routes

Under `/api/model-gateway`, which is the base a child process gets. Claude Code appends `/v1/messages?beta=true`; the query string is passed on.

| route | forwards to | notes |
| --- | --- | --- |
| `POST /api/model-gateway/v1/messages` | `{messages}/v1/messages` | JSON or SSE back as the provider sent it; usage read from `message_start` and `message_delta` on the side |
| `POST /api/model-gateway/v1/messages/count_tokens` | `{messages}/v1/messages/count_tokens` | a provider without it answers its own error, unchanged |
| `GET /api/model-gateway/v1/models` | (answered here) | `{ object: "list", data: [...] }`: groups first (`kind: "group"`, `members`), then each provider's listed models and group members as `provider/model`. |
| `POST /api/model-gateway/v1/audio/speech` | `{openai}/audio/speech` | JSON body as sent; the audio comes back unchanged |
| `POST /api/model-gateway/v1/audio/transcriptions` | `{openai}/audio/transcriptions` | multipart as sent, only `model` rewritten |
| `POST /api/model-gateway/v1/images/generations` | `{openai}/images/generations` | OpenAI Images |
| `POST /api/model-gateway/v1/images/edits` | `{openai}/images/edits` | multipart (`image[]`) or JSON, as sent |
| `POST /api/model-gateway/v1/responses` | `{openai}/responses` | OpenAI Responses, JSON as sent with only `model` rewritten; usage read from the answer or the stream's last event |
| `POST /api/model-gateway/v1/chat/completions` | `{openai}/chat/completions` | OpenAI Chat Completions, JSON as sent with only `model` rewritten; usage read from `prompt_tokens` and `completion_tokens`, with what came from the cache (`prompt_tokens_details.cached_tokens`, DeepSeek's `prompt_cache_hit_tokens`) taken off the input and counted as cache reads; of a stream, from its last chunk. For a vendor with no Messages base whose chat model takes pictures and tools, such as Live Desk's Operator ([livedesk.md](livedesk.md#the-operator)) on Gemini |

The gateway's own errors use the caller's protocol: `{ type: "error", error: { type, message } }` on the Messages routes, `{ error: { message, type } }` on the others. An unknown model is a 400. A provider that is off is a 503. A provider that lacks the needed base is a 400 naming it. The answer carries `x-space-gateway-served: provider/model`.

## Who may call it

Apps do not call the model gateway's routes. They use `/api/model/*` and `/api/speech/*`, naming a gateway model where they want one, and those services call the gateway, keep the ledgers and enforce the app's settings. This is the app spec's rule: declare, do not integrate.

The routes have the policy `self` ([auth.md](auth.md#access-policy)): they check their own credential, whatever `SPACE_AUTH` is.

- **A token ai-space issued.** The form is `sgw-<run>.<mac>`. The run id is random per process or call. The mac is an HMAC of the run id under a secret made at each boot, so no token is stored and every token dies with the process that issued it. Tokens are issued only to the Claude Code processes ai-space starts for a `gateway: space` runtime and to its own callers, one per call: the model service's call to a gateway model, the speech adapter, the Settings tests and a deprecated `anthropic-api` runtime. The token is accepted as `Authorization: Bearer` or `x-api-key`. The operator token, a session, an app's `SPACE_APP_TOKEN` and a consumer key are all refused with a 401.
- **From loopback, directly.** The peer address must be a loopback address, and a request that carries `X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP` or `X-Real-IP` is refused with a 403. Such a request came through the router or a tunnel, whose requests also arrive from loopback. A space bound by `SPACE_HOST` to one non-loopback address has no built-in gateway; the boot log says so.

A token stays valid after its process ended, until ai-space restarts: nothing is stored that could end it sooner.

A Claude Code process holds its token in its environment and its [settings file](#claude-code-gateway), never in its arguments, so commands that process runs (its Bash tool) can read it, as they can read any variable ai-space gives an agent run. What they send is traced under that run.

## Failover

- Only within a group, walking its members in order. A direct `provider/model` never moves.
- Only before the first byte of the answer is sent back. A failure in the middle of a stream ends that stream. A stream that only goes silent does not end by the Server's own limit for idle connections (255 s): a model may think that long without a ping. It ends when the caller gives up, or when the provider has sent nothing for as long as Bun's `fetch` waits (6 minutes, measured with Bun 1.4.5).
- Only for the failure kinds in `REST_KINDS` (`credit`, `quota`, `rate`, `transport`), classified by `classifyFailure` (`src/space/model/failure.ts`) from `API <status>: <the vendor's message>`. A refused `Retry-After` is read as there (`(retry after 30s)`). An unreachable provider is a transport failure. Any other refusal, a 400 about the request say, goes back to the caller as the provider wrote it.
- A provider that failed for one of those kinds rests, for as long as `restFor` says (the times in [model-machines.md](model-machines.md#status), or what the error named). While it rests it goes after the others in every group, never dropped. A success ends its rest. Rests live in memory.
- When every member has failed, the last refusal goes back unchanged. One exception: a 401 to Claude Code (its `user-agent` says so) goes back as a 400 that names the model and says the provider refused its key. Claude Code takes a 401 for its own sign-in, asks again for about three minutes and then says "Please run /login". A 429 of a balance or an allowance that is used up (`credit` or `quota`, not back within three minutes) goes back to it as a 400 too, with the provider's words, for the same three minutes; a short rate limit stays a 429.
- **One conversation, one vendor.** Within a run token, a group keeps the member that first answered it, and that member is tried first afterwards. A request whose messages carry `thinking` or `redacted_thinking` blocks goes to that member only and never fails over, since another vendor would refuse a thinking block whose signature it did not make. Without such blocks the run may move on when its member fails.

## Trace, not a second ledger

The gateway stores no prompt or reply content. Per run token it keeps how many requests it forwarded, every `provider/model` it tried, the last one that answered (`served`), the token counts the answers reported (summed), and the last error. The trace is held in memory, at most 2,000 runs (oldest dropped first) and none older than a day. The model service and the speech service stay the owners of the ledgers.

- A `claude-code` runtime with `gateway: space` reads its run's trace after an answer and sets the outcome's `served`. The call's [trace](model.md#trace) then names what answered, which a call through Claude Code could not do before. The CLI's own cost figure is dropped: it prices another vendor's model at Claude's list prices. Its token counts are kept, and the cost is the gateway's own, at the price of each model that answered ([Prices](#prices)).
- A call that names a gateway model does the same per call: its row (`backend: gateway`, no `runtime`) keeps the model asked for, `served` in its trace and the gateway's cost. For pictures, what served is also named in the call's `text`. A deprecated `anthropic-api` runtime with `gateway: space` does the same.

## In a conversation

The model menu under a message box has two parts: **Subscriptions**, what the agent CLIs answer with on an account they are signed in to, and **API**, the gateway's models ([unified-shell.md](unified-shell.md)). The API part has every text model in `models:` of a provider that is on and has a `messages` or an `openai` base, once for each provider, named as the vendor names it, with the vendor beside it. A model that does not speak Messages runs on [the Space harness](harness.md#openais-apis) whichever harness is chosen, and is greyed in a conversation that runs in Claude Code. Pictures and speech are not there, and neither are the gateway's groups. The vendor is the preset's name, with its plan when two providers share it, else the provider's own name (`vendorNames` in `gateway/vendors.ts`).

- **Nothing is configured for it.** The registry derives two runtimes from what `gateway.yaml` has now (`runtimes/gateway-models.ts`), one for each harness that can run these models; a pick is `<runtime>/<provider>/<model>`. A provider or model that is added, turned off or removed is there or gone the next time the menu opens, without a restart. The derived runtimes are in no list of runtimes: Settings, an app's model, model calls, the probes, Model Watch and what a peer may run do not see them, and they hold conversations only. Neither is ever a default; what an app or an agent declares stands.
- **Two harnesses run them**, and the person chooses one for all of them in the heading of the API part. Tools, approvals, permission modes, added messages and resume are the chosen harness's.
  - `space_harness`, [ai-space's own](harness.md): part of every Space, so a key is all a conversation needs.
  - `model_gateway`, Claude Code through the gateway as under [Runtimes](#claude-code-gateway). It is the machine's configured Claude Code, else the one found there; it need not be signed in. Where there is none it is shown with a button that installs it, and can be chosen once it is there (`missing` in `GET /api/agents`).
  - Until the person chooses, it is Claude Code where that is installed, else ai-space's own. The browser keeps the choice for the next conversations. A begun conversation stays on its harness, since each keeps its own record of it.
  - A `space-harness` or a `claude-code` with `gateway: space` in `runtimes.yaml` is one of the two as well (`runs` names them): its tiers are not listed beside the same models.
- **The picked model answers, and only that one.** In either harness every alias and the small fast model stand for the picked model in that process, so its background calls and subagents go to the same provider, never to another or to a dearer model.
- **In a begun conversation** another of the gateway's models may take over from the next message; a runtime's model needs a new conversation, as between any two runtimes.
- **A provider that refused its key** (HTTP 401 to a request or to Settings' **Test**) is remembered until it takes one or the key changes: `refused` (when) and `refusedAt` (which of its addresses) in `GET /api/model/gateway`, "Key refused" in Settings, and its models greyed in the menu where it is the Messages address, the one conversations use. A 401 marks only the address that gave it and only the key it was sent with, so a late answer to a replaced key says nothing of the new one; a 402 or a 429 shows that the key was taken. It is not a rest, since waiting does not end it. The mark is not kept over a restart.
- **A model that is gone** is still named in the box, marked "not available". A message is then refused with the reason, nothing answers in its place, and the person picks another. What was said stays readable.
- **On a connected machine** the list is that machine's (its agents carry it, `gateway` in `GET /api/agents`), and its own gateway answers.
- **Cost.** Claude Code prices every model at Claude's list prices, so its `total_cost_usd` is not passed on; a turn's `result` line says what the gateway's trace grew by (`turn_cost_usd`), or nothing when an answer had no price. The same goes for a runtime with `gateway: space`.

## Runtimes

### Claude Code: `gateway:`

```yaml
runtimes:
  glm:
    kind: claude-code
    gateway: space                 # space (built in), or another gateway's address
    models:                        # the gateway's ids: provider/model, or a group
      basic: fast
      intermediate: zhipu/glm-4.6
```

- `gateway: space`: each process gets `ANTHROPIC_BASE_URL` set to the built-in gateway's loopback address and `ANTHROPIC_AUTH_TOKEN` set to a token issued for that process. It also gets each tier's pin behind Claude Code's alias for it, the basic pin as `ANTHROPIC_SMALL_FAST_MODEL`, and `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`. The same variables go as `--settings <file>`, which Claude Code ranks above the user's settings file. It is a file and not an argument because arguments are readable by every user of the machine (`ps`): `run/claude-settings/<random>.json` in the workspace, mode 0600, one per process, removed when the process ends and, after a crash, at the next boot. `ANTHROPIC_API_KEY` is left out of the process. Each tier is the runtime's own pin, else the gateway's [tier](#tiers). The gateway knows no Claude alias, so a tier with neither takes the nearest of those, a lower one first, and the CLI's background calls on `haiku` still name a model the gateway can route. A live chat's process is matched without its token, so a conversation keeps its process, and with it its run token and its vendor.
- `gateway: <url>`: another gateway at that address ([Other gateways](#other-gateways)).
- `ssh:` is refused, and so is a `machines:` fallback entry on such a runtime: the gateway is on this machine's loopback.
- Status: a `gateway: space` runtime counts as signed in while the built-in gateway can answer: a `gateway.yaml` that loaded, at least one provider on, ai-space listening on loopback.

### The Messages API: `anthropic-api` with `gateway: space` (deprecated)

Deprecated: an app names a gateway model instead, and the call goes to the gateway with no runtime ([model.md](model.md#models)). Such a runtime in `runtimes.yaml` still loads and answers as described here, but Settings no longer adds one or lists it under the runtimes through the gateway. Nothing in ai-space depends on one.

```yaml
runtimes:
  gw:
    kind: anthropic-api
    gateway: space                 # no apiKeyEnv, no url: the gateway issues a token per call
    models:                        # optional: over the gateway's tiers (above)
      basic: fast
```

Answers go to the built-in gateway's `/v1/messages` with a token issued for the call, and `served` comes from that token's trace. A literal `url:` pointing at the gateway would need the port and a token, and only ai-space can issue one, so the runtime names the gateway instead. The runtime takes images (`CompleteInput.files`) as base64 image blocks, as every `anthropic-api` runtime now does, and still refuses tools.

### Images

A picture call to `POST /api/model/image` that names a picture model of the gateway (`oa/gpt-image-1`, or a group with one) goes to the gateway directly, with no runtime ([model.md](model.md#models)); the route's contract, its model resolution and `model.tags.image` do not change. (A deprecated `anthropic-api` runtime with `gateway: space` also has the `image` operation when a provider is on and has an `openai` base, and sends the `provider/model` it is given.) Without input images it calls `images/generations`. With them it calls `images/edits`, multipart, with one `image[]` per input image. The system text goes before the prompt. Up to four pictures are taken from the answer. `response_format: b64_json` is sent to every model except OpenAI's GPT image models, which always answer base64 and refuse the parameter (OpenAI's [Images reference](https://developers.openai.com/api/reference/resources/images)).

**A picture answered as a URL.** Some vendors answer only with a link (Zhipu's and Z.ai's CogView and GLM-Image). ai-space then fetches it, and only under these rules, each enforced in `src/space/model/vendor-image.ts` and tested in `vendor-image.test.ts`:

- The URL comes from the vendor's answer to a picture request ai-space made through the built-in gateway (`gatewayImage` in `src/space/runtimes/anthropic-api.ts`, used by the direct gateway call, the deprecated runtime and the Settings test). No route takes an image URL from a caller; `/api/model/image` still carries its input images as base64 only.
- `https` on port 443, with no credentials in the URL.
- Every address the host resolves to is public. One loopback, private, link-local (the cloud metadata address `169.254.169.254` and `fd00:ec2::254` among them), carrier-grade NAT, test-net, multicast or reserved address anywhere in the answer refuses the URL, and an IPv4 address inside IPv6 (mapped, NAT64, 6to4) is checked as IPv4 (`isPublicAddress`).
- The connection goes to the address that was checked, with the host name kept for TLS (SNI and the certificate check) and `Host`, so a second DNS answer cannot move it elsewhere.
- A redirect is refused, not followed.
- At most 20 MB (the declared length and the bytes read) within 30 s.
- The bytes must sniff as png, jpeg, gif or webp (`sniffImage` in `model/images.ts`).
- No header of the gateway request is sent with it.

A refused URL fails the call with the reason. `/images/edits` is unchanged.

Which vendors accept the OpenAI Images shape as is was checked on 2026-11-23. OpenAI accepts both endpoints. Together's generations ask for `response_format: base64`, not `b64_json`. Zhipu's and Z.ai's CogView generations answer with URLs only (fetched as above). DashScope's compatible mode gives `b64_json` for two Qwen image models only and has no `/images/edits`. xAI's edits take JSON, not multipart. So OpenAI is the one vendor known to work for both operations here. Others may work for generations once the answer shape fits, and none of the others accepts OpenAI's multipart edits. The pictures' cost is the gateway's ([Prices](#prices)): per picture when the model has a `perImage` price, else the tokens the answer reported.

## Speech

The speech contract does not change ([speech.md](speech.md)). An `openai-compatible` speech provider can point at the built-in gateway instead of a vendor, so the key is configured once:

```yaml
# providers.yaml
speech:
  providers:
    cloud:
      kind: openai-compatible
      gateway: space
      provider: openai            # a provider of gateway.yaml with an openai base
      asrModel: gpt-4o-transcribe # the provider's own names; sent as openai/gpt-4o-transcribe
      voice: alloy
```

A vendor whose speech is not OpenAI's shape gets a speech kind of its own instead, because the gateway forwards without translating: today `minimax` (`kind: minimax`, `gateway: space`, `provider: <a minimax provider>`), which reads that provider's key and host (either base will do: no `openai` base is needed) when a call is made and calls MiniMax directly with MiniMax's own model ids ([speech.md](speech.md#kinds)). What a provider serves for speech counts these (`servesOf`, `NATIVE_SPEECH` in `kinds.ts`); the gateway's own speech model lists do not, since it forwards none of them (`forwardsOf`).

With `gateway:` the provider takes no `url`, `apiKeyEnv` or `selfHosted`. Each call carries a token issued for it, and the address is read when the call is made. A provider that names a `gateway.yaml` provider that is missing, has no `openai` base or is off is turned off at boot with the reason, as one with a missing key is. OpenAI's list prices apply when the gateway provider's `openai` base is OpenAI's own host. Live dictation (`WS /api/speech/live`) does not go through a model gateway. A provider with `gateway:` is a cloud provider (it takes no `selfHosted`), so an app with `speech.local-only: true` never reaches it ([speech.md](speech.md#privacy)). Settings → Model gateway's [Speech group](#speech-group) writes such providers for you.

## Realtime

A realtime model (Live Desk, [livedesk.md](livedesk.md)) is a session on a standing WebSocket, not a request: audio and pictures go up as they come and speech comes back while the session lasts. The gateway does not forward it. It holds the provider and its key, and hands a caller inside the Server what it needs to open the vendor's socket itself; the key never reaches the client, a page or the log.

```yaml
providers:
  gem:
    preset: gemini                # realtime: the Live API's socket
    apiKeyEnv: GEMINI_API_KEY
    models: [gemini-4-live, gemini-3.1-flash-live-preview, gemini-3.5-flash-lite]   # documented live ids: realtime by rule; the rest text (chat on the openai base)
  mine:
    realtime: wss://live.example.com/ws   # a socket of its own, spoken as Gemini Live
    apiKeyEnv: MINE_LIVE_KEY
    models: [my-live]
    kinds: { my-live: realtime }  # an id no rule covers is text until said otherwise
```

- `realtime:` is a third kind of base, beside `messages` and `openai`: a `wss://` (or, for a local stand-in, `ws://`) URL without a query, fragment or credentials. A provider may have only it.
- The models of kind `realtime` the `gemini` preset knows are the Live API's (`DOCUMENTED_KINDS` in `kinds.ts`, from its capabilities table on 2026-12-15): `gemini-4-live`, `gemini-3.8-live`, `gemini-3.8-live-extended-thinking`, `gemini-3.1-flash-live-preview`, `gemini-2.5-flash-native-audio-preview-12-2025`. Any other needs `kinds:`.
- The key travels as the protocol says (`REALTIME_AUTH` in `config.ts`). For Gemini Live it is the `x-goog-api-key` header, as Google's SDKs send it; Google's page shows `?key=` in the URL, which would put the key into every line that names the address.
- Only Gemini Live's protocol is built, so a `realtime:` base without a preset is taken as Gemini Live.
- `ModelGateway.realtime(id)` gives `{ id, provider, model, protocol, url, headers }` for `provider/model` or a group (its first member that is on, has a socket and is of kind realtime; a resting one last). It does not need the gateway to listen on loopback. `realtimeModels()` lists the realtime models of providers that are on, in file order: Live Desk takes the first when `SPACE_LIVEDESK_MODEL` is empty (`resolveRealtime` in `src/space/livedesk/model.ts`). `realtimeFailed(provider, message)` rests a provider after a credit, quota, rate or transport failure, as a forwarded request would. Once a socket is open there is no failover.
- `GET /v1/models` lists them with `kind: "realtime"` and `bases: ["realtime"]`, and the view's `realtimeModels` carries them. They are not in `serves` (`forwardsOf`), which counts what the gateway forwards.
- Settings → Model gateway does not offer the kind yet: write it in `gateway.yaml` by hand. An edit in Settings keeps the preset's socket and a hand-written `realtime:` line.
- The session's cost is not in the gateway's trace: Live Desk writes its own ledger row ([model.md](model.md#ledger-row)) from the usage the adapter reports, at `price(served)`.

## Settings

Settings → Model gateway is a section of its own, apart from Models: the gateway holds model vendors, whose models apps call by name; an AI runtime (Claude Code, Codex) is an agent CLI on a machine and is set up in Settings → Models, which the first lines say with a link. Settings → Models names, under its table, the runtimes whose tiers come from a model gateway, with a button that opens this section.

The page is read as lines first: each says what it is and how it stands (`2 models`, `gpu → oa`, or what is wrong), and opens in place (`Fold.tsx`) to what changes it. When the gateway cannot exist on this space (`SPACE_HOST` is not a loopback address, [Who may call it](#who-may-call-it)), or does not answer though it has providers, the page says so above them; when all is well it says nothing. Three parts:

- **Providers**: a line each, with its number of models, or that it is off or resting and why. One without a `messages` base says on its line that it is not for conversations and, opened, what it is for and that conversations need a Messages base; when its OpenAI-style base is on the host of a preset's `messages` base, **Use …** fills that one in (not where a host has several, as Volcengine Ark's). Opened: its key (set, by the page or by hand in `.env`, or set by the environment, with at most its last four characters; [Keys](#keys)), its models with the kind of those that are not text, and **Test**, **Models and addresses**, **Replace key**, **Turn off**/**Turn on** and **Remove**; under **Details**, its bases, what it serves (text, speech to text, text to speech, pictures, each with the reason when it cannot; [Kinds](#kinds)) and its models' prices.
- **Add a provider** (open by itself when there is none): the vendors of the [presets](#presets) as buttons, then the picked one's key, and its site where it has two ([Presets](#presets)). That is all most need. **More options** holds the name, another address for a base, the models (a preset's documented ids are ticked) and, for a vendor whose speech or picture base is [offered, not added](#speech-and-pictures), **Use …**, which fills the OpenAI-style base. **Custom address** shows everything at once: a name, a messages and/or OpenAI-style base, the key header and an optional key (a local server needs none). A vendor or an address without a `messages` base is said to be not for conversations before it is added, with the same **Use …**, and again after. **Add** writes the provider and the gateway uses it at once: the first provider creates `gateway.yaml`. The new line opens by itself; one that has no models yet opens at choosing them, with the vendor's list read.
- **Choosing models**: the vendor's list, where it documents one ([Model lists](#model-lists)), with a tick box each, and on each ticked one a chip with its [kind](#kinds) that one click changes; ids can be typed by hand; **Refresh** reads the list again.
- **Speech and pictures**: what answers each ([Speech](#speech-group), [Pictures](#image-group)).
- **Advanced**, once there is a provider: **Fallback groups** (each group with its members in order, **↑ ↓** to reorder, **✕** to drop a member, a picker to add one, a field for a new group, and **Save**; a group a tier names cannot be removed here); **Claude Code on these models** (the Claude Code runtimes with `gateway: space`, a button that adds one when `claude` is installed here and none is there yet, and the four text tiers it uses, picked from the gateway's text models and their groups; a value can be typed by hand, and a saved one the gateway does not list now stays selected with a warning); **Prices** (where they come from, and that a CNY rate is needed when a provider here is priced in CNY and none is set; [Prices](#prices)). The path of `gateway.yaml` stands under them.

The runtime added there is written to `runtimes.yaml` the same comment-keeping way, named `gateway` (then `-2`, …), and answers at once: no restart. Apps need none to call the gateway's models. No API runtime is offered or listed (a deprecated one still loads; [above](#the-messages-api-anthropic-api-with-gateway-space-deprecated)).

**Test** sends one minimal request per base and shows each one's result, the vendor's error text when it failed, and the time it took. On `messages` it is `POST /v1/messages` with `max_tokens: 1` and a one-word prompt, to the first model the provider lists (a few tokens are billed). On `openai` it reads the model list, which is free; it never makes a picture or speech. It runs only when clicked.

**Remove** says which groups and tiers name the provider. Its members leave those groups, a group left empty goes, and the tiers naming it or an emptied group are cleared. It asks whether to delete the stored key: ticked by default only for a key this page wrote; a key set by the environment is never touched.

Every change edits the text of `gateway.yaml` rather than re-serializing it: comments and order elsewhere stay, an entry keeps its place, a line whose value is unchanged keeps its trailing comment, a comment on a line of its own inside a provider or `groups:` stays above the key it stood over (one inside a list written over several lines goes above that list's key, and a key the edit takes out takes its comments along), and a new block goes at the end (groups after providers). The result must parse back with the change asked and everything else unchanged, or nothing is written. A file the page cannot edit this way (a flow-style `providers:` or `groups:` on one line, a provider written as a flow mapping) is shown as it is, read-only, with the reason. A file that does not load is shown the same way, read-only with its error, until it is fixed by hand. The gateway reads the file again after each save.

### Speech group

A line for speech to text as the person speaks, one for speech to text of recordings and one for text to speech, each naming what answers it now, first to last; opened, the order. It shows every provider that answers speech for apps ([speech.md](speech.md)): the gateway's that can transcribe or speak ([Kinds](#kinds)), and every other provider of `providers.yaml` (a voice-studio, a speech server, a hand-written `openai-compatible`, a reserved `dashscope`), called custom here.

- **In an order**: the first answers and the rest are tried after it (`default` and `fallback` in the file). **↑ ↓** reorder (when there are two or more), **✕** takes one out, **Add a fallback…** appends one that can take the role, and **Test** tries it. A gateway provider comes with its model (its speech models of that kind) and, for text to speech, a default voice (the vendor's documented voices, or typed; for a vendor with many and cloned voices, MiniMax, a documented one picked or any id typed). A custom provider says where it is: for voice-studio this machine, a peer, or not found, as the speech service's status locates it; for a speech server the host of its address ([speech.md](speech.md#speech-server)); it can be moved or taken out, and its definition is never rewritten. When the first of an order is off or not found, its line is marked.
- **With no provider at all** a line says nothing answers yet and links to **Add a provider that can**.
- **Without `providers.yaml`** the space runs the built-in default (voice-studio), unchanged. The page lists it, as custom and first, only when it is really there: the app installed here or its capability on a peer (`SpeechService.cells`, the same state Status shows; no probe). When it is not, the page names it nowhere, and no dictionary string names it either: provider names come from the configuration.
- **As you speak or recordings** is no choice of protocol: each line offers the providers that can do it, which follows from the vendor and the model (`transcribesLive` in `kinds.ts`: today the `gemini` preset with `gemini-transcribe-live-1`; a voice-studio and a speech server too). With nothing in the live line, it says that the words come when the person stops ([speech.md](speech.md#live-over-files)). It has no **Test**: dictating is one.

**Save**, **Cancel** and **After saving** are there only while the orders differ from the file; the last shows the chains the server would write. **Save** edits `<workspace>/providers.yaml` and the running speech service reloads it at once (`SpeechService.reload`); a change to `gateway.yaml` reloads it too, so a provider turned off turns its speech provider off.

**How it is written.** Each gateway provider in an order is one speech provider named `gateway-<provider>`: `kind: openai-compatible`, `gateway: space`, `provider:` and its models and voice, the shorthand of [Speech](#speech) (for a provider of the `minimax` preset, `kind: minimax` with MiniMax's own model ids and no `voices:` list; in the live order `kind: gemini` with its `model:`); out of one order, it keeps the other order's model and voice, and out of both it is removed, unless `voices:` names it. Only what changed is rewritten: saving the orders unchanged writes nothing, and an untouched `default:`, `fallback:` or provider keeps its lines. A changed `default:` or `fallback:` is written in block style, keeping the comment on its key line, with live written out (`providers.yaml` would otherwise derive it from the ASR default). With no `providers.yaml`, the file is created with the built-in voice-studio provider and defaults written out first when it is there, and without them when it is not. The result must parse back with the other providers and voices unchanged and the orders as asked, or nothing is written. A file the page cannot edit this way (a flow-style `speech:` or `providers:`) is shown read-only with the reason. The file keeps its mode.

**Test**, on click only (its tooltip says it costs): under text to speech, the provider speaks "Hello from ai-space." and the page plays it (a gateway provider with the model and voice of its place in the order, through its speech kind: MiniMax's own API for a `minimax` provider; a custom one through the running speech service as it is configured). Under speech to text, the provider hears the last sentence spoken, or the first text-to-speech provider speaks it first, and its text is shown. A vendor's error is shown with the key redacted.

### Image group

The **Pictures** line: the picture models an app can name in `POST /api/model/image` ([Images](#images)). Opened, it lists each provider with whether it can draw and why not, and its picture models, with `+ <model>` buttons for the vendor's documented ids and an **Add** field to type another on a provider that can draw. **Make a test picture** draws one small picture through the gateway (a red circle on white) with the picture model picked next to it (models of kind `image` on providers that can draw, and groups of them), shown in the page, on click only and saying it costs. There is no picture tier and no Save: an older `tiers.image` is shown with a warning that it is ignored.

### Keys

A key typed in Settings goes to the workspace `.env`, the file the space already keeps its secrets in, under a variable the page names `SPACE_GATEWAY_<NAME>_KEY` (the provider's name upper-cased, `-` as `_`), and `gateway.yaml` gets `apiKeyEnv:` with that name, never the key. This is how a hub's token is stored when a peer is adopted (`src/space/peers/adopt.ts`): the file is rewritten atomically, keeps its mode (0600 when the page creates it, as `src/space/workspace.ts` creates it), and the value is also set in the running process, so the next call uses it with no restart. Page keys sit under their own comment line at the end of `.env`; other lines are kept as they are.

- **Tried first**: a typed key is tried with the requests of **Test** (one token on `messages`, the model list on `openai`; at most 10 s each) before anything is written. A key that is answered with 401 and that no address takes is not saved (400, `code: "key-refused"`), so the key that was there stays. Where one address takes it and the other refuses it, it is saved: the answer names the one that refuses it (`refusedAt`), the page says so, and only that address is marked. A provider that cannot be reached, or fails in another way, says nothing of the key, and it is saved.
- **Write-only**: no route answers a key, and no log line, error or trace carries one. A vendor's error that echoes the key is shown with `[key]` in its place. The page shows whether a key is set, where from, and its last four characters when the key is at least 12 long.
- **From the environment**: a variable set in the real environment of the service (not only in the workspace `.env`) is shown as "set by the environment". The page does not overwrite it: **Replace key** is refused (409), and adding a provider whose page variable is set that way is refused too. Change it where it is set.
- **Hand-written variables**: a provider whose `apiKeyEnv` was written by hand keeps it. **Replace key** writes that variable in `.env`.
- **Removing**: `DELETE … ?key=delete` deletes the variable from `.env` and the process; `keep` leaves it; the default deletes only a page variable (`SPACE_GATEWAY_…`) no other provider names.
- Like every `.env` value, a key is in the service's environment, so the processes it starts inherit it, as they already inherit the other keys there.

### Model lists

Where a vendor documents a list of models, choosing models reads it with the key being added (or the provider's stored key), from the base configured (a base override is followed). Checked against each vendor's docs on 2026-11-24:

| preset | list | auth | source |
| --- | --- | --- | --- |
| `anthropic` | `GET {messages}/v1/models` | `x-api-key`, `anthropic-version` | https://platform.claude.com/docs/en/api/models-list |
| `deepseek` | `GET https://api.deepseek.com/models` (the messages base without `/anthropic`) | bearer | https://api-docs.deepseek.com/api/list-models |
| `kimi` | `GET https://api.moonshot.ai/v1/models` (likewise) | bearer | https://platform.kimi.ai/docs/api/list-models |
| `minimax` | `GET {messages}/v1/models` | `x-api-key` | https://platform.minimax.io/docs/api-reference/models/anthropic/list-models.md |
| `openai` | `GET {openai}/models` | bearer | https://developers.openai.com/api/reference/resources/models/methods/list |
| `groq` | `GET {openai}/models` | bearer | https://console.groq.com/docs/models |
| `openrouter` | `GET {openai}/models` (answers without a key too) | bearer | https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties.md |
| `ark`, `ark-coding`, `ark-plan` | none documented | | https://ark.volcengine.com/region:cn-beijing/docs/model-list |
| `zai`, `zhipu`, `dashscope` | none documented for the Anthropic-compatible base | | https://docs.z.ai/api-reference/introduction, https://docs.bigmodel.cn/cn/guide/develop/claude/introduction, https://www.alibabacloud.com/help/en/model-studio/anthropic-api-messages |

Without a list, or when reading it fails, the page offers the ids the vendor's docs name (the preset's defaults) and says why, and ids can always be typed. A custom provider is asked `GET {openai}/models` when it has an OpenAI-style base, else `GET {messages}/v1/models`. Each list answers `data[].id`.

### Routes

Every route is the operator's: the owner's session, a device credential or the operator token, behind the browser-write guard, in every `SPACE_AUTH` mode. Any other credential (an app's, a turn's, a consumer's, a hub's) is refused (403, [auth.md](auth.md#the-spaces-manager)) even where `SPACE_AUTH=external` without a token would otherwise let any caller act as the operator, since tunnel traffic arrives from loopback too. Apps reach none of this ([docs/auth.md](auth.md)).

| route | does |
| --- | --- |
| `GET /api/model/gateway` | the section: the file, whether it can be edited, providers with their key state, groups, tiers, models, presets, runtimes |
| `POST /api/model/gateway/providers` | `{name, preset?, messages?, openai?, auth?, key?, apiKeyEnv?, models, kinds?}`: add one |
| `PUT /api/model/gateway/providers/:name` | `{messages?, openai?, auth?, models?, kinds?, disabled?}`; `""` removes a base override |
| `PUT /api/model/gateway/providers/:name/key` | `{key}`: set or replace its key |
| `DELETE /api/model/gateway/providers/:name?key=auto\|delete\|keep` | remove it, with groups and tiers as above (default `auto`) |
| `POST /api/model/gateway/providers/:name/test` | `{model?}`: the test above; `{results: [{base, ok, ms, status?, error?, detail?}]}` |
| `POST /api/model/gateway/models` | `{provider}` or `{preset\|messages\|openai, auth?, key?}`: `{source: "vendor"\|"defaults", models, defaults, kinds?, error?}` |
| `PUT /api/model/gateway/groups` | `{groups: {name: [provider/model, …]}}`: the whole set |
| `PUT /api/model/gateway/tiers` | `{tiers: {basic, junior, intermediate, advanced}}`; `""` clears a tier; a new `image` is refused, an old one is kept as it is |
| `GET /api/model/gateway/speech` | the Speech group: the file, the custom providers (`custom`: name, kind, serves, machine, located), the orders, the gateway's providers with their speech models and voices |
| `PUT /api/model/gateway/speech` | `{asr: [item…], tts: [item…], live?: [item…], dryRun?}` (without `live` it stays as it is), each item `{provider}` (one of `providers.yaml`) or `{gateway, model, voice?}`: save (or preview) `providers.yaml`; `{after, applied, created, unchanged?}` |
| `POST /api/model/gateway/speech/test` | `{role: "tts", provider, model, voice?, text?}` → base64 wav; `{role: "asr", provider, model, audio}` → text; with `speech: <name>` instead of `provider`/`model`, a provider of the running speech configuration |
| `POST /api/model/gateway/image/test` | `{model}`, a picture model of the gateway (required): one small picture, base64 |
| `POST /api/model/gateway/runtimes` | `{kind: "claude-code"}`: Claude Code through it, in `runtimes.yaml`, loaded at once; `anthropic-api` is refused (no longer offered) |

## Other gateways

A model gateway other than the built-in one is an address, like any vendor's. ai-space does not look for one, install one or change its settings, and Settings has nothing about it: write the address in the file. One that translates protocols reaches vendors the built-in gateway cannot ([Passthrough](#passthrough-and-what-that-means)).

**Claude Code through it** (chat, agent tasks and answers, with Claude Code's tools):

```yaml
runtimes:
  claude:
    kind: claude-code
  other:
    kind: claude-code
    gateway: http://127.0.0.1:4000 # the gateway's address, no path
    models:                        # that gateway's ids
      basic: zhipu/glm-4.5-air
      intermediate: zhipu/glm-4.6
```

- **The process's environment**: `ANTHROPIC_BASE_URL` set to the gateway and `ANTHROPIC_AUTH_TOKEN=ai-space`, which names the caller to a gateway that asks no key from loopback. Each pinned tier becomes the model behind Claude Code's alias for it (`ANTHROPIC_DEFAULT_HAIKU_MODEL` for basic, `_SONNET_` junior, `_OPUS_` intermediate, `_FABLE_` advanced), and the basic pin becomes `ANTHROPIC_SMALL_FAST_MODEL`, so the CLI's background calls go there too. `ANTHROPIC_API_KEY` is left out. Only that process sees this: `~/.claude` is not touched, and the plain `claude` runtime keeps the CLI's own sign-in.
- **`--settings`**: the same variables also go as `--settings '{"env":{…}}'`, which Claude Code ranks above the user's settings file. A gateway that wrote its own `env` block into `~/.claude/settings.json` therefore does not override a tier pinned here.
- **Its tiers**: a pinned tier is the gateway's id, and may contain `/`. An unpinned one is Claude Code's alias for it, or whatever the user's settings file maps that alias to. `<runtime>/<id>` sends an id as it is.
- **Local only**: `ssh:` and a `machines:` fallback entry on it are refused.
- **Status**: the CLI's own login is not asked. The cell counts as signed in while the gateway's `GET /v1/models` answers with at least one model ([model-machines.md](model-machines.md#status)).
- **Cost**: the list price of the model the call names, when it has one here, else none. The built-in gateway's [prices](#prices) do not apply.

**The Messages API** (answers only: no tools, no full mode; a fallback entry on it is skipped for such a call):

```yaml
runtimes:
  other:
    kind: anthropic-api
    url: http://127.0.0.1:4000/v1/messages
    apiKeyEnv: OTHER_GATEWAY_KEY   # in .env; any value when the gateway asks none
    models:
      basic: deepseek/deepseek-chat
fallback:
  codex/basic: [other/basic]       # answers when the Codex login is out of quota
```

The model the answer's body names, when it is not the one asked for, is the call's `served` in its [trace](model.md#trace), so a group or the gateway's own failover shows in the ledger. A refused call's `Retry-After` is appended to the error (`(retry after 30s)`) and sets how long the cell rests.

**Speech**: an `openai-compatible` provider with the gateway's `url:` (`http://127.0.0.1:4000/v1`) and its own model ids ([speech.md](speech.md#kinds)).

**Older files.** ai-space once knew one external gateway, magpie, by name. It is an address like any other now:

- `magpie: <url>` on a Claude Code runtime is still read as `gateway: <url>`. Giving both is refused.
- `gateway: magpie` is no longer looked up. The file still loads and everything else in it works; that runtime or speech provider does not answer, and the boot log, Status and its calls say to write the gateway's address instead.

## Code

`src/space/gateway/`: `types.ts` (providers, groups, the trace, `GatewayLink`, what runtimes and speech hold of it), `config.ts` (`gateway.yaml`, the presets, `tiers:` and its text edit), `tokens.ts` (issued tokens), `trace.ts` (the per-run trace and the group member a run keeps), `forward.ts` (headers each way, usage read on the side of an SSE stream), `service.ts` (`ModelGateway`: the order of candidates, failover, rests, the answer), `api.ts` (the routes, the token and loopback check, the base a child process gets). Settings → Model gateway is `src/web/GatewaySettings.tsx` (the tier pickers come from `src/web/MachineClis.tsx`) with its routes in `gateway/settings.ts`, the text edits of `gateway.yaml` in `gateway/edit.ts` (the keys' lines in `.env` through `env-file.ts`), and the vendors' model lists and the test in `gateway/vendors.ts`. Kinds, the documented ids and voices, what a preset lacks and the offered bases are `gateway/kinds.ts`; a realtime socket is handed out by `ModelGateway.realtime` (`service.ts`) and spoken by `src/space/livedesk/gemini.ts`; the Speech and Image groups are `src/web/GatewayMedia.tsx` with their routes in `gateway/settings-media.ts` and the `providers.yaml` edit in `gateway/speech-edit.ts`; a picture answered as a URL is fetched by `model/vendor-image.ts`. A call that names a gateway model is placed in `model/service.ts` (`gatewayModel`) and made by `createGatewayModels` in `runtimes/anthropic-api.ts`. A conversation's models are listed by `GatewayLink.chatModels`, offered and resolved in `runtimes/registry.ts` (`gatewayChoices`) and shown by `src/web/shell/ModelPill.tsx`. The runtimes' side is in `runtimes/claude-code.ts`, `runtimes/anthropic-api.ts` and `runtimes/gateway-env.ts` (`gatewayClaudeEnv`); the speech side in `speech/config.ts` and `speech/openai.ts`. Boot wiring is in `src/index.ts`.

## Not done

- Protocol translation, a native agent loop, subscription-account bridging, and Codex through the built-in gateway: out of scope by design.
- Per-runtime pickers for a `gateway: space` runtime in Settings: the section sets the gateway's tiers, which every such runtime uses; a runtime's own `models:` pins are edited in `runtimes.yaml`.
- Removing a runtime from Settings. A runtime or speech provider through another gateway is written by hand.
- `served` for agent tasks and chat turns through the built-in gateway: their records have no field for it yet; the trace has it.
- Rests and traces are in memory and start over at a restart.
- Live dictation through a model gateway.
- Realtime in Settings → Model gateway (the kind, the socket, a test), and a realtime protocol other than Gemini Live (OpenAI Realtime). Vertex AI's Live endpoint and ephemeral tokens are not used: the socket is opened by the Server, never by a client.
