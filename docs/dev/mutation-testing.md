# Mutation testing

`bun run mutate` (`scripts/mutate.ts`, with `scripts/mutate/`) asks of the unit tests what coverage cannot: when the code is wrong, does any test fail? It makes small changes to the source (mutants), runs the tests that reach the changed file, and records which test cases fail. A mutant no test notices *survives*; a test case that runs against many mutants and never fails proves nothing about the code it runs.

It is slow (minutes for one file, hours for all of `src/`), so it is not part of `bun run check`. Run it by hand when deciding where tests are weak or which ones to remove.

## Running it

```bash
bun run mutate src/space/scheduler/schedule.ts       # one file
bun run mutate src/space/bus --sample 20 --jobs 4    # a directory
bun run mutate --jobs 6 --out /tmp/mutate.json       # all of src/, a couple of hours at six jobs
bun run mutate --out /tmp/mutate.json --resume       # carry on after an interruption
bun run mutate --report /tmp/mutate.json --survivors 10 --min-run 30
bun run mutate src/space/auth --list                 # the sampled mutants, nothing run
bun run mutate --tests src/space/bus/spec.test.ts    # only this test file, against the files it imports directly
bun run mutate --focus /tmp/mutate.json              # the second look at the cases that killed nothing
```

| option | default | meaning |
| --- | --- | --- |
| paths | `src` | source files or directories to mutate |
| `--seed` | 1 | the sample's seed; a file's sample depends only on the seed and its path |
| `--sample` | 30 | mutants per file (that still typecheck) |
| `--jobs` | 4 | test runs at a time, each in its own scratch copy; at most 6 |
| `--max-tests` | 8 | test files per source file, nearest in the import graph first |
| `--slow` | 3 | seconds; a test file slower than this alone is used only for the files it imports directly |
| `--slow-sample` | 12 | the sample of a file whose tests include a slow one |
| `--kinds` | all | a comma list of mutators |
| `--no-typecheck` | | keep mutants that do not compile |
| `--tests` | | a comma list of test files: only they run; with no paths, the files they import directly are mutated |
| `--focus` | | a result file: run the second look (below) on its cases that killed nothing |
| `--focus-sample` | 20 | mutants per case in the second look |
| `--min-run` | 20 | how many direct mutants a case must have met before killing none of them counts |
| `--out` | `$TMPDIR/mutate-<date>.json` | the result; `<out>.jsonl` (one line per run, for `--resume`) and `<out>.timing.json` sit beside it |

Keep the result out of the repository.

## What it does

1. Reads every `.ts`/`.tsx` file's syntax tree with the TypeScript compiler API and builds the import graph: static imports, re-exports, `import()`, and in test files a string naming a `.ts` file (a script the test spawns). `import type` adds no edge.
2. Times each test file alone in a scratch copy. A file that fails alone is left out; its passing cases with no assertion are listed in the report.
3. For each source file, finds every mutation site (below), shuffles them with the seed, and keeps the first `--sample` whose file still typechecks (a language service over `tsconfig.json`, only the mutated file's diagnostics, unused-name and unreachable-code errors ignored). This runs in a worker thread, ahead of the test runs.
4. Runs the file's test group once unmutated: the cases that pass then are the reference. Then each mutant: the mutated text is written into a scratch copy (`ai-space-mutate-*/copy-N` under `MUTATE_TMP`, else `/private/tmp` on macOS, where the per-user `$TMPDIR` can hold so many entries that every Bun start below it is slow, else the system's temporary directory; the repository's files with `node_modules` linked), `bun test --reporter=junit <group>` runs under a fresh temporary `HOME` in its own process group, and the original text goes back. The checkout is never written; an interrupted run leaves only the scratch directory.
5. A mutant is **killed** when a reference case fails, **killed (crash)** when a reference case is missing or the run exits non-zero where the reference did not, **timeout** when the run outlives three times the reference's time plus 10 s (the process group is killed), and **survived** otherwise.

Mutators: `equality` (`===`/`!==`, `==`/`!=`), `comparison` (`<` to `>=` and so on), `boundary` (`<` to `<=` and so on), `logical` (`&&`/`||`), `condition` (an `if`, ternary or loop condition negated), `boolean`, `number` (0 to 1, 1 to 0, n to n+1), `string` (to `""`, or `""` to `"__mutant__"`), `call-statement` (a statement that is a bare call, awaited or not, removed; `console.*` and `super()` kept), `return-value` (`return x` to an empty value of x's type: `""`, `0`, `false`, `[]`, `null`, `undefined`; objects are left alone), `early-return` (a return inside an `if` with no `await` removed). Not mutated: type-only code, import and export specifiers, property names, JSX attributes, the `if (import.meta.main)` block, and test-support files (`testing*.ts`, `fake*.ts`, `*fixtures.ts`).

## Reading the output

The printed report has three parts:

- **Per source file**, lowest score first: `score killed/run file`, then the surviving mutants as `file:line:col kind: original -> replacement`. The score is (killed + timeout) / (killed + timeout + survived). A survivor is either a gap in the tests or an equivalent mutant (a change that cannot alter behaviour, such as negating a check whose both branches give the same answer); read the line before writing a test for it.
- **Test cases that killed no mutant** out of at least `--min-run` mutants of the files their test file imports directly (a case also runs against the mutants of everything imported further away, most of it code it never calls; that count is given beside). On its own this is weak: a sample of 30 mutants of a large file may not touch the one function a case calls.
- `--focus` takes those cases one at a time: the case runs alone with line coverage (`bun test -t <name> --coverage`), mutants are drawn only from the lines it executed in the files its test imports directly (through a barrel `index.ts` too), less the lines that merely loading the test file runs (constants, tables, dictionaries), and each runs against that case alone. The result (`<result>.focus.json`) is per case: killed out of run, the covered sites, the survivors. A case that executes the mutated code twenty times and never fails is the evidence worth reading for. Even then it is not a verdict: a case can guard something mutants do not reach (a contract other repositories depend on, a shell script, Swift code, a real process, an incident's regression). Read the case before removing it.
- **Test cases with no assertion**, from the timing runs. Many wait on a helper that throws on timeout and do check behaviour.

The JSON has the same data in full: `files[]` with every survivor, `cases[]` with `killed`, `ran` and `sources` for every test case, `totals` and `meta` (seed, sample, commit, minutes).

## Limits

- Sampling: 30 mutants of a file with 300 sites is a tenth of it. A low score is reliable; a high one on a large file is an estimate.
- Only test files that import a file (directly or not) run against it, at most `--max-tests` of them. A test that reaches code through a spawned server (`bun src/index.ts`) or an HTTP call is seen only when it names the script.
- The typecheck is per file: a mutant that breaks another file's types still runs.
- A flaky test kills mutants it should not; that raises scores and can only make a test look more useful than it is.
