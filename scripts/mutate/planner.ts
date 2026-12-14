/**
 * The sample of each file's mutants, worked out in a worker thread so the test runs never wait on
 * the type checker: all mutants in a seeded order, each checked to compile, the first `sample`
 * that do are kept.
 */
import { join } from "node:path";
import { findMutants, applyMutant, shuffled, type Mutant, type MutatorKind } from "./mutators.ts";
import { MutantChecker } from "./typecheck.ts";

export interface PlanRequest {
  root: string;
  files: { file: string; sample: number }[];
  seed: number;
  kinds?: MutatorKind[];
  typecheck: boolean;
}

export interface FilePlan {
  file: string;
  sites: number;
  mutants: Mutant[];
  /** Mutants drawn that did not compile and were replaced by the next ones. */
  uncompilable: number;
  text: string;
}

export function planFile(checker: MutantChecker, root: string, file: string, sample: number, seed: number, typecheck: boolean, kinds?: MutatorKind[]): FilePlan {
  const abs = join(root, file);
  const program = checker.program();
  const sf = program.getSourceFile(abs);
  if (!sf) throw new Error(`${file} is not in the TypeScript program (tsconfig include)`);
  const all = findMutants(sf, file, { checker: program.getTypeChecker(), kinds });
  const mutants: Mutant[] = [];
  let uncompilable = 0;
  for (const m of shuffled(all, seed, file)) {
    if (mutants.length >= sample) break;
    if (!typecheck || checker.compiles(abs, applyMutant(sf.text, m))) mutants.push(m);
    else uncompilable++;
  }
  return { file, sites: all.length, mutants, uncompilable, text: sf.text };
}

declare const self: Worker;
if (typeof self !== "undefined" && typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" && !Bun.isMainThread) {
  self.onmessage = (event: MessageEvent<PlanRequest>) => {
    const req = event.data;
    const checker = new MutantChecker(req.root);
    for (const { file, sample } of req.files) {
      try {
        self.postMessage({ type: "plan", plan: planFile(checker, req.root, file, sample, req.seed, req.typecheck, req.kinds) });
      } catch (error) {
        self.postMessage({ type: "error", file, error: String(error) });
      }
    }
    self.postMessage({ type: "done" });
  };
}
