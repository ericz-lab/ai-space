# Motion pages: a short animated film

Use when: a short animated film of about 10 to 60 seconds to watch rather than read (an explainer of how something works, a product or launch clip, a walkthrough, a title or end card, an animated story), built from scenes that play one after another.
Words: animation, motion, animated video, short film, explainer video, promo clip, intro, title sequence, motion graphics; 动效, 动画, 短片, 小动画, 动画短片, 宣传片, 片头, 讲解动画, 做个视频.

Publish a **motion page** when the work is a film: things arrive in order, move and land. Its
folder has `film.json` at the root (no index.html needed) and one HTML file per scene. W-Pages
plays it with a timeline of the scenes, scrubbing, frame steps, loop, speed, captions and full
screen; people pin comments on a moment (and on an element of the frame at that moment) or on a
whole scene, and the comment comes back to you with the scene, its file and the time. A deck a
presenter clicks through, or a still poster, is not a film. There is no export to MP4/GIF, no
music or voice: the film is silent and lives at its address.

```
brew-guide/
  film.json
  scenes/film.css        shared styles (optional)
  scenes/open.html
  scenes/grind.html
  scenes/end.html
```

```json
{
  "title": "Pour-over in four steps",
  "width": 1920, "height": 1080, "fps": 30, "background": "#f4ede2",
  "scenes": [
    { "id": "open", "title": "A better cup", "file": "scenes/open.html", "duration": 4.5,
      "transition": { "type": "fade", "duration": 0.6 } },
    { "id": "grind", "title": "Grind", "file": "scenes/grind.html", "duration": 5, "transition": "slide",
      "captions": [{ "start": 0.8, "end": 4.6, "text": "Weigh 20 g of beans and grind them like coarse sand." }] },
    { "id": "end", "title": "Enjoy", "file": "scenes/end.html", "duration": 4 }
  ],
  "captions": [{ "start": 11, "end": 12.5, "text": "Film-wide captions use film time." }]
}
```

- Each scene needs `id` (letters, digits, `-`, `_`; stable: comments are pinned to it), `file`
  (an HTML file of the folder) and `duration` in seconds (0.2–600). `title` is its name on the
  timeline ("Grind", not "Scene 2").
- `width`×`height` is the frame (default 1920×1080; 1080×1920 for vertical, 1080×1080 square;
  160–4096). `fps` (default 30) is only the step of the frame buttons. `background` is the color
  behind the scenes and in transitions.
- `transition` goes into the next scene: `"cut"` (default), `"fade"`, `"dip"` (through the
  background), `"slide"`, `"wipe"`, as a string or `{ "type", "duration" }` (0.1–3 s, default
  0.5). A transition overlaps the two scenes by its duration: the next scene starts that much
  before this one ends, both play their own full time, and the film is the sum of the durations
  minus the overlaps. Prefer cuts on an action; use a transition where it means something.
- `captions` on a scene are in the scene's seconds; top-level `captions` are in film seconds.
  The player draws them over the frame (people can turn them off), so do not also write them into
  the scene.
- Optional `poster`: the film second shown before it plays and on the home card (default: the
  middle of the first scene).

**A scene is drawn as a function of time.** Each scene file is a complete HTML document drawn at
exactly `width`×`height` px (`html, body { margin: 0; width: 1920px; height: 1080px; overflow:
hidden }`), with its own 0 at the scene's start. The player holds the clock and shows any moment
exactly, forwards or backwards, so time must come only from it:

1. **CSS animations** (the easiest): write them as usual, timed from the scene's start with
   `animation-delay`, and give entrances `both` so they hold their first frame before they start.
   The player pauses every animation in the document and sets it to the moment shown. Infinite
   animations are fine.
   ```css
   .w { animation: rise .7s cubic-bezier(.2,.7,.2,1) both; animation-delay: calc(var(--d) * 1s); }
   @keyframes rise { from { opacity: 0; transform: translateY(30px); } }
   ```
   ```html
   <h1><span class="w" style="--d:.4">Grind</span> <span class="w" style="--d:.55">20 g</span></h1>
   ```
2. **`--t` and `--p`** on `<html>`: the scene's seconds and its progress (0–1), for CSS such as
   `transform: rotate(calc(var(--t) * 90deg))`.
3. **`film.on((t, duration) => { ... })`** for anything drawn by hand (numbers that count, SVG
   attributes, canvas, a path drawn along): the player calls it for every frame it shows. Compute
   everything from `t`; build the DOM once outside it.
   ```html
   <script>
     const grams = document.getElementById("grams");
     film.on((t) => {
       const k = Math.min(1, Math.max(0, (t - 1) / 3));
       grams.textContent = (20 * k).toFixed(1);
     });
   </script>
   ```

Never use `setTimeout`, `setInterval`, `requestAnimationFrame` loops, `Date`, `performance.now()`,
`Math.random()` (use a fixed seed), CSS transitions (they land at once), or classes that start an
animation later (a new animation would start at the scene's 0): those run on the wall clock and
the frame at a moment would not be the same twice. SVG `<animate>` is seeked too. `film` exists
only when the scene is played by W-Pages (in the film or alone), not in the raw file.

- Scenes are live HTML: web fonts, SVG, images and shared CSS next to them work; link them
  relatively (`film.css`, `../img/logo.svg`). Give each element you may get comments on a clear
  id or class.
- Keep text readable: big type on a calm ground, a line on screen for at least a second plus
  0.3 s a word, nothing flashing more than three times a second. A film of 10–30 s has 3–6 scenes.
- Publish the folder like any page: `space pages publish ./brew-guide --name brew-guide`. Errors
  name the problem (`motion_invalid`, `motion_file_missing`, `motion_bad_time`,
  `motion_bad_size`, `motion_duplicate_scene`). The page's address plays the film; `#t=12.5` opens
  at a moment and `#scene-<id>` at a scene; `_k/scene/<id>` plays one scene alone in a loop
  (`_k/scene/<id>#t=2` holds that moment): open it to look at a scene while you work.
- A comment arrives as a scene (title, id, file), the seconds into the scene and into the film,
  and the element or the point of the frame at that moment. Change that scene's file around that
  moment; edit `film.json` only to retime, add, remove or reorder scenes, keep the ids, and publish
  the folder again under the same name.
