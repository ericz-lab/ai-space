import { DecodeError, bodyFields } from "../decode.ts";
import { type RouteRequest, error, json } from "../http.ts";
import { inspectPackage } from "../packages/pack.ts";
import type { PackageStore } from "../packages/store.ts";
import { StudioError, newAppName, sourceOf } from "../packages/studio.ts";
import type { Workspace } from "../workspace.ts";
import type { RunRules } from "./run-gate.ts";

export type AppRuleDeps = {
  ws: Workspace;
  store: PackageStore;
  /** An installed app's title. */
  titleOf: (app: string, lang: "en" | "zh") => string | undefined;
  trustedKeys?: string[];
};

/**
 * The switch `apps` (and `machines`, for another Space's): making, building, installing and upgrading an app in a turn, and what the person
 * is asked for each. A request that would fail anyway is refused before anybody is asked.
 */
export function appRules(d: AppRuleDeps): RunRules {
  const change = (verb: "Install" | "Upgrade") => ({
    POST: { needs: "apps" as const, ask: catalogQuestion(d, verb) },
  });
  return {
    "/api/studio/apps": {
      POST: {
        needs: "apps",
        ask: refusing(async (req) => {
          const b = (await bodyFields(req.clone())) ?? {};
          if (typeof b.name !== "string") return error(400, "name is required");
          const name = newAppName(d, b.name);
          const title = typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 80) : name;
          const about = typeof b.description === "string" && b.description.trim() ? { detail: b.description.trim().slice(0, 300) } : {};
          return { title: `Make and install a new app: ${title}`, ...about, zh: { title: `做一个新应用并装上：${title}`, ...about }, makes: name };
        }),
      },
    },
    "/api/studio/apps/:app/build": {
      POST: {
        needs: "apps",
        ask: refusing(async (req) => {
          const { manifest } = await sourceOf(d.ws, req.params.app ?? "");
          const title = manifest.title ?? manifest.app;
          const zhTitle = manifest.i18n?.zh?.title ?? title;
          const changed = !!d.store.installed(manifest.app);
          return { title: changed ? `Install the changed ${title}` : `Install ${title}`, detail: `Built from app-src/${manifest.app}`, zh: { title: changed ? `装上改过的${zhTitle}` : `安装${zhTitle}`, detail: `源码在 app-src/${manifest.app}` }, made: manifest.app };
        }),
      },
    },
    "/api/app-catalog/:app/install": change("Install"),
    "/api/app-catalog/:app/upgrade": change("Upgrade"),
    "/api/permissions/elsewhere": {
      POST: {
        needs: "machines",
        ask: async (req) => {
          const url = URL.parse(String((await bodyFields(req.clone()))?.url ?? ""));
          return url?.host ? { title: `Change apps on ${url.host}`, zh: { title: `改 ${url.host} 上的应用` } } : error(400, "url must be the other Space's address");
        },
      },
    },
    "/api/packages": {
      POST: {
        needs: "apps",
        ask: refusing(async (req) => {
          const pkg = await inspectPackage(new Uint8Array(await req.clone().arrayBuffer()), d.trustedKeys).catch((e: Error) => new StudioError(e.message));
          if (pkg instanceof StudioError) throw pkg;
          const { app, title, version } = pkg.manifest;
          const signed = pkg.signature.status === "verified";
          const upgrade = req.headers.get("x-space-upgrade") === "true";
          return {
            title: `${upgrade ? "Upgrade" : "Install"} ${title ?? app}`,
            detail: `${app} ${version}, from a package file${signed ? "" : ", not signed by a publisher this Space trusts"}`,
            zh: { title: `${upgrade ? "升级" : "安装"}${title ?? app}`, detail: `${app} ${version}，来自安装包文件${signed ? "" : "，没有可信发布者的签名"}` },
          };
        }),
      },
    },
  };
}

/** What `space app` asks in a turn before it goes to another Space, where this one's switches do not reach (src/cli/common.ts `turnClient`): the yes itself. */
export const elsewhereRoutes = { "/api/permissions/elsewhere": { POST: () => json({ ok: true }) } };

type Ask = RunRules[string][string]["ask"];

const catalogQuestion = (d: AppRuleDeps, verb: "Install" | "Upgrade"): Ask =>
  refusing(async (req) => {
    const b = (await bodyFields(req.clone())) ?? {};
    // Whose apps may run here is not a turn's to widen, whatever the switch says.
    if (b.trust === true) return error(403, "only the person can trust a new publisher: ask them to install this app in the store themselves");
    const app = req.params.app ?? "";
    const ref = b.from === "source" && typeof b.ref === "string" ? b.ref.slice(0, 80) : "";
    const does = [
      b.from === "source" ? [`From the app catalog, built from its source${ref && ` at ${ref}`}`, `来自应用目录，从源码构建${ref && `（${ref}）`}`] : ["From the app catalog", "来自应用目录"],
      ...(b.replaceApp === true ? [["takes the place of another app of that name", "会替换掉同名的另一个应用"]] : []),
      ...(b.replaceSource === true ? [["sets your changed source aside", "你改过的源码会挪到一边"]] : []),
    ];
    return {
      title: `${verb} ${d.titleOf(app, "en") ?? app}`,
      detail: does.map(([en]) => en).join("; "),
      zh: { title: `${verb === "Upgrade" ? "升级" : "安装"}${d.titleOf(app, "zh") ?? app}`, detail: does.map(([, zh]) => zh).join("；") },
    };
  });

/** What the route itself would refuse, answered as it does. */
function refusing(ask: (req: RouteRequest) => ReturnType<Ask>): Ask {
  return async (req) => {
    try {
      return await ask(req);
    } catch (e) {
      if (e instanceof StudioError) return error(e.status, e.message);
      if (e instanceof DecodeError) return error(400, e.message);
      throw e;
    }
  };
}

