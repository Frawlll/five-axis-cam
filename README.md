# Five-axis CAM

Browser-based 5-axis CAM for a BC trunnion machine posting TCP G-code
(tool tip programmed in workpiece coordinates, B about Y, C about Z).

## Run it

Easiest: double-click `index.html`. Everything works offline; no build step.

For background generation (recommended for big STLs), serve the folder once:

```
npx http-server -p 8080 -c-1
```

then open http://127.0.0.1:8080. Over http the toolpath engine runs in a Web
worker, so the UI never freezes; from `file://` it falls back to in-page
generation.

## Files

| File | What it is |
| --- | --- |
| `index.html` / `style.css` | App shell and theme |
| `app.js` | UI wiring, projects (IndexedDB), export, simulation |
| `viewer.js` | WebGL viewport (three.js): model, carved stock, toolpaths, tool |
| `cam.js` | CAM core: strategies, kinematics, collision check, G-code post |
| `stl.js` | STL parser and raycast/grid mesh |
| `cam-worker.js` | Worker side of toolpath generation |
| `lib/` | Vendored three.js r128 + OrbitControls (works offline) |
| `test-cam.js` | Test suite — `node test-cam.js` |

## Strategies

- Roughing: 3-axis Z levels, simultaneous 5-axis, indexed 3+2
- Finishing: simultaneous 5-axis, **5-axis spiral**, indexed 3+2,
  3-axis parallel, **waterline (constant Z)**

Spiral and waterline are new. Spiral orders the surface samples into one
continuous curve from the center out; waterline cuts constant-Z contours from
marching-squares extraction with bisection-refined wall placement.

## Collision checking

`toolContact` tests the tip/ball, the flute/shank (including taper growth),
and the holder body between the flute and the stickout against the mesh.
Lifted points are marked (`point.adjusted`) and drawn as red dots; the stats
bar reports collisions avoided per cutter part. The tool's **Holder Ø**
field feeds the holder check — set it to your actual holder diameter.

### Chuck / fixture (Stock tab)

The machine's own workholding is part of the collision world. Enter the
**Fixture Ø** and **top height above Z0** of the chuck, collet closer, or
jaws: it renders as a copper cylinder under the stock, is checked everywhere
the model is, vertical roughing stops one flute above its face, side passes
stop on top of it, and sampled finishes skip the grip zone. Leave the
diameter at 0 when there is no fixture under the part.

For a part standing in a chuck, the workflow that keeps the collet clear is
**Roughing · indexed 3+2** with **Clear stock in Z layers** on and the flute
length set to the depth you can safely open from the top: the vertical pass
opens only that much, then B indexes (up to your machine's B max) and the
sides are carved horizontally, clear of the chuck.

### Material memory (no air cutting)

Roughing keeps a running stock grid of what has already been carved: the
vertical opening eats into it first, every emitted side pass eats into it as
it goes, and any planned pass whose footprint holds no stock above its cut
plane is skipped. Stations that would only cut air never index C at all.
On a tall part in a chuck this typically removes ~90% of the side-pass
travel compared to blind full-ring machining.

Roughing layers follow shop practice: each Z level is cut flat (pass, step
over, pass...), opened by one vertical plunge at plunge feed, and Z only
steps down after the layer is finished. Bulk stock removal steps down by the
stepdown alone — the flute length does not throttle facing — while flute and
holder checks stay active against what remains (the model and the fixture).
Areas too narrow for the tool are left standing for the finishing toolpath.

## Backup

The state before the redesign is the first git commit:

```
git checkout c23d20d -- .    # restore any original file
```
