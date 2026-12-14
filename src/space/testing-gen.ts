/**
 * Test helper: seeded generators for property and model-based tests, no dependencies.
 *
 * - `rng(seed)`: a small deterministic PRNG (mulberry32) with `int`, `pick`, `bool`, `array`.
 * - `seeds(defaults)`: the seeds a test runs. CI runs the fixed `defaults`; `SPACE_TEST_SEEDS=200`
 *   runs seeds 1..200 instead, to explore locally (`SPACE_TEST_*` passes the test-home preload).
 * - `checkSequences({ gen, run })`: generated operation sequences run by `run`, which returns a
 *   divergence (a string) or nothing; a failing sequence is shrunk (chunks, then single operations
 *   dropped while it still fails) and thrown with its seed, the operations one per line, and the divergence.
 */

export type Rng = {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [lo, hi], both included. */
  int(lo: number, hi: number): number;
  pick<T>(xs: readonly T[]): T;
  bool(p?: number): boolean;
  array<T>(min: number, max: number, item: (r: Rng) => T): T[];
};

export function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r: Rng = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (xs) => xs[Math.floor(next() * xs.length)]!,
    bool: (p = 0.5) => next() < p,
    array: (min, max, item) => Array.from({ length: r.int(min, max) }, () => item(r)),
  };
  return r;
}

/** The fixed seeds, or 1..N when `SPACE_TEST_SEEDS=N` is set. */
export function seeds(defaults: number[]): number[] {
  const n = Number(process.env.SPACE_TEST_SEEDS);
  return Number.isInteger(n) && n > 0 ? Array.from({ length: n }, (_, i) => i + 1) : defaults;
}

const show = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));

export type SequenceCheck<Op> = {
  /** One operation; it must be valid in any state the earlier ones leave. */
  gen: (r: Rng) => Op;
  /** Run the sequence against the model and the real thing; a string names the first divergence. */
  run: (ops: Op[]) => Promise<string | undefined> | string | undefined;
  describe?: (op: Op) => string;
  seeds?: number[];
  /** Sequences per seed. */
  runs?: number;
  length?: [number, number];
};

export async function checkSequences<Op>(c: SequenceCheck<Op>): Promise<void> {
  const fails = async (ops: Op[]) => {
    try {
      return await c.run(ops);
    } catch (e) {
      return `threw: ${(e as Error).stack ?? String(e)}`;
    }
  };
  const [min, max] = c.length ?? [1, 30];
  for (const seed of seeds(c.seeds ?? [1, 2, 3])) {
    const r = rng(seed);
    for (let i = 0; i < (c.runs ?? 20); i++) {
      let ops = r.array(min, max, c.gen);
      let divergence = await fails(ops);
      if (divergence === undefined) continue;
      // Shrink: drop chunks of halving size while the sequence still fails.
      for (let size = Math.ceil(ops.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
        for (let at = 0; at < ops.length; ) {
          const smaller = [...ops.slice(0, at), ...ops.slice(at + size)];
          const d = smaller.length ? await fails(smaller) : undefined;
          if (d !== undefined) [ops, divergence] = [smaller, d];
          else at += size;
        }
      }
      const lines = ops.map((op, n) => `  ${n + 1}. ${c.describe ? c.describe(op) : show(op)}`).join("\n");
      throw new Error(`model and implementation diverge (seed ${seed}, sequence ${i}); shrunk to ${ops.length} operation(s):\n${lines}\n${divergence}`);
    }
  }
}
