import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// linux_rules.py, the Linux helper's decisions, under any Python 3: a clock that stands still until told.
const PYTHON = Bun.which("python3");
const DRIVER = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir))})
import linux_rules as r
out = []
`;

function py(code: string): unknown {
  const p = Bun.spawnSync([PYTHON!, "-c", `${DRIVER}${code}\nprint(json.dumps(out))`], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return JSON.parse(p.stdout.toString());
}

describe.if(PYTHON !== null)("the Linux helper's rules", () => {
  test("a frame dropped for the rate is owed until it, or a newer one, went", () => {
    const got = py(`
t = [10.0]
p = r.Pace(2, now=lambda: t[0])
out.append([p.wait(None), p.take("a"), p.wait("a")])
t[0] = 10.1
out.append([p.take("b"), round(p.wait("b"), 3)])
t[0] = 10.6
out.append([p.wait("b"), p.take("b"), p.wait("b")])
`);
    expect(got).toEqual([[null, true, null], [false, 0.45], [0, true, null]]);
  });

  test("a page that shows again has the dropped frame at once: a faster rate shortens the wait, a keyframe ends it", () => {
    const got = py(`
t = [10.0]
p = r.Pace(2, now=lambda: t[0])
p.take("a")
t[0] = 10.1
p.take("b")
p.set_fps(30)
out.append(p.wait("b"))
p.set_fps(2)
p.want = True
out.append([p.wait("b"), p.take("b"), p.wait("b")])
p.want = True
out.append([p.wait("b"), p.take("b"), p.wait("b")])
`);
    expect(got).toEqual([0, [0, true, null], [0, true, null]]);
  });
});
