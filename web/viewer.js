// The 3D view: the model, the stock, the work zero, toolpaths and the
// tool, either as the part sits (work view) or as the machine sees it
// (the part swings on the table while the tool stays over it).
//
// The work axes, the X Y Z of the program, are shown twice: as arrows from
// the work zero, drawn over the part so they can be followed through it,
// and as a small guide in the corner of the view that turns with the camera.
//
// One toolpath can be played: the tool moves along it in the time the
// machine would take, times over; the path ahead of the tool is drawn in
// the operation's colour and disappears behind it as it is cut; and the
// stock, as cells (stock.js), is shown being cut away.

/* global THREE */
import { detectHole } from "./pick.js";

const Z = new THREE.Vector3(0, 0, 1);
// The work axes: letter, colour, direction.
const AXES = [
  ["X", "#ff5f5f", new THREE.Vector3(1, 0, 0)],
  ["Y", "#4ade80", new THREE.Vector3(0, 1, 0)],
  ["Z", "#60a5fa", new THREE.Vector3(0, 0, 1)],
];

const SVG = "http://www.w3.org/2000/svg";
const REACH = 40;  // an axis's length in the guide
// The pivot of each table rotary, drawn through the machine with its letter.
const ROTARY = 0xf0abfc;

// The machine axis a rotary turns about, in words: Y, -Z, or the direction
// itself when it lies along none of them.
function machineAxis(axis) {
  const vector = Array.from(axis || [], Number);
  const length = Math.hypot(...vector);
  if (!(length > 0)) return "no direction";
  const unit = vector.map((value) => value / length);
  const names = ["X", "Y", "Z"];
  for (let at = 0; at < 3; at += 1) {
    if (Math.abs(Math.abs(unit[at]) - 1) < 1e-6) return unit[at] > 0 ? names[at] : `-${names[at]}`;
  }
  return `(${unit.map((value) => Number(value.toFixed(3))).join(", ")})`;
}
const BACK = 17;   // the mark for its other direction

// X, Y and Z as arrows in a corner of the view, the way the camera sees the
// work axes now. Whichever points at the viewer is drawn last, on top. A
// letter is a button: look along that axis.
class AxesGuide {
  constructor(container, lookFrom) {
    const make = (tag, attrs, text) => {
      const element = document.createElementNS(SVG, tag);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      if (text) element.textContent = text;
      return element;
    };
    this.svg = make("svg", { class: "axes", viewBox: "-56 -56 112 112" });
    container.appendChild(this.svg);
    this.order = "";
    this.items = AXES.map(([letter], index) => {
      const shade = `axis-${letter.toLowerCase()}`;
      const label = make("text", { class: shade, "text-anchor": "middle", role: "button", tabindex: 0, "aria-label": `Look along ${letter}` }, letter);
      label.appendChild(make("title", {}, `Look along ${letter}: click again for the other side`));
      const act = () => lookFrom(index);
      label.addEventListener("click", act);
      label.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          act();
        }
      });
      return {
        label,
        depth: 0,
        parts: [make("line", { class: `${shade} back` }), make("circle", { class: `${shade} back`, r: 2.6 }), make("line", { class: shade }), make("polygon", { class: shade, points: "1,0 -8,-4.5 -8,4.5" }), label],
      };
    });
    this.stack();
  }

  // directions: the three axes in camera space (x to the right, y up, z
  // towards the viewer), unit length.
  update(directions) {
    this.items.forEach((item, index) => {
      const d = directions[index];
      item.depth = d.z;
      const [back, dot, line, head, label] = item.parts;
      // The view is y down, the camera y up.
      const x = d.x * REACH;
      const y = -d.y * REACH;
      const backX = -d.x * BACK;
      const backY = d.y * BACK;
      back.setAttribute("x2", backX);
      back.setAttribute("y2", backY);
      dot.setAttribute("cx", backX);
      dot.setAttribute("cy", backY);
      line.setAttribute("x2", x);
      line.setAttribute("y2", y);
      head.setAttribute("transform", `translate(${x} ${y}) rotate(${(Math.atan2(y, x) * 180) / Math.PI})`);
      // The letter sits past the tip, or pushed off the centre when the axis
      // points at the viewer.
      const reach = Math.hypot(x, y);
      const k = reach > 1e-6 ? Math.max(1.2, 14 / reach) : 0;
      label.setAttribute("x", x * k);
      label.setAttribute("y", y * k);
    });
    this.stack();
  }

  // SVG paints in document order: the axis nearest the viewer goes last.
  stack() {
    const order = this.items.map((item, index) => [item.depth, index]).sort((a, b) => a[0] - b[0]).map(([, index]) => index);
    const key = order.join("");
    if (key === this.order) return;
    this.order = key;
    for (const index of order) for (const part of this.items[index].parts) this.svg.appendChild(part);
  }
}

