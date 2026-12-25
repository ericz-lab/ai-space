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
  titleOf: (app: string) => string | undefined;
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
          return { title: `Make a new app: ${typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 80) : name}`, ...(typeof b.description === "string" && b.description.trim() ? { detail: b.description.trim().slice(0, 300) } : {}) };
        }),
      },
    },
    "/api/studio/apps/:app/build": {
      POST: {
        needs: "apps",
        ask: refusing(async (req) => {
          const { manifest, dir } = await sourceOf(d.ws, req.params.app ?? "");
          const title = manifest.title ?? manifest.app;
          return { title: d.store.installed(manifest.app) ? `Install the changed ${title}` : `Install ${title}`, detail: `Built from ${dir}` };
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
          return url?.host ? { title: `Change apps on ${url.host}` } : error(400, "url must be the other Space's address");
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
          const signed = pkg.signature.status === "verified" ? "" : ", not signed by a publisher this Space trusts";
          return { title: `${req.headers.get("x-space-upgrade") === "true" ? "Upgrade" : "Install"} ${title ?? app}`, detail: `${app} ${version}, from a package file${signed}` };
        }),
      },
    },
  };
}

/** What `space app` asks in a turn before it goes to another Space, where this one's switches do not reach (src/cli/common.ts `turnClient`): the yes itself. */
export const elsewhereRoutes = { "/api/permissions/elsewhere": { POST: () => json({ ok: true }) } };

type Ask = RunRules[string][string]["ask"];

const catalogQuestion = (d: AppRuleDeps, verb: string): Ask =>
  refusing(async (req) => {
    const b = (await bodyFields(req.clone())) ?? {};
    // Whose apps may run here is not a turn's to widen, whatever the switch says.
    if (b.trust === true) return error(403, "only the person can trust a new publisher: ask them to install this app in the store themselves");
    const app = req.params.app ?? "";
    const detail = [
      b.from === "source" ? `From the app catalog, built from its source${typeof b.ref === "string" ? ` at ${b.ref.slice(0, 80)}` : ""}` : "From the app catalog",
      ...(b.replaceApp === true ? ["takes the place of another app of that name"] : []),
      ...(b.replaceSource === true ? ["sets your changed source aside"] : []),
    ].join("; ");
    return { title: `${verb} ${d.titleOf(app) ?? app}`, detail };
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

