/**
 * A film on the pages port: the player alone, in any browser (served by src/kinds/motion through
 * src/shell.ts). Scenes load from `_k/scene/<id>` beside it. `#t=12.5` opens at that moment,
 * `#scene-<id>` at that scene; the link button copies the moment shown.
 */
import { copyText } from "../../../copy-text.ts";
import { clock, type Timed } from "../../../../space/pages/kinds/motion/format.ts";
import { publicLang, readData, setHead, toast } from "../../shared/public.ts";
import { Player } from "./player.ts";
import { STRINGS } from "./strings.ts";

const { film, still } = readData<{ film: Timed; still?: boolean }>();
const lang = publicLang();
const s = STRINGS[lang];
const w = (k: string) => s[`motion.${k}`]!;
const scenePath = (id: string) => `_k/scene/${encodeURIComponent(id)}`;

/** The moment a hash asks for: `#t=12.5` or `#scene-<id>`. */
function hashTime(): number | undefined {
  const t = /^#t=(\d+(?:\.\d+)?)$/.exec(location.hash)?.[1];
  if (t !== undefined) return Number(t);
  const id = /^#scene-([A-Za-z0-9_-]{1,40})$/.exec(location.hash)?.[1];
  const sc = id ? film.scenes.find((x) => x.id === id) : undefined;
  if (!sc) return undefined;
  const i = film.scenes.indexOf(sc);
  return sc.start + (i > 0 ? film.scenes[i - 1]!.transition.duration : 0);
}

if (!still) {
  const n = film.scenes.length;
  setHead(film.title || document.title, (n === 1 ? w("scenes.one") : w("scenes")).replace("{n}", String(n)).replace("{time}", clock(film.duration, 0)));
}
const player = new Player({
  host: document.getElementById("app")!,
  film,
  still: !!still,
  top: 58,
  ...(hashTime() !== undefined ? { t: hashTime()! } : {}),
  text: {
    play: w("play"), pause: w("pause"), back: w("back"), forward: w("forward"), prevScene: w("prevScene"), nextScene: w("nextScene"),
    loop: w("loop"), speed: w("speed"), captions: w("captions"), fullscreen: w("fullscreen"), link: w("link"), alone: w("alone"),
    timeline: w("timeline"), comment: w("comment"),
  },
  src: (sc) => `${scenePath(sc.id)}?player`,
  aloneHref: (sc) => scenePath(sc.id),
  onLink: (t) => {
    const url = `${location.href.split("#")[0]}#t=${t}`;
    history.replaceState(null, "", `#t=${t}`);
    void copyText(url).then((ok) => toast(ok ? w("copied") : url));
  },
});
window.addEventListener("hashchange", () => {
  const t = hashTime();
  if (t !== undefined) player.seek(t);
});