export class Viewer {
  constructor(container) {
    this.container = container;
    this.machine = null;
    // The tips of the chuck jaws in work coordinates: as far below the work
    // zero as the set-up says (its `aboveJaws`), on the zero when it says nothing.
    this.jawTips = 0;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1b1f26);
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000);
    this.camera.up.set(0, 0, 1);  // Z is up, as on the machine
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    container.appendChild(this.renderer.domElement);
    const controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.1;
    this.controls = controls;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x404040, 1.0));
    const key = new THREE.DirectionalLight(0xffffff, 0.8);
    key.position.set(1, 2, 1.5);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.3);
    fill.position.set(-1, -1, 0.5);
    this.scene.add(fill);

    // The floor grid, fixed to the machine.
    this.floor = new THREE.Group();
    this.scene.add(this.floor);
    // The machine's own CAD model, when it has one (loadMachineModel).
    this.cad = null;
    this.cadId = null;
    // Everything the X/Y table carries: the trunnion, the chuck, the part.
    // In the machine view it slides under a spindle that only rises and falls.
    this.machineGroup = new THREE.Group();
    this.scene.add(this.machineGroup);
    // The table turns about the pivot with the first table rotary.
    this.table = new THREE.Group();
    this.machineGroup.add(this.table);
    // The chuck: jaws that turn with the part, under every table rotary.
    this.chuck = new THREE.Group();
    this.machineGroup.add(this.chuck);
    // Everything in work coordinates: the part and its toolpaths.
    this.work = new THREE.Group();
    this.machineGroup.add(this.work);
    // The work axes from the work zero, sized to the part in scaleAxes.
    this.zeroAxes = this.buildAxes();
    this.work.add(this.zeroAxes);
    this.guide = new AxesGuide(container, (index) => this.lookFrom(index));
    // What the corner guide shows: the part's axes, or, while the table is
    // moving, the machine's.
    this.axesNote = document.createElement("div");
    this.axesNote.className = "axes-note";
    container.appendChild(this.axesNote);
    this.modelExtent = 0;
    this.stockExtent = 0;
    this.axesOpacity = -1;
    this.tween = null;
    this.frameDistance = 0;
    this.scratch = { turn: new THREE.Quaternion(), directions: AXES.map(() => new THREE.Vector3()) };
    controls.addEventListener("start", () => {
      this.tween = null;
    });

    this.holeGroup = null;
    this.pickCallback = null;
    this.raycaster = new THREE.Raycaster();
    let downAt = null;
    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", (event) => {
      if (event.button === 0 && this.pickCallback) downAt = [event.clientX, event.clientY];
    });
    canvas.addEventListener("pointerup", (event) => {
      if (!downAt || !this.pickCallback || event.button !== 0) return;
      const moved = Math.hypot(event.clientX - downAt[0], event.clientY - downAt[1]);
      downAt = null;
      if (moved > 4 || !this.modelObject) return;
      const rect = canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
      this.raycaster.setFromCamera(ndc, this.camera);
      const hits = this.raycaster.intersectObject(this.modelObject, false);
      if (!hits.length) return this.pickCallback(null);
      const pos = this.modelObject.geometry.attributes.position.array;
      const hole = detectHole(pos, hits[0].faceIndex, this.originShift);
      this.pickCallback(hole);
    });

    this.toolpaths = [];
    this.modelObject = null;
    this.stockObject = null;
    this.tool = null;
    this.toolShapes = {};
    this.toolCache = new Map();
    this.mode = "work";
    this.originShift = [0, 0, 0];
    this.lastPoint = null;
    this.lastAngles = null;
    this.toolKey = null;
    this.tracked = null;
    this.trackedKey = null;
    this.trackedShown = true;
    // The toolpaths turned off in the view, by the key each was added under.
    this.hiddenToolpaths = new Set();
    this.sim = null;
    this.clock = null;
    this.followTool = false;
    this.showRapids = false;
    this.stockCells = null;
    this.cutter = null;
    this.cuttingNow = false;
    this.fxClock = null;
    this.chips = this.buildChips();
    // A tool is drawn at least this wide, in millimetres: a thin one is hard to see.
    this.resize();
    // The panel next door changes height with its content; keep the view sized to its box.
    if (window.ResizeObserver) new ResizeObserver(() => this.resize()).observe(container);
    window.addEventListener("resize", () => this.resize());
    const loop = (now) => {
      requestAnimationFrame(loop);
      this.stepView();
      this.stepSimulation(now);
      this.stepEffects(now);
      if (this.followTool && this.tool && this.tool.visible) this.controls.target.lerp(this.tool.position, 0.12);
      controls.update();
      this.updateAxes();
      this.renderer.render(this.scene, this.camera);
    };
    loop();
  }

  resize() {
    const { clientWidth, clientHeight } = this.container;
    if (!clientWidth || !clientHeight) return;
    this.camera.aspect = clientWidth / clientHeight;
    this.camera.updateProjectionMatrix();
    // The canvas takes the container's size on the page whatever the
    // screen's pixel ratio, which can change with the display's zoom.
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(clientWidth, clientHeight);
  }

  // Fit a box from any turn of the table: far enough that the sphere
  // around it is in view.
  frame(center, size) {
    this.resize();
    const radius = Math.hypot(size[0], size[1], size[2]) / 2 || 20;
    const halfHeight = (this.camera.fov * Math.PI) / 360;
    const halfWidth = Math.atan(Math.tan(halfHeight) * this.camera.aspect);
    const distance = (radius * 1.12) / Math.sin(Math.min(halfHeight, halfWidth));
    const direction = new THREE.Vector3(0.62, -0.68, 0.5).normalize();
    this.camera.position.set(center[0] + direction.x * distance, center[1] + direction.y * distance, center[2] + direction.z * distance);
    this.camera.near = Math.max(0.1, distance / 200);
    this.camera.far = distance * 60;
    this.camera.updateProjectionMatrix();
    this.controls.target.set(center[0], center[1], center[2]);
    this.controls.update();
    // The axes at the work zero are shown from here out, not closer in.
    this.tween = null;
    this.frameDistance = distance;
  }

  // Arrows of unit length from the work zero along X, Y and Z, each with its
  // letter at the tip, drawn over the part: they can be followed through it.
  buildAxes() {
    const group = new THREE.Group();
    for (const [letter, colour, direction] of AXES) {
      const arrow = new THREE.ArrowHelper(direction, new THREE.Vector3(), 1, colour, 0.14, 0.08);
      for (const material of [arrow.line.material, arrow.cone.material]) {
        material.depthTest = false;
        material.transparent = true;
      }
      arrow.line.renderOrder = 20;
      arrow.cone.renderOrder = 20;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: Viewer.letterTexture(letter, colour), depthTest: false, transparent: true }));
      sprite.position.copy(direction).multiplyScalar(1.32);
      sprite.scale.set(0.22, 0.22, 1);
      sprite.renderOrder = 21;
      group.add(arrow, sprite);
    }
    return group;
  }

  // A letter as a texture for a sprite, outlined against anything behind it.
  static letterTexture(letter, colour) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const context = canvas.getContext("2d");
    context.font = "600 84px 'Segoe UI', system-ui, sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.lineJoin = "round";
    context.lineWidth = 14;
    context.strokeStyle = "rgba(20, 23, 28, 0.9)";
    context.strokeText(letter, 64, 68);
    context.fillStyle = colour;
    context.fillText(letter, 64, 68);
    return new THREE.CanvasTexture(canvas);
  }

  // The arrows are sized to what is shown: a share of its largest side.
  scaleAxes() {
    this.zeroAxes.scale.setScalar(Math.max(10, Math.max(this.modelExtent, this.stockExtent) * 0.45));
  }

  // The corner guide shows the work axes as the camera sees them now, or,
  // while the table is moving, the machine's, still, to compare the table's
  // turning with: the arrows on the part travel with it. Those at the work
  // zero step back when the view is in closer than the part was framed at,
  // where they would lie across it.
  updateAxes() {
    const { turn, directions } = this.scratch;
    turn.copy(this.camera.quaternion).invert();
    const frame = this.mode === "machine" ? null : this.work.quaternion;
    AXES.forEach(([, , axis], index) => {
      directions[index].copy(axis);
      if (frame) directions[index].applyQuaternion(frame);
      directions[index].applyQuaternion(turn);
    });
    this.guide.update(directions);
    this.noteAxes();
    const zoom = this.camera.position.distanceTo(this.controls.target) / (this.frameDistance || 1);
    const opacity = Math.max(0, Math.min(1, (zoom - 0.4) / 0.3));
    if (opacity === this.axesOpacity) return;
    this.axesOpacity = opacity;
    this.zeroAxes.visible = opacity > 0.01;
    this.zeroAxes.traverse((object) => {
      if (object.material) object.material.opacity = opacity;
    });
  }

  // The corner guide's caption: whose axes it shows, and which machine axis
  // each table rotary pivots about.
  noteAxes() {
    const machine = this.machine;
    const table = machine && machine.chain ? machine.chain.filter((rotary) => rotary.mount === "table") : [];
    let text = "Part axes: the program's X Y Z, as the camera sees them";
    if (this.mode === "machine") {
      text = table.length
        ? `Machine axes, still while the table turns: ${table.map((rotary) => `${rotary.letter} pivots about ${machineAxis(rotary.axis)}`).join(", ")}`
        : "Machine axes: the program's X Y Z, as the camera sees them";
    }
    if (text !== this.axesNote.textContent) this.axesNote.textContent = text;
  }

  // The camera eased round to look along a work axis, from its positive side
  // or, already there, from its negative one.
  lookFrom(index) {
    const offset = this.camera.position.clone().sub(this.controls.target).normalize();
    const direction = AXES[index][2].clone();
    // With the table moving the guide holds the machine's axes.
    if (this.mode !== "machine") direction.applyQuaternion(this.work.quaternion);
    if (offset.dot(direction) > 0.98) direction.negate();
    if (index === 2) {
      // Straight down or up leaves the view without a top: a hair towards -Y
      // puts +Y at the top of the screen.
      direction.y -= 0.04;
      direction.normalize();
    }
    this.tween = { offset, turn: new THREE.Quaternion().setFromUnitVectors(offset, direction), distance: this.camera.position.distanceTo(this.controls.target), start: performance.now() };
  }

  stepView() {
    const tween = this.tween;
    if (!tween) return;
    const t = Math.min(1, (performance.now() - tween.start) / 400);
    const eased = 1 - (1 - t) ** 3;
    this.camera.position.copy(tween.offset).applyQuaternion(new THREE.Quaternion().slerp(tween.turn, eased)).multiplyScalar(tween.distance).add(this.controls.target);
    if (t === 1) this.tween = null;
  }

  setMachine(machine) {
    this.machine = machine;
    this.tableKey = null;
    this.drawTable();
    this.applyTable();
  }

  // The spindle above the collet of every tool drawn ({ gap, diameter } in
  // millimetres, from the machine's settings). Without a diameter it is
  // drawn to suit the holder.
  setSpindle(spindle) {
    this.spindle = { gap: (spindle && spindle.gap) || 0, diameter: (spindle && spindle.diameter) || 0 };
    this.toolKey = null;
  }

  // The table drawn again only when what it shows has changed: the machine,
  // its rotaries, the pivot, the jaw tips or the stock.
  syncTable() {
    const machine = this.machine;
    const key = JSON.stringify([machine && machine.id, machine && machine.chain, machine && machine.pivot, this.jawTips, this.stockInfo]);
    if (key === this.tableKey) return;
    this.tableKey = key;
    this.drawTable();
  }

  // The rotary table as a disc on a cradle about the pivot, over a base and
  // a grid. Anything drawn before is taken away first.
  drawTable() {
    // What was drawn is taken away first, its geometry and letter textures with it.
    const dispose = (object) => {
      if (object.geometry) object.geometry.dispose();
      if (object.material && object.material.map) object.material.map.dispose();
    };
    this.table.traverse(dispose);
    if (this.ground) {
      this.machineGroup.remove(this.ground);
      this.ground.traverse(dispose);
    }
    this.floor.traverse(dispose);
    this.floor.clear();
    this.table.clear();
    this.chuck.clear();
    this.ground = new THREE.Group();
    this.machineGroup.add(this.ground);
    const machine = this.machine;
    const pivot = machine && machine.pivot ? machine.pivot : [0, 0, 0];
    this.table.position.set(pivot[0], pivot[1], pivot[2]);
    const metal = () => new THREE.MeshStandardMaterial({ color: 0x6b7280, metalness: 0.6, roughness: 0.4 });
    const dark = () => new THREE.MeshStandardMaterial({ color: 0x374151, roughness: 0.8 });
    // The machine's own model, when there is one, stands in for the disc,
    // the jaws, the cradle and the base.
    const cad = this.cad;
    if (cad) this.closeJaws();
    if (machine && machine.chain && machine.chain.length && !cad) {
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(60, 60, 8, 64), metal());
      disc.rotation.x = Math.PI / 2;
      disc.position.set(0, 0, -4);
      this.table.add(disc);
      // Jaws standing up from the disc to the jaw tips, either side of the
      // stock, as on a trunnion holding a part between them. They are the
      // part's and turn with it.
      const jawHeight = this.jawTips - pivot[2];
      if (jawHeight > 5) {
        const stock = this.stockInfo;
        const centre = stock ? [(stock.min[0] + stock.max[0]) / 2 - pivot[0], (stock.min[1] + stock.max[1]) / 2 - pivot[1]] : [0, 0];
        const halfY = stock ? (stock.max[1] - stock.min[1]) / 2 : 45;
        const length = stock ? Math.max(60, (stock.max[0] - stock.min[0]) * 0.9) : 90;
        for (const side of [-1, 1]) {
          const jaw = new THREE.Mesh(new THREE.BoxGeometry(length, 14, jawHeight), metal());
          jaw.position.set(centre[0], centre[1] + side * (halfY + 12), jawHeight / 2);
          this.chuck.add(jaw);
        }
      }
      // The cradle the table swings in: an upright at each end of the axis
      // of the rotary bolted to the machine, standing on the base.
      const base = machine.chain.find((rotary) => rotary.mount === "table");
      const along = new THREE.Vector3(base.axis[0], base.axis[1], base.axis[2]).normalize();
      for (const side of [-1, 1]) {
        const arm = new THREE.Mesh(new THREE.BoxGeometry(36, 36, 96), metal());
        arm.position.set(pivot[0] + along.x * side * 118, pivot[1] + along.y * side * 118, pivot[2] - 52);
        this.ground.add(arm);
      }
    }
    if (!cad) {
      const base = new THREE.Mesh(new THREE.BoxGeometry(300, 300, 10), dark());
      base.position.set(pivot[0], pivot[1], pivot[2] - 90);
      this.ground.add(base);
    }
    const grid = new THREE.GridHelper(600, 60, 0x4b5563, 0x2b313b);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(pivot[0], pivot[1], pivot[2] + (cad ? cad.floor - 0.5 : -84.9));
    this.floor.add(grid);
    // The pivot of each table rotary as an arrow through the machine, its
    // letter at the positive end: the one bolted to the machine stands still,
    // each one it carries turns with those before it. A carried one is the
    // part's own axis, so it is drawn from under the chuck to above the stock.
    if (machine && machine.chain) {
      machine.chain.filter((rotary) => rotary.mount === "table").forEach((rotary, index) => {
        const axis = new THREE.Vector3(rotary.axis[0], rotary.axis[1], rotary.axis[2]).normalize();
        const stock = this.stockInfo;
        const before = index ? 72 : 164;
        const after = index ? (stock ? stock.max[2] - pivot[2] + 26 : 104) : 164;
        const start = index ? new THREE.Vector3() : new THREE.Vector3(pivot[0], pivot[1], pivot[2]);
        const arrow = new THREE.ArrowHelper(axis, new THREE.Vector3(), before + after, ROTARY, 15, 8);
        for (const material of [arrow.line.material, arrow.cone.material]) {
          material.depthTest = false;
          material.transparent = true;
        }
        arrow.line.renderOrder = 19;
        arrow.cone.renderOrder = 19;
        arrow.position.copy(start).addScaledVector(axis, -before);
        const letter = new THREE.Sprite(new THREE.SpriteMaterial({ map: Viewer.letterTexture(rotary.letter, "#f0abfc"), depthTest: false, transparent: true }));
        letter.position.copy(start).addScaledVector(axis, after + 18);
        letter.scale.set(24, 24, 1);
        letter.renderOrder = 19;
        (index ? this.table : this.ground).add(arrow, letter);
      });
    }
  }

  applyTable(angles = null) {
    this.poseTable(angles);
    this.placeCad();
  }

  // The part (in work coordinates) swung to the rotary angles of the pose
  // being shown: the table rotaries turn it about the pivot, the one carrying
  // the part first and the one bolted to the machine last, as in machine.mjs.
  poseTable(angles = null) {
    const machine = this.machine;
    const pivot = machine && machine.pivot ? machine.pivot : [0, 0, 0];
    this.machineGroup.position.set(0, 0, 0);
    this.work.position.set(0, 0, 0);
    this.work.quaternion.identity();
    this.table.quaternion.identity();
    this.chuck.position.set(pivot[0], pivot[1], pivot[2]);
    this.chuck.quaternion.identity();
    if (this.mode !== "machine" || !angles || !machine || !machine.chain) return;
    const table = machine.chain.filter((rotary) => rotary.mount === "table");
    const matrix = new THREE.Matrix4();
    const move = (m) => matrix.premultiply(m);
    move(new THREE.Matrix4().makeTranslation(-pivot[0], -pivot[1], -pivot[2]));
    for (let index = table.length - 1; index >= 0; index -= 1) {
      const rotary = table[index];
      const axis = new THREE.Vector3(rotary.axis[0], rotary.axis[1], rotary.axis[2]).normalize();
      move(new THREE.Matrix4().makeRotationAxis(axis, -(angles[rotary.letter] || 0) * (Math.PI / 180)));
    }
    move(new THREE.Matrix4().makeTranslation(pivot[0], pivot[1], pivot[2]));
    matrix.decompose(this.work.position, this.work.quaternion, new THREE.Vector3());
    // The chuck is the part's, so it turns with it; the cradle and the disc
    // only with the rotary bolted to the machine.
    this.chuck.quaternion.copy(this.work.quaternion);
    const first = table[0];
    if (first) {
      const axis = new THREE.Vector3(first.axis[0], first.axis[1], first.axis[2]).normalize();
      this.table.quaternion.setFromAxisAngle(axis, -(angles[first.letter] || 0) * (Math.PI / 180));
    }
  }

  // The machine's model as the pose has it. The table's parts ride with it:
  // the frame and the trunnion with X and Y, the cradle turning with the
  // first rotary, the chuck with both. Only X carries the X carriage. The
  // frame and the gantry stand still and are shown in the machine view only,
  // where the spindle stays over the pivot; in the STEP it stood `offset`
  // from it, with the table where the frame was drawn.
  placeCad() {
    const cad = this.cad;
    if (!cad) return;
    const pivot = this.machine && this.machine.pivot ? this.machine.pivot : [0, 0, 0];
    const machineView = this.mode === "machine";
    for (const group of [cad.groups.y, cad.groups.b, cad.groups.c]) group.position.set(pivot[0], pivot[1], pivot[2]);
    cad.groups.b.quaternion.copy(this.table.quaternion);
    cad.groups.c.quaternion.copy(this.chuck.quaternion);
    const slide = this.machineGroup.position;
    cad.groups.bed.position.set(pivot[0] - cad.offset[0], pivot[1] - cad.offset[1], pivot[2]);
    cad.groups.x.position.set(pivot[0] + slide.x, pivot[1] - cad.offset[1], pivot[2]);
    cad.groups.bed.visible = machineView;
    cad.groups.x.visible = machineView;
    this.floor.visible = !machineView;
  }

  // The jaws closed on the stock: each moved along its line to the axis
  // until it meets the stock's side.
  closeJaws() {
    const stock = this.stockInfo;
    let radius = null;
    if (stock) radius = stock.shape === "cylinder" ? stock.diameter / 2 : Math.min(stock.max[0] - stock.min[0], stock.max[1] - stock.min[1]) / 2;
    for (const { mesh, direction, inner } of this.cad.jaws) {
      const move = radius === null ? 0 : radius - inner;
      mesh.position.set(direction[0] * move, direction[1] * move, 0);
    }
  }

  // The machine's CAD model (tools/import-machine.mjs), if the server has one
  // for this machine, in place of the drawn table.
  async loadMachineModel(id) {
    if (id === this.cadId) return;
    this.cadId = id;
    let cad = null;
    if (id) {
      try {
        const name = `/machine-models/${encodeURIComponent(id)}`;
        const manifestResponse = await fetch(`${name}.json`);
        if (manifestResponse.ok) {
          const manifest = await manifestResponse.json();
          const buffer = await (await fetch(`${name}.bin`)).arrayBuffer();
          if (this.cadId !== id) return;
          cad = Viewer.buildCad(manifest, buffer);
        }
      } catch (error) {
        console.warn("The machine's model could not be loaded.", error);
      }
    }
    if (this.cadId !== id) return;
    this.setCad(cad);
  }

  // The groups of the model as meshes, each about its origin: the table's
  // about the pivot, the spindle's about its nose.
  static buildCad(manifest, buffer) {
    const groups = {};
    for (const name of ["bed", "x", "y", "b", "c", "spindle", "zslide"]) groups[name] = new THREE.Group();
    const jaws = [];
    let floor = 0;
    for (const part of manifest.parts) {
      const geometry = new THREE.BufferGeometry();
      const positions = new Float32Array(buffer, part.positionOffset, part.vertices * 3);
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer, part.indexOffset, part.indices), 1));
      if (!part.flat) geometry.computeVertexNormals();
      const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(...part.colour), metalness: 0.35, roughness: 0.55, flatShading: Boolean(part.flat) });
      const mesh = new THREE.Mesh(geometry, material);
      groups[part.group].add(mesh);
      if (part.jaw) jaws.push({ mesh, ...part.jaw });
      if (part.group === "y") for (let k = 2; k < positions.length; k += 3) floor = Math.min(floor, positions[k]);
    }
    return {
      groups,
      jaws,
      floor,
      offset: [manifest.spindle[0] - manifest.pivot[0], manifest.spindle[1] - manifest.pivot[1]],
    };
  }

  setCad(cad) {
    if (this.cad) {
      for (const group of Object.values(this.cad.groups)) {
        if (group.parent) group.parent.remove(group);
        group.traverse((object) => {
          if (object.geometry) object.geometry.dispose();
          if (object.material) object.material.dispose();
        });
      }
    }
    this.cad = cad;
    if (cad) {
      this.scene.add(cad.groups.bed, cad.groups.x);
      this.machineGroup.add(cad.groups.y, cad.groups.b, cad.groups.c);
    }
    this.tableKey = null;
    this.toolKey = null;
    this.syncTable();
    this.applyTable(this.lastAngles || null);
    if (this.tool && this.lastPoint) this.showTool(this.lastPoint, this.lastAngles);
  }

  setMode(mode) {
    this.mode = mode;
    this.applyTable(this.lastAngles || null);
    if (this.tool && this.lastPoint) this.showTool(this.lastPoint, this.lastAngles);
  }

  // positions: Float32Array, 9 floats per triangle; normals the same.
  setModel(positions, normals) {
    if (this.modelObject) {
      this.work.remove(this.modelObject);
      this.modelObject.geometry.dispose();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    if (normals && normals.length === positions.length) geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    else geometry.computeVertexNormals();
    const material = new THREE.MeshStandardMaterial({ color: 0x9aa7b8, metalness: 0.15, roughness: 0.65, side: THREE.DoubleSide });
    this.modelObject = new THREE.Mesh(geometry, material);
    this.modelObject.position.set(-this.originShift[0], -this.originShift[1], -this.originShift[2]);
    this.work.add(this.modelObject);
    // Its largest side, for sizing the axes.
    let extent = 0;
    for (let axis = 0; axis < 3; axis += 1) {
      let low = Infinity;
      let high = -Infinity;
      for (let at = axis; at < positions.length; at += 3) {
        if (positions[at] < low) low = positions[at];
        if (positions[at] > high) high = positions[at];
      }
      extent = Math.max(extent, high - low);
    }
    this.modelExtent = Number.isFinite(extent) ? extent : 0;
    this.scaleAxes();
  }

  setOrigin(origin) {
    // The viewer works in work coordinates; the model comes in placed
    // model coordinates, so it shifts by the work zero.
    this.originShift = origin || [0, 0, 0];
    if (this.modelObject) this.modelObject.position.set(-this.originShift[0], -this.originShift[1], -this.originShift[2]);
  }

  setPickMode(active, callback = null) {
    this.pickCallback = active ? callback : null;
    this.renderer.domElement.style.cursor = active ? "crosshair" : "";
  }

  setHoleHighlights(holes = [], { diameter = 6, top = 0, depth = 5 } = {}) {
    if (this.holeGroup) {
      this.work.remove(this.holeGroup);
      this.holeGroup.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
      });
      this.holeGroup = null;
    }
    if (!holes || !holes.length) return;
    const group = new THREE.Group();
    const radius = Math.max(0.25, Number(diameter) / 2 || 3);
    const fillMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide });
    const ringMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
    for (const hole of holes) {
      const x = Number(hole.x), y = Number(hole.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const zTop = Number.isFinite(Number(hole.top)) ? Number(hole.top) : top;
      const zBot = Number.isFinite(Number(hole.bottom)) ? Number(hole.bottom) : zTop - (Number.isFinite(Number(hole.depth)) ? Number(hole.depth) : depth);
      const h = Math.max(0.5, zTop - zBot);
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, h, 32, 1, true), fillMat);
      cyl.rotation.x = Math.PI / 2;
      cyl.position.set(x, y, (zTop + zBot) / 2);
      group.add(cyl);
      for (const z of [zTop, zBot]) {
        const pts = [];
        for (let k = 0; k <= 32; k += 1) {
          const a = (k / 32) * Math.PI * 2;
          pts.push(new THREE.Vector3(x + radius * Math.cos(a), y + radius * Math.sin(a), z));
        }
        group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), ringMat));
      }
    }
    this.holeGroup = group;
    this.work.add(group);
  }

  // A translucent box or cylinder for the stock, in work coordinates.
  setStock(stock) {
    // The same stock as is drawn: nothing to do.
    const key = JSON.stringify(stock);
    if (key === this.stockKey) return;
    this.stockKey = key;
    if (this.stockObject) {
      this.work.remove(this.stockObject);
      this.stockObject.geometry.dispose();
      this.stockObject = null;
    }
    if (!stock) {
      this.stockInfo = null;
      this.stockExtent = 0;
      this.scaleAxes();
      return;
    }
    const size = [stock.max[0] - stock.min[0], stock.max[1] - stock.min[1], stock.max[2] - stock.min[2]];
    const material = new THREE.MeshStandardMaterial({ color: 0xf0b429, transparent: true, opacity: 0.16, depthWrite: false });
    let object;
    if (stock.shape === "cylinder") object = new THREE.Mesh(new THREE.CylinderGeometry(stock.diameter / 2, stock.diameter / 2, size[2], 64), material);
    else object = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), material);
    object.position.set(stock.min[0] + size[0] / 2, stock.min[1] + size[1] / 2, stock.min[2] + size[2] / 2);
    if (stock.shape === "cylinder") object.rotation.x = Math.PI / 2;
    this.stockObject = object;
    this.stockInfo = stock;
    this.stockExtent = Math.max(size[0], size[1], size[2]);
    this.scaleAxes();
    this.work.add(object);
    this.syncTable();
  }

  // shapes: by tool id, the spheres and frustums the engine checks against
  // ({ primitives, info } from toolShape).
  setToolShapes(shapes) {
    this.toolShapes = shapes || {};
    this.toolCache.clear();
    this.toolKey = null;
    if (this.tool && this.lastPoint) this.showTool(this.lastPoint, this.lastAngles);
  }

  // A line of segments, each coloured at both ends.
  lines(positions, colors) {
    if (!positions.length) return new THREE.Object3D();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    return new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ vertexColors: true }));
  }

  // rows: Float32Array, 10 floats per point (x y z i j k B C feed move).
  // `key` names the toolpath among those turned off (setHiddenToolpaths).
  // Colour: cut orange, lead yellow, rapid blue, lifted cut red. The rapids
  // are a line of their own, shown or hidden as a whole, on top of whether
  // the toolpath itself is shown.
  addToolpath(rows, color = 0xff7a1a, key = null) {
    const shown = !this.hiddenToolpaths.has(key);
    const split = Viewer.split(rows, new THREE.Color(color), new THREE.Color(0xf5d90a), new THREE.Color(0xff2d2d), null);
    const object = this.lines(split.lines, split.colors);
    object.userData.key = key;
    object.userData.rows = rows;
    object.userData.shown = shown;
    object.visible = shown;
    this.work.add(object);
    this.toolpaths.push(object);
    if (split.fast.length) {
      const races = this.lines(split.fast, split.fastColors);
      races.userData.rapid = true;
      races.userData.key = key;
      races.userData.rows = rows;
      races.userData.shown = shown;
      races.visible = shown && this.showRapids;
      this.work.add(races);
      this.toolpaths.push(races);
    }
    return object;
  }

  // The toolpaths that should be drawn, by key with the points each is
  // drawn from. One already drawn from the same points stays exactly as it
  // is, so the view does not blink; the rest go, and the missing ones are
  // added.
  retainToolpaths(wanted, color = 0xff7a1a) {
    const keep = new Set();
    for (const object of this.toolpaths) {
      if (object.userData.rows && object.userData.rows === wanted.get(object.userData.key)) keep.add(object);
      else {
        this.work.remove(object);
        if (object.geometry) object.geometry.dispose();
        if (object.material) object.material.dispose();
      }
    }
    this.toolpaths = this.toolpaths.filter((object) => keep.has(object));
    const drawn = new Set(this.toolpaths.map((object) => object.userData.key));
    for (const [key, rows] of wanted) {
      if (!drawn.has(key)) this.addToolpath(rows, color, key);
    }
  }

  // The toolpath being played, in place of its plain line: what is still to
  // be cut, in the operation's colour, and the rapids apart. It disappears
  // behind the tool as it is cut, so the stock it leaves can be seen; a
  // short line joins the tool to the next point.
  trackToolpath(rows, color = 0xff7a1a, key = null) {
    this.untrack();
    this.trackedKey = key;
    this.trackedShown = !this.hiddenToolpaths.has(key);
    const split = Viewer.split(rows, new THREE.Color(color), new THREE.Color(0xffc53d), new THREE.Color(0xff5a2d));
    const ahead = this.lines(split.lines, split.colors);
    const races = this.lines(split.fast, split.fastColors);
    races.userData.rapid = true;
    ahead.visible = this.trackedShown;
    races.visible = this.trackedShown && this.showRapids;
    const head = this.lines([0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1]);
    head.frustumCulled = false;
    head.visible = false;
    for (const object of [ahead, races, head]) {
      this.work.add(object);
      object.frustumCulled = false;
    }
    const { cutBefore, fastBefore } = split;
    this.tracked = {
      ahead,
      races,
      head,
      // The line drawn from a point on: so many segments of each kind have
      // been cut by then.
      setProgress(index) {
        if (ahead.geometry) ahead.geometry.setDrawRange(2 * cutBefore[index], Infinity);
        if (races.geometry) races.geometry.setDrawRange(2 * fastBefore[index], Infinity);
      },
      // The move the tool is on: from where the tool is to the point it is
      // going to, in the move's colour; not shown for a rapid while the
      // rapids are hidden, nor past the last point.
      setHead(from, to, shade, shown) {
        head.visible = shown;
        if (!shown) return;
        const place = head.geometry.attributes.position;
        place.setXYZ(0, from[0], from[1], from[2]);
        place.setXYZ(1, to[0], to[1], to[2]);
        place.needsUpdate = true;
        head.material.color.copy(shade);
      },
    };
    this.trackedShades = { cut: new THREE.Color(color), lead: new THREE.Color(0xffc53d), lifted: new THREE.Color(0xff5a2d), rapid: new THREE.Color(0x3b82f6) };
    return this.tracked;
  }

  untrack() {
    if (!this.tracked) return;
    for (const object of [this.tracked.ahead, this.tracked.races, this.tracked.head]) {
      this.work.remove(object);
      if (object.geometry) {
        object.geometry.dispose();
        object.material.dispose();
      }
    }
    this.tracked = null;
  }

  // One toolpath as lines: those cut or led, and those rapid, each coloured;
  // how many segments of each kind come before every point; and, given a
  // colour for it, every segment as one line to be drawn dim.
  static split(rows, cut, lead, lifted, dim) {
    const count = rows.length / 10;
    const rapid = new THREE.Color(0x3b82f6);
    const out = { lines: [], colors: [], fast: [], fastColors: [], rest: [], restColors: [], cutBefore: new Uint32Array(count + 1), fastBefore: new Uint32Array(count + 1) };
    let previous = null;
    for (let index = 0; index < count; index += 1) {
      const at = index * 10;
      const point = [rows[at], rows[at + 1], rows[at + 2]];
      const move = rows[at + 9];
      out.cutBefore[index + 1] = out.cutBefore[index];
      out.fastBefore[index + 1] = out.fastBefore[index];
      if (previous) {
        if (move === 2) {
          out.fast.push(...previous, ...point);
          out.fastColors.push(rapid.r, rapid.g, rapid.b, rapid.r, rapid.g, rapid.b);
          out.fastBefore[index + 1] += 1;
        } else {
          const shade = move === 1 ? lead : rows[at + 8] < 0 ? lifted : cut;
          out.lines.push(...previous, ...point);
          out.colors.push(shade.r, shade.g, shade.b, shade.r, shade.g, shade.b);
          out.cutBefore[index + 1] += 1;
        }
        if (dim) {
          out.rest.push(...previous, ...point);
          out.restColors.push(dim.r, dim.g, dim.b, dim.r, dim.g, dim.b);
        }
      }
      previous = point;
    }
    return out;
  }

  clearToolpaths() {
    this.untrack();
    for (const object of this.toolpaths) {
      this.work.remove(object);
      object.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
      });
    }
    this.toolpaths = [];
  }

  setRapidsVisible(visible) {
    this.showRapids = visible;
    for (const object of this.toolpaths) object.visible = object.userData.shown !== false && (!object.userData.rapid || visible);
    if (this.tracked) this.tracked.races.visible = this.trackedShown && visible;
  }

  // The toolpaths turned off in the view, by key: none of theirs is drawn,
  // the rapids included. Of the one being played the line still to be cut is
  // not drawn either; the tool still goes and the stock still comes away.
  // Toolpaths added after are shown or hidden by it too.
  setHiddenToolpaths(keys) {
    this.hiddenToolpaths = new Set(keys);
    for (const object of this.toolpaths) {
      const shown = !this.hiddenToolpaths.has(object.userData.key);
      object.userData.shown = shown;
      object.visible = shown && (!object.userData.rapid || this.showRapids);
    }
    this.trackedShown = !this.hiddenToolpaths.has(this.trackedKey);
    if (!this.tracked) return;
    this.tracked.ahead.visible = this.trackedShown;
    this.tracked.races.visible = this.trackedShown && this.showRapids;
    if (!this.trackedShown) this.tracked.head.visible = false;
  }

  // A toolpath ready to be played: when each point is reached, by the
  // feeds and the rotaries' rates, as the machine would time it. onTick
  // (index, minutes) is called whenever the tool has moved on.
  setSimulation(rows, { machine = null, letters = [], tool = null, onTick = null } = {}) {
    if (this.sim) this.sim.playing = false;
    this.clock = null;
    if (!rows) {
      this.sim = null;
      return;
    }
    const count = rows.length / 10;
    const times = new Float64Array(count);
    const cut = new Float64Array(count);
    const chain = machine && machine.chain ? machine.chain : [];
    for (let k = 1; k < count; k += 1) {
      const a = (k - 1) * 10;
      const b = k * 10;
      const feed = Math.abs(rows[b + 8]);
      const length = Math.hypot(rows[b] - rows[a], rows[b + 1] - rows[a + 1], rows[b + 2] - rows[a + 2]);
      let minutes = feed > 0 ? length / feed : 0;
      for (const rotary of chain) {
        const column = letters.indexOf(rotary.letter);
        if (column >= 0 && rotary.maxRate) minutes = Math.max(minutes, Math.abs(rows[b + 6 + column] - rows[a + 6 + column]) / rotary.maxRate);
      }
      times[k] = times[k - 1] + minutes;
      cut[k] = cut[k - 1] + (rows[b + 9] === 0 ? length : 0);
    }
    const speed = this.sim ? this.sim.speed : 25;
    this.sim = { rows, count, times, cut, total: times[count - 1] || 0, index: 0, time: 0, speed, playing: false, tool, letters, onTick };
  }

  play() {
    const sim = this.sim;
    if (!sim) return;
    if (sim.index >= sim.count - 1) this.seek(0);
    sim.playing = true;
    this.clock = null;
  }

  pause() {
    if (this.sim) this.sim.playing = false;
  }

  setSpeed(speed) {
    if (this.sim) this.sim.speed = Number(speed) || 1;
  }

  // To a point of the toolpath, at the time it is reached.
  seek(index) {
    const sim = this.sim;
    if (!sim) return;
    sim.index = Math.max(0, Math.min(Math.round(index), sim.count - 1));
    sim.time = sim.times[sim.index];
    this.clock = null;
    this.drawProgress();
  }

  // A frame of playing: as far along as the speed has got since the last.
  stepSimulation(now) {
    const sim = this.sim;
    if (!sim || !sim.playing) return;
    if (this.clock === null) this.clock = now;
    const seconds = Math.min(0.1, (now - this.clock) / 1000);
    this.clock = now;
    sim.time = Math.min(sim.total, sim.time + (seconds * sim.speed) / 60);
    while (sim.index < sim.count - 1 && sim.times[sim.index + 1] <= sim.time) sim.index += 1;
    if (sim.index >= sim.count - 1) sim.playing = false;
    this.drawProgress();
  }

  // The line drawn up to the current point, the tool between this point
  // and the next by the time gone, and word sent on.
  drawProgress() {
    const sim = this.sim;
    if (!sim) return;
    const { rows } = sim;
    const index = sim.index;
    const next = Math.min(index + 1, sim.count - 1);
    const span = sim.times[next] - sim.times[index];
    const t = span > 0 ? Math.max(0, Math.min(1, (sim.time - sim.times[index]) / span)) : 0;
    const at = index * 10;
    const to = next * 10;
    const pose = {};
    ["x", "y", "z", "i", "j", "k"].forEach((key, column) => {
      pose[key] = rows[at + column] + (rows[to + column] - rows[at + column]) * t;
    });
    if (this.tracked) {
      // What is still to come, from the move the tool is on; that move
      // itself, from where the tool is to its end, so the line ends at the tool.
      this.tracked.setProgress(index);
      const kind = next === index ? null : rows[to + 9] === 2 ? "rapid" : rows[to + 9] === 1 ? "lead" : rows[to + 8] < 0 ? "lifted" : "cut";
      this.tracked.setHead([pose.x, pose.y, pose.z], [rows[to], rows[to + 1], rows[to + 2]], kind ? this.trackedShades[kind] : null, this.trackedShown && Boolean(kind) && (kind !== "rapid" || this.showRapids));
    }
    const norm = Math.hypot(pose.i, pose.j, pose.k) || 1;
    pose.i /= norm;
    pose.j /= norm;
    pose.k /= norm;
    const angles = {};
    sim.letters.forEach((letter, column) => {
      angles[letter] = rows[at + 6 + column] + (rows[to + 6 + column] - rows[at + 6 + column]) * t;
    });
    this.cuttingNow = next !== index && rows[to + 9] === 0;
    this.showTool(pose, angles, sim.tool);
    if (sim.onTick) sim.onTick(index, sim.time);
  }

  // The stock as cells (a StockCells), drawn in place of the stock box.
  setStockCells(model) {
    if (this.stockCellsObject) {
      this.work.remove(this.stockCellsObject);
      this.stockCellsObject.geometry.dispose();
      this.stockCellsObject.material.dispose();
      this.stockCellsObject = null;
    }
    this.stockCells = model;
    if (this.stockObject) this.stockObject.visible = !model;
    if (!model) return;
    model.mesh = new THREE.BufferGeometry();
    model.faces();
    model.publish();
    const material = new THREE.MeshStandardMaterial({ color: 0xf0b429, transparent: true, opacity: 0.62, depthWrite: false, roughness: 0.8 });
    this.stockCellsObject = new THREE.Mesh(model.mesh, material);
    this.stockCellsObject.renderOrder = 1;
    this.work.add(this.stockCellsObject);
  }

  // The cells as they stand now.
  updateStockCells() {
    if (!this.stockCells) return;
    this.stockCells.faces();
    this.stockCells.publish();
  }

  setStockCellsVisible(visible) {
    if (this.stockCellsObject) this.stockCellsObject.visible = visible;
  }

  // The outline of a tool as (radius, height) samples between two heights,
  // from the spheres and frustums it is made of. A ring of spheres is a torus.
  static outline(shape, top, bottom = 0) {
    const end = Math.min(top, shape.info[0]);
    const start = Math.max(0, bottom);
    const steps = Math.max(4, Math.ceil((end - start) / 0.25));
    const points = [];
    for (let step = 0; step <= steps; step += 1) {
      const h = start + ((end - start) * step) / steps;
      let radius = 0;
      for (const p of shape.primitives) {
        let r = -1;
        if (p.kind === 0) {
          const d = h - p.h0;
          if (Math.abs(d) <= p.r0 + 1e-9) r = p.ring + Math.sqrt(Math.max(0, p.r0 * p.r0 - d * d));
        } else if (h >= p.h0 - 1e-9 && h <= p.h1 + 1e-9) {
          r = p.h1 > p.h0 ? p.r0 + ((p.r1 - p.r0) * (h - p.h0)) / (p.h1 - p.h0) : Math.max(p.r0, p.r1);
        }
        radius = Number.isFinite(r) ? Math.max(radius, r) : radius;
      }
      points.push(new THREE.Vector2(Math.max(radius, 0.02), h));
    }
    if (points.length && points[0].x > 0.02) points.unshift(new THREE.Vector2(0.02, start));
    if (points.length && points[points.length - 1].x > 0.02) points.push(new THREE.Vector2(0.02, end));
    return points;
  }

  // A turned solid from an outline, standing on Z with its tip at the origin.
  static lathe(points, material) {
    const geometry = new THREE.LatheGeometry(points, 48);
    geometry.rotateX(Math.PI / 2);
    geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, material);
  }

  // The cutting end of a tool with helical flutes carved into its true
  // profile, bright ground cutting lands and darker flute gullets.
  static fluted(points, tool) {
    const type = tool ? tool.type : "flat";
    const fluteCount = Math.max(2, Math.min(6, Math.round(Number(tool && tool.flutes) || (type === "flat" ? 4 : 2))));
    const helix = type === "chamfer" ? 0 : Math.tan((30 * Math.PI) / 180);
    const depth = type === "chamfer" ? 0.2 : 0.32;
    const seg = Math.max(48, fluteCount * 16);
    const rings = points.length;
    const top = rings ? points[rings - 1].y : 0;
    let maxR = 0.5;
    for (const p of points) if (p.x > maxR) maxR = p.x;
    const runout = Math.min(top * 0.14, maxR * 0.9);
    const tipFade = type === "ball" || type === "taperball" || type === "drill" ? maxR * 0.25 : 0.05;

    const cols = seg + 1;
    const positions = new Float32Array(rings * cols * 3);
    const colors = new Float32Array(rings * cols * 3);
    for (let row = 0; row < rings; row += 1) {
      const r = points[row].x;
      const h = points[row].y;
      let fade = r <= 0.05 ? 0 : 1;
      if (fade > 0 && tipFade > 0 && h < tipFade) fade *= Math.max(0, h / tipFade);
      if (fade > 0 && runout > 0 && h > top - runout) fade *= Math.max(0, (top - h) / runout);
      const twist = helix ? (h * helix) / Math.max(r, 0.4) : 0;
      for (let col = 0; col <= seg; col += 1) {
        const theta = (col / seg) * Math.PI * 2;
        const raw = (((theta - twist) * fluteCount) / (Math.PI * 2)) % 1;
        const u = raw < 0 ? raw + 1 : raw;
        // Narrow cutting land at full radius, then a smooth parabolic gullet.
        let groove = 0;
        if (u > 0.2) {
          const t = (u - 0.2) / 0.8;
          groove = 4 * t * (1 - t);
        }
        const rv = r * (1 - fade * depth * groove);
        const at = (row * cols + col) * 3;
        positions[at] = rv * Math.cos(theta);
        positions[at + 1] = rv * Math.sin(theta);
        positions[at + 2] = h;
        // Bright ground carbide on the lands, darker TiAlN gunmetal in the gullets.
        const g = fade * groove;
        colors[at] = 0.88 - 0.56 * g;
        colors[at + 1] = 0.86 - 0.53 * g;
        colors[at + 2] = 0.80 - 0.44 * g;
      }
    }
    const indices = [];
    for (let row = 0; row < rings - 1; row += 1) {
      for (let col = 0; col < seg; col += 1) {
        const a = row * cols + col;
        const b = a + 1;
        const c = (row + 1) * cols + col;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.45, roughness: 0.3 });
    return new THREE.Mesh(geometry, material);
  }

  // The tool of one operation, built once per tool and moved to the pose.
  // point: { x y z i j k }; angles: { B, C }; tool: the library record.
  showTool(point, angles, tool = this.lastTool) {
    this.lastPoint = point;
    this.lastAngles = angles;
    this.lastTool = tool;
    const key = tool ? tool.id : "none";
    if (!this.tool || this.toolKey !== key) {
      if (this.tool) this.scene.remove(this.tool);
      this.tool = new THREE.Group();
      this.cutter = new THREE.Group();
      this.tool.add(this.cutter);
      this.toolKey = key;
      this.toolSlide = null;
      const shape = tool ? this.toolShapes[tool.id] : null;
      // Not very metallic: without a surrounding scene to reflect, metal
      // renders nearly black.
      // The cutting end gold, so the eye finds it on the grey part; the
      // shank above it light steel, the holder dark.
      const steel = new THREE.MeshStandardMaterial({ color: 0xffb020, emissive: 0x8a5200, metalness: 0.3, roughness: 0.4 });
      const shank = new THREE.MeshStandardMaterial({ color: 0xd7dee8, metalness: 0.45, roughness: 0.35 });
      const holder = new THREE.MeshStandardMaterial({ color: 0x4b5563, metalness: 0.3, roughness: 0.55 });
      if (shape) {
        // Cutting end in bright steel, the shank above it grey, the holder dark.
        const [total, , cutLength] = shape.info;
        const cutting = { primitives: shape.primitives.filter((p) => p.part !== 4), info: shape.info };
        const rest = shape.primitives.filter((p) => p.part === 4);
        const shankParts = rest.slice(0, -1);
        const holderPart = rest[rest.length - 1];
        if (cutting.primitives.length) this.cutter.add(Viewer.fluted(Viewer.outline(cutting, cutLength, 0), tool));
        if (shankParts.length) this.cutter.add(Viewer.lathe(Viewer.outline({ primitives: shankParts, info: shape.info }, holderPart ? holderPart.h0 : total, cutLength), shank));
        // The holder drawn only when there is no CAD spindle to sit on the
        // shank: on a machine with its own model the tool goes straight
        // into the spindle's collet, holder and all in the CAD.
        if (holderPart && !this.cad) this.tool.add(Viewer.lathe(Viewer.outline({ primitives: [holderPart], info: shape.info }, total, holderPart.h0), holder));
        // The spindle the tool sticks out of: the machine's own, its nose on
        // the collet, with the slide it rides on in the machine view; or
        // drawn, its nose over the collet and the housing wider above it.
        if (holderPart && this.cad) {
          const nose = holderPart.h0 + (this.spindle ? this.spindle.gap : 0);
          const spindle = this.cad.groups.spindle.clone();
          const slide = this.cad.groups.zslide.clone();
          spindle.position.z = nose;
          slide.position.z = nose;
          this.tool.add(spindle, slide);
          this.toolSlide = slide;
        } else if (holderPart) {
          const spindle = this.spindle || { gap: 0, diameter: 0 };
          const base = holderPart.h1 + spindle.gap;
          const radius = spindle.diameter > 0 ? spindle.diameter / 2 : Math.max(Math.max(holderPart.r0, holderPart.r1) + 8, 28);
          const housing = Math.max(radius * 1.5, radius + 15);
          const body = new THREE.MeshStandardMaterial({ color: 0x8b95a5, metalness: 0.4, roughness: 0.45 });
          this.tool.add(Viewer.lathe([
            new THREE.Vector2(0.02, base), new THREE.Vector2(radius - 2, base), new THREE.Vector2(radius, base + 2),
            new THREE.Vector2(radius, base + 45), new THREE.Vector2(housing, base + 60),
            new THREE.Vector2(housing, base + 220), new THREE.Vector2(0.02, base + 220),
          ], body));
        }
      } else {
        const flute = Viewer.lathe([new THREE.Vector2(0.02, 0), new THREE.Vector2(3, 10), new THREE.Vector2(3, 16), new THREE.Vector2(0.02, 16)], steel);
        const above = Viewer.lathe([new THREE.Vector2(0.02, 16), new THREE.Vector2(3.5, 16), new THREE.Vector2(3.5, 80), new THREE.Vector2(0.02, 80)], shank);
        this.tool.add(flute, above);
      }
      this.scene.add(this.tool);
    }
    const tip = new THREE.Vector3(point.x, point.y, point.z);
    const axis = new THREE.Vector3(point.i, point.j, point.k);
    const chain = (this.machine && this.machine.chain) || [];
    // The part swings with the rotaries of this pose; the tool keeps its
    // place in the machine. Only the head rotaries turn the tool there; the
    // table ones turn the part.
    this.applyTable(angles);
    if (this.mode === "machine" && chain.length) {
      this.machineGroup.updateMatrixWorld(true);
      tip.applyMatrix4(this.work.matrixWorld);
      // With the rotaries on the table, X and Y move the table: the spindle
      // stays over the pivot and only Z moves it.
      if (chain.some((rotary) => rotary.mount === "table")) {
        const pivot = this.machine.pivot || [0, 0, 0];
        this.machineGroup.position.set(pivot[0] - tip.x, pivot[1] - tip.y, 0);
        tip.x = pivot[0];
        tip.y = pivot[1];
        this.placeCad();
      }
      axis.set(0, 0, 1);
      const head = chain.filter((rotary) => rotary.mount === "head");
      const turn = new THREE.Quaternion();
      for (let index = head.length - 1; index >= 0; index -= 1) {
        const rotary = head[index];
        const around = new THREE.Vector3(rotary.axis[0], rotary.axis[1], rotary.axis[2]).normalize();
        turn.premultiply(new THREE.Quaternion().setFromAxisAngle(around, (angles[rotary.letter] || 0) * (Math.PI / 180)));
      }
      axis.applyQuaternion(turn);
    }
    this.tool.position.copy(tip);
    this.tool.quaternion.setFromUnitVectors(Z, axis.normalize());
    this.tool.visible = true;
    if (this.toolSlide) this.toolSlide.visible = this.mode === "machine";
  }

  // A lightweight pool of tiny metallic chip shards that fly off the cut.
  buildChips() {
    const count = 120;
    const geometry = new THREE.BoxGeometry(1.1, 0.42, 0.28);
    const material = new THREE.MeshStandardMaterial({ color: 0xf6d365, emissive: 0x3a2600, metalness: 0.65, roughness: 0.25 });
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.visible = false;
    const dummy = new THREE.Object3D();
    dummy.scale.setScalar(0);
    dummy.updateMatrix();
    for (let i = 0; i < count; i += 1) mesh.setMatrixAt(i, dummy.matrix);
    this.scene.add(mesh);
    const pool = Array.from({ length: count }, () => ({
      alive: false, life: 0, max: 0.4,
      px: 0, py: 0, pz: 0,
      vx: 0, vy: 0, vz: 0,
      rx: 0, ry: 0, rz: 0,
      sx: 0, sy: 0, sz: 0,
      size: 1,
    }));
    return { mesh, pool, next: 0, dummy, axis: new THREE.Vector3(), u: new THREE.Vector3(), v: new THREE.Vector3() };
  }

  // Spin the cutter bit and eject flying stock chips while playing a cut.
  stepEffects(now) {
    if (!now) return;
    if (this.fxClock === null) {
      this.fxClock = now;
      return;
    }
    const dt = Math.min(0.05, Math.max(0, (now - this.fxClock) / 1000));
    this.fxClock = now;
    const playing = Boolean(this.sim && this.sim.playing);
    if (playing && this.cutter && this.tool && this.tool.visible) {
      // Visual spin representation (clockwise looking down the tool axis).
      this.cutter.rotation.z -= dt * 24;
    }
    const chips = this.chips;
    if (!chips) return;
    if (playing && this.cuttingNow && this.tool && this.tool.visible) {
      const tip = this.tool.position;
      const shape = this.lastTool ? this.toolShapes[this.lastTool.id] : null;
      const r = shape ? Math.max(0.5, shape.info[3]) : 3;
      const { axis, u, v } = chips;
      axis.copy(Z).applyQuaternion(this.tool.quaternion).normalize();
      u.set(Math.abs(axis.z) < 0.9 ? 0 : 1, 0, Math.abs(axis.z) < 0.9 ? 1 : 0).cross(axis).normalize();
      v.crossVectors(axis, u).normalize();
      const emit = Math.min(4, Math.max(1, Math.round(dt * 140)));
      for (let e = 0; e < emit; e += 1) {
        const p = chips.pool[chips.next];
        chips.next = (chips.next + 1) % chips.pool.length;
        const ang = Math.random() * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const up = Math.random() * Math.min(r * 1.4, 4);
        const speed = 35 + Math.random() * 55;
        // Tangential + outward spray from the spinning cutting edge.
        const ox = u.x * ca + v.x * sa;
        const oy = u.y * ca + v.y * sa;
        const oz = u.z * ca + v.z * sa;
        const tx = -u.x * sa + v.x * ca;
        const ty = -u.y * sa + v.y * ca;
        const tz = -u.z * sa + v.z * ca;
        p.alive = true;
        p.life = 0;
        p.max = 0.25 + Math.random() * 0.35;
        p.px = tip.x + ox * r * 0.9 + axis.x * up;
        p.py = tip.y + oy * r * 0.9 + axis.y * up;
        p.pz = tip.z + oz * r * 0.9 + axis.z * up;
        p.vx = (ox * 0.65 + tx * 0.75) * speed + axis.x * (18 + Math.random() * 28);
        p.vy = (oy * 0.65 + ty * 0.75) * speed + axis.y * (18 + Math.random() * 28);
        p.vz = (oz * 0.65 + tz * 0.75) * speed + axis.z * (18 + Math.random() * 28) + 20;
        p.rx = Math.random() * Math.PI * 2;
        p.ry = Math.random() * Math.PI * 2;
        p.rz = Math.random() * Math.PI * 2;
        p.sx = (Math.random() - 0.5) * 24;
        p.sy = (Math.random() - 0.5) * 24;
        p.sz = (Math.random() - 0.5) * 24;
        p.size = (0.55 + Math.random() * 0.95) * Math.min(1.5, Math.max(0.45, r / 3));
      }
    }
    let any = false;
    const { dummy, mesh, pool } = chips;
    for (let i = 0; i < pool.length; i += 1) {
      const p = pool[i];
      if (!p.alive) continue;
      p.life += dt;
      if (p.life >= p.max) {
        p.alive = false;
        dummy.scale.setScalar(0);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      any = true;
      p.vz -= 360 * dt;
      p.px += p.vx * dt;
      p.py += p.vy * dt;
      p.pz += p.vz * dt;
      p.rx += p.sx * dt;
      p.ry += p.sy * dt;
      p.rz += p.sz * dt;
      const fade = 1 - p.life / p.max;
      dummy.position.set(p.px, p.py, p.pz);
      dummy.rotation.set(p.rx, p.ry, p.rz);
      dummy.scale.setScalar(p.size * Math.sqrt(fade));
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    if (any || mesh.visible) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.visible = any;
    }
  }
}
