# Five-Axis CAM: where it stands, and the brief for visual work

This file has two parts. The first is what the program is and what has been done to it. The second is the brief for whoever works on its appearance (Gemini): what may be touched and what may not.

## 1. What the program is

A simultaneous 5-axis CAM program. One computer does every calculation and serves a web page; any other computer on the network opens that page in a browser and gets the same thing. Nothing is computed in the browser.

Folder: `C:\Users\rfraw\Documents\five-axis-cam`

Start it with `Start Five-Axis CAM.bat`. The page is at `http://127.0.0.1:8080` on that computer, and at the address the window lists on the others.

### How it is laid out

| Folder | What is in it | Who may change it |
|---|---|---|
| `web/` | The page: `index.html`, `style.css`, and plain JavaScript modules with no framework | appearance: yes; behaviour: no |
| `engine/core/` | The CAM: toolpaths, collision checks, the tool axis, posting to G-code | **no** |
| `engine/core/strategies/` | One file per operation type (roughing, parallel, simultaneous, indexed, flank, waterline, spiral, rotary, drilling...) | **no** |
| `engine/gpu/`, `gpu/` | The graphics-card engine and its source | **no** |
| `server/` | The Node server: routes, the job queue, project files | **no** |
| `data/` | Machines, tools and saved projects (the user's own records) | **no** |
| `test/` | 225 tests, run with `node --test test/*.test.mjs` | no |
| `lib/` | three.js and OrbitControls, served to the page as they are | **no** |
| `README.md`, `LICENSE`, `THIRD_PARTY_LICENSES.md` | The public readme and licences | README only if asked |

The page files, in one line each:

- `index.html`: the skeleton. Top bar, side navigation, settings panel, 3D view, toast.
- `style.css`: all of the appearance (179 lines). Colours are CSS variables in `:root` at the top.
- `app.js`: the page as a whole: projects, tabs, saving, running jobs, the progress bar, and telling the 3D view what to show.
- `dom.js`: small helpers for building elements, plus the form fields every settings tab uses.
- `viewer.js`: the 3D view on three.js: the part, the machine, the toolpaths, the tool, the stock being cut away, playback.
- `model.js`, `stock.js`, `machines.js`, `tools.js`, `operations.js`, `program.js`: one per tab.
- `api.js`: calls to the server.

## 2. What has been done

### The CAM side (complete, tested, not to be touched by visual work)

- **Operations:** roughing, facing, roughing from the sides, parallel finish, steep and shallow, simultaneous 5-axis, waterline, spiral/circular/radial, rotary, indexed 3+2, flank finish, drilling. Each one checks its settings and says why when one cannot be used.
- **Flank finish:** cuts grooves and flanks by leaning the tool along a wall. Inside corners are found and cut. On the test part, walls, roundings and tooth tops are within 0.03 mm.
- **Indexed grooves:** each groove is cut on its own with the table turned to it, rather than turning throughout.
- **Pass direction:** every raster operation has *Both ways*, *Climb (one way)* and *Conventional (one way)*. With a clockwise spindle, climb keeps the uncut material on the tool's right; a counter-clockwise spindle swaps them. Waterline's climb was backwards and roughing's zigzag was swapped; both are fixed.
- **Collision checks:** on every move, the flutes, the shank, the collet, the spindle nose and the chuck are kept clear of the part. Points that cannot be made safe are lifted or left out and reported.
- **Tool model:** a tool is its dimensions. A tapered ball's taper ends where it is as wide as its shank (a 1 mm tip at 4.68° in a 6.35 mm shank tapers for 33.2 mm), and its tip is on its axis.
- **Machine settings:** BC trunnion with its pivot, travels, feeds, top rpm (24000), and the spindle nose: how far it stands above the collet and how wide it is.
- **Speed:** the calculations run on the graphics card (RTX 4080 SUPER) with a processor fallback. The demo part's four operations take 2.3 minutes on the card; on the processor the roughing alone had not finished after 21.5 minutes.

### The page

- Tabs: Model, Workpiece, Machine, Tools, Operations, Program.
- Operations list: *Generate*, which reads *Recalculate* once a toolpath exists; *Generate from here down*; *Generate all / Recalculate all*; *Clear toolpath*; *Clear all*; download G-code.
- A change marks the operations after it out of date, so nothing stale is mistaken for current.
- The 3D view plays each operation with the tool and the stock coming away.
- No more flicker: the view and the settings panel are rebuilt only when something in them changed, and the panel keeps its scroll position.

### Known limits

- Not yet proven on a real machine. Check every program before running it.
- In the test part's inside corners a Ø1 ball leaves up to 0.08 mm.
- The rotary rates in the machine record are placeholders.
- Feeds assume aluminium.
- One report from the user is unexplained: generation seemed to start by itself after typing a setting. Nothing in the code does this and it was not reproduced; it is worth watching for.

### State of the repository

Work is on the branch `cam-rebuild`. Everything after commit `7d264e3` (pass direction, clear buttons, flicker fix, spindle nose, tool shape) is not committed yet.

## 3. Brief for visual work (Gemini)

The goal: make the page look and feel like a polished professional application. Layout, spacing, typography, colour, icons, states, transitions, empty states. The code is good; the appearance is plain.

### The one rule that matters

**Do not change what the program does.** No change to how operations are generated, how toolpaths are calculated, checked or posted, what the server does, or what any setting means. Visual work only.

### Files you may edit

- `web/style.css`: freely.
- `web/index.html`: structure and classes for presentation only, keeping every `id`.
- The `.js` files in `web/`: only where an element has to be created differently for the sake of appearance (a wrapper, an icon, a class). Keep every `id`, every class name that code looks for, every element's role and type, and every text label as it is. Do not reorder, rewrite or "clean up" logic.

### Files you may not edit

Everything outside `web/`. In particular `engine/`, `gpu/`, `server/`, `data/`, `test/`, `lib/`, and `README.md` unless asked.

### What the code depends on

The JavaScript finds elements and toggles classes by name. Before changing the HTML, grep `web/*.js` for `getElementById`, `querySelector`, `classList`, `className` and `dataset`. The names that must survive include:

- Ids: `topbar`, `engine`, `addresses`, `jobbar`, `joblabel`, `jobfill`, `main`, `side`, `panel`, `stage`, `stagetools`, `viewer`, `pathlist`, `toast`, `open-project`, `save-note`, `play-button`.
- Classes: `hidden` (meaning "not shown", with `!important`), `state` with `ready`, `error`, `running`, `stale`; `op-card` with `selected`; `op-name`; `button` with `primary`, `small`, `danger`; `nav-item` with `active`; `field`, `field-label`, `field-row`, `unit`, `group`, `form`; `hint`, `warn`, `error`, `muted`, `row`, `spacer`; `stats`, `list`; `toggle` with `on`; `eye`, `pathlist-row` with `current` and `off`, `pathlist-name`, `pathlist-title`; `axes-note`; `chip` with `gpu`, `cpu`, `error`; `toast` with `error` and `warn`; `jobbar`, `bar`.
- The 3D view is a canvas inside `#viewer`; `#pathlist` is an overlay on it.

If you want a new look for one of these, restyle the class; do not rename it.

### Rules

1. No framework, no bundler, no build step, no npm packages. Plain CSS and the existing JavaScript modules, served as files.
2. Nothing loaded from the internet: no web fonts, no icon CDNs. This runs on a local network, possibly with no internet. Icons as inline SVG, like the two already in `app.js`.
3. Leave `#viewer` alone: its size and position come from the layout, and it must stay visible beside the settings. Do not put effects (blur, filters, shadows, animation) on it or on `#pathlist`; that costs frame rate in the 3D view.
4. Nothing may hide, move or flash while the user types. The panel is rebuilt on some changes; avoid animations on things that are rebuilt, and keep hover and focus transitions short.
5. Keep the page usable at 1280 × 720 and at high zoom. The settings panel scrolls; the 3D view does not.
6. Keep all text as it is. The labels are the settings' names; they are not yours to reword.
7. Keep dark and light text contrast readable. The present palette is a dark grey with an amber accent, in `:root`. You may replace it; keep it coherent and keep `--danger` and `--ok` meaning what they say.
8. Forms must stay native inputs and selects, so typing and the number steppers behave as they do. You may style them.

### How to check that nothing broke

After your changes:

1. `node --test test/*.test.mjs` in the folder: all tests pass, as many as before (225).
2. Open `http://127.0.0.1:8080`. On each of the six tabs: every field is visible and editable, nothing overlaps, nothing is cut off.
3. Operations tab: open an operation, type in a setting, and see it go "Out of date" with the label updating in place. Press *Recalculate* and watch the progress bar. Press *Clear toolpath*.
4. The 3D view: rotate, zoom with the controls, play an operation with *Play*, toggle *Follow tool*, *Rapids* and *Stock*.
5. Generate any operation and download its G-code before and after your changes: the two files must be identical.

### Where to start

`web/style.css` is small and all in one place, and the colours are variables: most of the work is there. Then `index.html` for structure. The tabs that most deserve care are Operations (the longest and most used), Tools and Machine (long forms of fields), and the top bar and side navigation, which set the tone.
