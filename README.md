# Five-axis CAM

Simultaneous 5-axis CAM for a trunnion machine (B and C), posting G-code with
TCP (the tool tip programmed in work coordinates).

## What it does

You load a 3D model (STL or OBJ), say what stock it is cut from, pick a tool
and an operation, and the program works out the toolpaths, shows them being
cut, and writes the G-code.

It has the usual work: roughing, facing, parallel, waterline, spiral and
steep-and-shallow finishing, and drilling. And it has what hobby CAM mostly
does not: **simultaneous 5-axis**, the tool held along the surface with the
table's two rotary axes turning while it cuts, so that a part with detail all
round, such as a sculpted head, is finished in one continuous program. It
also cuts indexed 3+2 from a list of directions, finishes walls with the
tool leaning against them, roughs with the table turned, and checks the tool,
its holder and the chuck against the part on every move.

The main computer does all the computing, on the NVIDIA graphics card through
CUDA: the model is loaded into the card's memory once and every toolpath is
calculated there. Any other computer on the network only opens a web page.

As far as I know, very little open-source CAM makes simultaneous 5-axis
toolpaths. That is why I wrote this one and why it is here: I hope you enjoy
it, and I hope you improve on it.

## Experimental: for testing and forking

This is experimental software, put here for people to test and to fork.
**No program from it has been run on a real machine.** Its toolpaths have
been checked in simulation only: the stock removal shown in the page and the
automated tests below. A simulation is not a machine, so it does not show
what a control will make of the program. The software is provided as is,
with no warranty.

If you try it, please say what you found in the Issues, good or bad: that is
what it is here for. Forks are welcome, and it is under the MIT license (see
License below).

Before the first cut of any program from this, prove it out as you would any
new program: graphics or dry run, single block, feed override in hand, and a
safe Z above the part.

## Run it

### What you need

- A computer running Windows.
- Node.js, version 22 or later (written and tested on 24), from
  <https://nodejs.org>. The program is a Node.js server. There is nothing
  else to install: it uses no packages.
- For the fast engine, an NVIDIA graphics card, GTX 16-series or RTX
  20-series or newer. Without one the program still runs on the processor.

To get the program, on GitHub press the green **Code** button and
**Download ZIP**, and unpack it somewhere it can write its own files, your
Documents folder for example; or clone the repository.

### Build the GPU engine (recommended)

