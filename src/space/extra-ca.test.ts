import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeExtraCa } from "./extra-ca.ts";
import { removeTemp } from "./testing.ts";

// The Server itself starting again and trusting the certificate is in src/boot.test.ts.

function take(launched: Record<string, string>, env: Record<string, string>, over: { noExec?: boolean } = {}) {
  const said: string[] = [];
  const ran: { args: string[]; env: Record<string, string> }[] = [];
  takeExtraCa(launched, env, () => {}, { argv: ["bun", "src/index.ts", "start"], log: (l) => said.push(l), ...(over.noExec ? {} : { exec: (_file, args, e) => void ran.push({ args, env: e }) }) });
  return { said: said.join("\n"), ran };
}

test("the certificates named in .env: once, with only that variable added, and a word where it cannot be", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-ca-"));
  try {
    const NODE_EXTRA_CA_CERTS = join(dir, "ca.pem");
    await writeFile(NODE_EXTRA_CA_CERTS, "pem");
    const env = { HOME: "/h", NODE_EXTRA_CA_CERTS, SPACE_API_TOKEN: "from .env" };
    expect(take({ HOME: "/h" }, env).ran).toEqual([{ args: ["bun", "src/index.ts", "start"], env: { HOME: "/h", NODE_EXTRA_CA_CERTS } }]);
    // The process has had it from its start: also what the one that started again finds.
    expect(take({ HOME: "/h", NODE_EXTRA_CA_CERTS }, env)).toEqual({ said: "", ran: [] });
    expect(take({ HOME: "/h" }, { HOME: "/h" })).toEqual({ said: "", ran: [] });

    const gone = take({}, { NODE_EXTRA_CA_CERTS: join(dir, "gone.pem") });
    expect([gone.ran.length, gone.said]).toEqual([0, expect.stringContaining("cannot be read")]);
    const windows = take({}, env, { noExec: true });
    expect(windows.said).toContain("reaches only the programs ai-space starts");
  } finally {
    await removeTemp(dir);
  }
});
