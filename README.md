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

## Backup

The state before the redesign is the first git commit:

```
git checkout c23d20d -- .    # restore any original file
```
