import { loadGateway, splitModelId } from "../../src/space/gateway/config.ts";
import { readWorkspaceEnv, resolveHome, workspacePaths } from "../../src/space/workspace.ts";

/** Where the model answers and the key it takes: held in memory by the relay (relay.ts), never logged, written, or handed to an engine. */
export type Upstream = { base: string; headers: Record<string, string>; model: string };

/** `provider/model` of the workspace's gateway.yaml, with the key from the workspace's `.env` as the Server reads it (process values win). */
export async function resolveUpstream(id: string, env: Record<string, string | undefined> = process.env): Promise<Upstream> {
  const split = splitModelId(id);
  if (!split) throw new Error(`${id} must be provider/model`);
  const ws = workspacePaths(resolveHome(env));
  const loaded = await loadGateway(ws.home, { ...(await readWorkspaceEnv(ws)), ...env });
  if (!loaded) throw new Error(`no gateway.yaml in ${ws.home}`);
  const provider = loaded.config.providers.find((p) => p.name === split.provider);
  if (!provider?.messages) throw new Error(`gateway.yaml has no provider ${split.provider} with a messages base`);
  if (!provider.apiKey) throw new Error(`provider ${split.provider} has no key (${provider.apiKeyEnv ?? "no apiKeyEnv"})`);
  return { base: provider.messages, headers: provider.auth === "x-api-key" ? { "x-api-key": provider.apiKey } : { authorization: `Bearer ${provider.apiKey}` }, model: split.model };
}