**Use the graphics card: it calculates the toolpaths far faster than the
processor.** The engine that runs on the card is not in the repository, so a
fresh download runs on the processor. The engine is built once, on your
computer. That needs the CUDA Toolkit
(<https://developer.nvidia.com/cuda-downloads>) and Visual Studio 2022 or
later with "Desktop development with C++" (the Build Tools alone will do).
Then open a command prompt in the folder and run:

```
gpu\build.bat
```

`npm run build` is the same thing. It makes `bin\cam-gpu-engine.exe`. Which
engine is running is said at the top of the page. The two give the same
results; the card is just far faster.

Measured on `yourMesh.stl`, the 467,196-triangle scan in this repository,
with an RTX 4080 SUPER and, on the processor side, an Intel Core i9-14900K
given 24 threads:

| Operation | RTX 4080 SUPER | Core i9-14900K, 24 threads |
| --- | --- | --- |
| **Roughing** | 37.6 s | over 21.5 min, not finished |
| **5-axis roughing** | 5.8 s | not measured |
| **Parallel finish** | 1.4 s | not measured |
| **Simultaneous 5-axis** (840,000 points) | 1.55 min | not measured |
| **All four** | 2.30 min | |

On the card all four operations ran one after the other, each from the stock
the one before left. On the processor only Roughing was measured: it was
given 21.5 minutes and had not finished, which is already more than 34 times
the card's time for that operation, and is only a lower bound. Roughing is
expected to be the worst of the four on the processor, since it measures
every index position before it cuts, but that is an expectation, not a
measurement. For this part the card is the only practical choice.

### Start it

1. Double-click `Start Five-Axis CAM.bat`.
2. The first time only, Windows asks for permission to let the other computers
   on the network reach this one. It is a firewall rule for TCP port 8080,
   added once. Answer Yes on your own network, and No on a shared one (see
   below). (If it is declined, this computer can still use the program as it
   is.)
3. The window lists the addresses to open. On this computer that is
   <http://localhost:8080>; on another, one of the others, for example
   `http://192.168.50.110:8080`.
4. Keep the window open while you work. Closing it stops the server.

Options, typed after the file name or passed on the command line:

```
Start Five-Axis CAM.bat --port 8081      use another port
Start Five-Axis CAM.bat --cpu            calculate on the processor instead of the card
Start Five-Axis CAM.bat --threads 16     processor threads (with --cpu or without a card)
Start Five-Axis CAM.bat --data D:\cam    keep the data somewhere else
```

The same without the launcher: `npm start` or `node server/server.mjs`.

### On a shared network

The program has no login. Any computer that can reach this one on port 8080
can open the page, and change or delete the projects saved on it. The
launcher's firewall rule opens that port for any program, on every kind of
network. On your own network that is what the program is for. On a shared
one, such as shared accommodation or a workplace's guest Wi-Fi, answer No to
the firewall permission: the program still works on this computer at
<http://localhost:8080>.

## Where your files are

`data/` holds everything that is yours: `machines.json` (the machines set up
in the wizard), `tools.json` (the tool library) and `projects/` (each project
with its model and generated toolpaths). It is made on the first run. It is
not part of the program, so back it up separately.

Projects are saved on the server as you work, with every change; nothing is
kept in the browser. The side bar says when the open project was last saved.
**Save project** also keeps a project as a single file (`Name.facam`, on the
computer the browser is on): the model, the setup, the operations with their
toolpaths and the posted program, and the machine and the tools it uses.
**Load project** opens such a file as a new project on the server, from this
computer or from another: a machine or a tool the server does not have is
added to its lists, and the page says so. A file saved by another version of
the program opens with its model and settings, and its operations are
generated again.

## The workflow

The page has six tabs, in the order they are used.

| Tab | What it does |
| --- | --- |
| **Model** | Load an STL or OBJ file (up to 400 MB), turn it the right way up, scale it, place it on the table. |
| **Workpiece** | Stock size and shape (block or cylinder), where the work zero is (the stock's bottom centre by default, as on a rotary table), how far the zero sits above the tips of the chuck jaws, and the chuck or fixture the cutter must stay clear of: a cylinder of a given diameter with its top on the jaw tips. It shows where the jaw tips and the pivot are from that zero and warns when the stock sits off the axis the table turns about. |
| **Machine** | The machine wizard, below. |
| **Tools** | The tool library: flat, ballnose, bullnose, tapered ball, taper, chamfer and drill, drawn to size from their dimensions, with the length from the tool tip to the collet. |
| **Operations** | Add operations, set their parameters, generate, and step through the result with the slider. |
| **Program** | Post the whole program, read the warnings and the cycle time, preview the G-code, download the `.nc` file. |

Operations are generated in order, each one cutting into the stock the ones
before it left. When something a toolpath depends on changes, the operations
affected are marked as out of date and are generated again.

The 3D view shows the work axes, the X Y Z of the program, two ways: as
labelled arrows from the work zero (X red, Y green, Z blue), drawn over the
part so they can be followed through it, and as a small guide in the corner
of the view, with a caption saying whose axes it shows. In the Part view the
guide shows the part's axes. In the Machine view, where the table turns, it
holds the machine's own axes still, to compare the table's turning with,
while the arrows on the part travel with it. Each table rotary's pivot is
drawn through the machine as an arrow with its letter at its positive end,
in pink (B along the trunnion's axis, C up through the chuck): the one
bolted to the machine stands still, each one it carries turns with those
before it. Click a letter in the guide to look along that axis; click it
again to look from the other side. The arrows step back when you zoom in
close, where they would lie across the part.

With an operation chosen, **Play** runs the tool along its toolpath at the
chosen speed (the slider and **Start** go to a point), the tool drawn as it
is held, and the stock cut away behind it. The path still to be cut is drawn
in the operation's colours and disappears behind the tool as it is cut, so
the surface it leaves can be seen; **Follow tool** keeps the camera on it,
**Rapids** shows the moves between passes, and **Stock** the material.
**Machine** shows the part turning on the table as the rotaries move.

A small window over the view, **Toolpaths**, lists every toolpath by name
with an eye beside it: click the eye to show or hide that toolpath, the one
playing included (hidden, its tool still goes and the stock still comes
away). The one playing is marked in orange, and clicking another name plays
that one instead. Which are hidden is remembered for the project.

### The machine wizard

Five sections, every value editable:

1. **Name and layout**: which rotary axes the machine has and what carries
   what: on the table (the part turns, as on a trunnion), on the spindle head
   (the tool turns), one on each, or none (a 3-axis machine).
2. **Rotary axes**: for each rotary its letter, axis direction, travel limits
   and fastest turning rate. Each is listed from the machine outwards, so on
   a trunnion B, the one bolted to the table, comes before the C it carries.
   A rotary without stops (a C with slip rings) is marked "Turns without
   end". The wizard says in words which way a positive turn moves the chuck,
   to check the sign of the axis against the machine.
3. **Pivot**: the centre the table turns about: where its axis stands from
   the work zero in X and Y, and how far below the tips of the chuck jaws it
   is. For this machine that is 51.35 mm, which is the starting value. The
   pivot's Z from the work zero follows from it and from how far the zero sits
   above the jaw tips (Workpiece tab): with the zero 5 mm above them the pivot
   is at Z -56.35, and the jaws are drawn to match.
4. **Spindle**: how far the face of the spindle nose stands above the top of
   the collet, and how wide the nose is. The nose is kept clear of the part
   like the collet is; left blank it is not checked.
5. **Travels and feeds**: the travel of X, Y and Z, feed and rapid rates,
   the spindle's top speed. The travels are measured from the work zero and
   apply where the linear axes carry the tool: with the rotaries on the table,
   or none, the spindle nose, which stands above the tool tip by the tool's
   length (tip to collet plus the collet's height, plus the collet-to-spindle
   distance), so a long tool needs that much more room above and reaches
   that much further below; with rotaries on the head, the head's centre.
6. **Control**: TCP on or off, work offset (G54 ...), program number, decimal
   places, how far a rotary that turns without end may wind up before the
   program brings it back near zero at a retract ("Unwind after"; 0 for never,
   on an axis with slip rings and nothing trailing), line numbers, modal
   output, inverse time feeds (G93), coolant, the safety block, return to
   home at the end, and canned cycles.

The machine made on the first run is the trunnion as it stands: B on the
table carrying C, B swinging 90° either way from zero, where the chuck jaws
point straight up, and C turning without end. Its travels and rates are
placeholders: replace each with the machine's own. A value that is missing
or impossible is reported in the wizard, and cannot be saved, rather than
being quietly replaced.

### Operations

| Operation | What it is for |
| --- | --- |
| **Simultaneous 5-axis** | The whole surface in one operation with the cutter held along it: steep faces cut as outlines at each height with the tool leaning on them, gentle faces as rings, all in one continuous 5-axis program. It is the one to use for a part with detail all round, such as a head. |
| **Roughing** | Stock comes off one layer at a time with a flat cutter; what the model is in the way of is left for a smaller tool. Then the table is turned by itself to the positions that reach what the layers from above leave beside and under the part. |
| **Adaptive roughing** | Deep layers with a narrow, steady bite: the way is steered so the cutter never takes more than a quarter over the width of cut, corners included. Starts from the open side of the stock, or down a helix. From above only. |
| **Spiral roughing** | Every layer one spiral from outside the stock to its middle, then once round the model. From above only. |
| **Facing** | Squaring the top of the stock down to the model. |
| **Parallel finish** | Straight passes across the part at one stepover: vertical (3-axis) or steered along the surface (5-axis). |
| **Steep and shallow** | Gentle slopes get passes one way and steep slopes passes across them. |
| **Waterline finish** | The outline of the part at a series of heights: an even cusp on steep walls. |
| **Spiral, circular and radial** | One continuous spiral, rings, or rays out of a centre. |
| **Constant scallop** | Passes that follow the edge of the surface inwards, the same distance apart along the surface whatever its slope. The tool upright; walls are left for Waterline finish. |
| **Pencil finish** | One pass, or a few side by side, along every inside corner the tool touches on both sides. The tool upright. |
| **Rotary** | A part held on the rotary axis: a helix around Z while the part turns. |
| **Indexed 3+2** | The part is finished from a list of fixed directions: the table indexes to each and the surfaces that face it are cut in straight passes with the rotaries still, so nothing turns without end. Each surface is cut from the direction it faces most closely, passes can run along the part, and a height band can be given. |
| **Flank finish** | The part is sliced by a level plane in the middle of a height band, and round that outline every wall gets a straight pass along Z with the ball leaning against it from the side it faces. Grooves and splines too narrow for the tool to stand over are cut along their length that way, each wall in its turn, with the rotaries still. Holes in the slice are left alone. || **Drilling** | Holes from a list, as canned cycles (drill G81, peck G83, chip break G73, ream G85, rigid tap G84) or with plain pecks where a cycle cannot run. |
| **Helical boring** | Holes larger than the tool, circled down and once round on the floor. |
| **Thread milling** | Internal 60° threads, right- or left-hand, single-point or with several rows of teeth, in a hole already cut. |

Each operation has its feeds (cutting and plunge feed, spindle speed and
direction), stock to leave, how passes are joined (retract to the clearance
plane, lift and slide when the pass ends are close, or stay at cutting height
when clear), and the largest rotary step a single block may turn. A slide is
only used where the lifted move clears the stock the earlier operations left;
every rapid is checked against the model first.

Simultaneous 5-axis also has a **crossover angle**: faces leaning more than
this are cut as outlines at each height, the tool held along the face, and
gentler faces as rings. **Depth per pass** leaves it empty for one pass to
the surface, as after roughing, or sets a depth for cutting down through the
stock in shells. Faces that lean further than the machine's B can reach
(undercuts, faces pointing down) are left as cut before, and the operation
reports how many there are and what share of the surface they are: they
need another set-up.

Roughing starts with the layers from above, the tool upright. What they
cannot take off (beside a tall part, where the holder would hit; under a
flange) is then cut with the table turned: the program tries the directions
the machine can be turned to, measures what each would take off from the
stock as the layers from above leave it, and cuts them best first, in layers
square to the tool, until one would take off less than is worth a turn. It
is set by two things under **Indexing**: **Index the part** (where from above
cannot reach, or from above only) and **Most index positions** (0 for as
many as are worth a turn). The operation lists each position with the angles
the table is turned to (B and C as they are posted), the side of the part
the tool comes in over, and what it took off, and says when more would have
taken stock off too. A position takes off at least what **Least stock for one
position** says: by default what 10 mm of a full-width pass one layer deep
takes off, since leaving it would cost a smaller tool far longer than the
turn costs. On a machine without rotaries nothing is indexed.

### Tools

A tool is its dimensions. **Tip to collet** is how far the tool tip is from
the collet: measure it on each tool as it is set up. Everything above it,
the collet nut and holder with their diameter and height, is kept clear of
the part just as the cutter is, which matters most when the tool leans. The
top of the collet should reach to where the holder enters the spindle;
above it the machine's spindle nose follows (Machine: collet to spindle).
A tapered ball's taper ends where it is as wide as its shank diameter, and
the flutes above that are the shank's width: a 1 mm tip at 4.68 degrees in a
6.35 mm shank tapers for 33.2 mm.

### Tool axis

For the simultaneous operations the cutter can be held: normal to the
surface, vertical (3-axis), tilted from the surface normal by a lead and a
lean, in a fixed direction, pointing away from or toward a point, or away
from or toward a line. The direction is smoothed along the path, and kept
away from the machine's limits and from the tilt where the two rotaries line
up: minimum and maximum tilt, and how long an azimuth is held.

**Lock the table within** is how far, in degrees, one tool direction may be
from the direction the tool would be swivelled to. Over a stretch of a pass
where one direction serves that close, B and C are held still and the tool
cuts as in 3-axis milling; where it has a turn to make from one such
stretch to the next, the tool comes out and turns in the link. A round
cutter held still is set on its point of contact with the surface, so the
cut is where the pass put it, not where the tool's tip happens to land. A
stretch is locked when it costs nothing (the tool has hardly a turn to make
at either end), when it is long, as over a flat, or when the swivelling it
saves is worth the two retracts (an axis wandering back and forth, or
spinning over a nearly flat patch). A surface that leans steadily further,
where no direction serves for long, is left swivelling; so is any point
where the tool held still would be into the surface or would not stand
clear (a wall beside it, the holder over a feature). The operation reports
the share of the cut that was locked. 0 locks nothing. Flats and straight
walls are where it does the most; a part detailed all over, such as a
sculpted head, stays almost entirely simultaneous. Passes cutting down
through stock in shells (**Depth per pass**) are not locked: they stand
where the strategy put them, off the surface, with no point of contact to
set the tool on.

### What keeps the tool out of trouble

- The tip, the flute and shank, and the holder are checked against the model
  at every point and on every move between one cut and the next, and against
  the chuck or fixture at every cut point, with the tool as it stands there:
  a holder tilted over the jaw tips reaches below its axis, and is seen to. A
  point that would collide is lifted until it is clear, or dropped when
  lifting does not help; the operation's statistics say how many of each.
- Where the table is locked, the cutter is asked of the engine to rest on
  its point of contact where it was placed and to stand clear there; a point
  where it does not is cut with the tool swivelling as it would have been
  with nothing locked.
- Between passes the tool travels at the clearance plane, above the stock,
  the model and the chuck. It rises to that plane only where the rise was
  found clear: straight up, or after backing out along its axis. Where it
  cannot rise, it goes straight from one backed-out position to the other
  when that move was found clear. A pass that would end where the tool could
  not be got out again, neither along its axis nor straight up, stops short
  of that point; one that would start there begins beyond it. The operation
  says how many points it gave up and where the first was, and a longer or
  slimmer tool, or another tool axis, is what reaches them. The first pass
  of a program has to be one the tool can come down onto from the clearance
  plane, since the program's first move is a rapid to where it is entered.
  The operation never sends the tool through anything.
- The stock left by the operations before is remembered, so passes over air
  where material is already gone are skipped. A move that would pass through
  stock left is made at the plunge feed from the top of it, never at rapid.
  A pass lying under more stock than the tool should plough through (**Most
  stock to enter**: twice the tool's diameter unless set) is left out, and
  the operation says how many points and what to do about it.
- A rotary that turns without end is brought back within half a turn of zero
  whenever it has wound up more than a turn and a half, standing at the
  clearance plane where the part turns freely under the tool.
- When the program is posted, every point is checked against the linear and
  rotary travels: the linear ones where the linear axes carry the tool (the
  spindle nose, a tool's length above the tip, or the head's centre: see the
  machine wizard). Anything outside is reported on the Program tab and as
  comments at the head of the G-code.

### The G-code

One dialect, Fanuc-style with TCP: `G21`, `G90`, `G17 G40 G49 G80`, the work
offset, `T.. M6`, `S.. M3`, then `G43.4 H..` (TCP) when the rotaries move and
`G43 H..` when they do not. Every motion line carries X Y Z and the rotary
words, with feeds in mm a minute or, when chosen, inverse time under `G93`.

**The toolpaths have not been proven on a machine.** Before the first cut of
any program from this, prove it out as you would any new program: graphics or
dry run, single block, feed override in hand, and a safe Z above the part.

## Tests

```
npm test
```

or `node --test test/*.test.mjs`. They cover the kinematics, the tools, the
mesh loading, the work setup, the settings checks, the toolpath stage, the
post-processor, the CPU engine, the GPU engine (when
`bin/cam-gpu-engine.exe` is present, including the two engines against each
other), a project saved as a file, and the server's API.

## Files

| File | What it is |
| --- | --- |
| `Start Five-Axis CAM.bat` | The launcher: checks Node is installed, adds the firewall rule the first time, starts the server and opens the page. |
| `server/server.mjs` | The server: the page and files, the JSON API, the job queue. |
| `server/jobs.mjs`, `server/store.mjs` | Jobs (generate, post) and the files under `data/`. |
| `server/bundle.mjs` | A project as one file, to save it or open it again. |
| `server/open-when-ready.mjs` | Opens the browser once the server is listening. |
| `engine/core/` | The CAM kernel in plain JavaScript modules: the mesh, tools, machine kinematics, setup, tool axis, the table lock, toolpath stage, linking, post-processor and the strategies. |
| `engine/core/cpu*.mjs` | The processor engine: the same queries as the CUDA engine, on a pool of threads. |
| `engine/core/backend.mjs` | Chooses the engine: the card when there is one, else the processor. |
| `engine/gpu/client.mjs` | Talks to the CUDA engine. |
| `gpu/src/` | The CUDA engine's sources (`kernels.cuh`, `engine.cu`). |
| `bin/cam-gpu-engine.exe` | The built CUDA engine. Rebuilt with `gpu\build.bat` or `npm run build`, which needs the CUDA Toolkit and the Visual Studio C++ build tools. |
| `web/` | The page: `app.js`, the viewer (`viewer.js`), the machine wizard (`machines.js`), the tools (`tools.js`), the operations (`operations.js`), the program (`program.js`), the model and workpiece tabs, and the style. |
| `lib/` | three.js r128 and OrbitControls, so the page works offline. |
| `tools/import-machine.mjs` | Makes the simulation's model of a machine from its STEP file. |
| `data/machine-models/` | The rules that cut a machine's STEP into the parts that move (`<machine>.parts.json`), and the model made from them. |
| `test/` | The test suite. |
| `yourMesh.stl` | A 3D scan (467,196 triangles) the program was tested on, and the part the timings under Run it were measured on. It is not needed to run the program. |
| `data/` | Your machines, tools and projects (made on the first run). |

## The machine's own model

The simulation draws a plain table, chuck and spindle unless the machine has
a model made from its CAD. To make one, write
`data/machine-models/<machine id>.parts.json`: the STEP file (its path from
the project folder) and the rules that say which parts ride on X, on Y, on
the cradle, on the chuck and on the Z slide (`bc-trunnion.parts.json` is an
example). Then run:

```
npm install --no-save occt-import-js
node tools/import-machine.mjs <machine id> --cache machine.cache.json
```

It reads the STEP (a large one takes minutes; `--cache` keeps the
tessellation so a change to the rules runs in seconds), lists any part no
rule placed, and writes `<machine id>.json` and `.bin`, which the page loads
for that machine. The STEP and the model are not kept in git.

## Limits

- Models are meshes (STL, OBJ). STEP files and surfaces are not read.
- The stock is remembered as cells 0.5 mm wide, so it is known no finer
  than that: beside a steep face it is an approximation, so some moves are
  fed that could have been rapid, and a pass may be left as buried that a
  smaller roughing tool would have reached: the operation says when that
  happens.
- Vertex normals are averaged across the edges of a mesh where the surface
  is concave, and across convex ones only where the faces meet at less than
  30°, so a flat reads flat to its edge while a tool still gets the
  bisector of an inside corner. A mesh faceted more coarsely than that is
  cut as the facets it has.
- What is worth an index position or a locked stretch is judged by rules of
  thumb (stock taken off, turning saved, length), not by the machine's own
  times; the settings on each operation override them. The positions tried
  for roughing are a fixed set (flat, and two-thirds and one-third of the
  way up, towards each face and corner of the stock), so a pocket that only
  another direction reaches is left for a smaller tool or for Roughing from
  the sides, and the finishing says how many points lie under what is left.
- There is the one G-code dialect; there is no post-processor editor.

## License

MIT: see `LICENSE`. Three small parts come from elsewhere and keep their own
terms, given in full in `THIRD_PARTY_LICENSES.md`: three.js and two Feather
icons, both MIT, and two closest-point routines from a textbook, used with
its credit. The machine importer uses occt-import-js (LGPL-2.1, built on Open
CASCADE), which is installed when it is wanted and is not part of the
program.

This project is not affiliated with any maker of CNC machines, controls or
CAM software. Product names in this documentation belong to their owners.

## History

The version before this one, a page that calculated in the browser, is in
the git history at commit `9feb81f`.
