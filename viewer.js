"use strict";

// WebGL viewport for the five-axis CAM. Replaces the old 2D-canvas painter:
// the model renders at full triangle count, the carved stock rebuilds at most
// once per frame, and the frame only draws when something changed.
//
// Work coordinates are Z-up; the camera up vector matches. Everything that
// swings with the table (model, stock, toolpaths) lives in `tableGroup`, so
// simulation is one transform about the trunnion pivot.

(function (root) {
  const V = [0, 0, 1];

  function standardViews() {
    return [
      { id: "top", label: "Top", dir: [0, 0, 1] },
      { id: "bottom", label: "Bottom", dir: [0, 0, -1] },
      { id: "front", label: "Front", dir: [0, -1, 0] },
      { id: "back", label: "Back", dir: [0, 1, 0] },
      { id: "left", label: "Left", dir: [-1, 0, 0] },
      { id: "right", label: "Right", dir: [1, 0, 0] }
    ];
  }

  function CamViewer(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x0e1116, 1);
    this.renderer.autoClear = false;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 4000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(-120, -150, 110);

    this.controls = new THREE.OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener("change", this.invalidate.bind(this));

    const hemi = new THREE.HemisphereLight(0xdfe9f7, 0x141920, 0.95);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 0.85);
    key.position.set(160, -220, 260);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0x8fb3d9, 0.25);
    fill.position.set(-200, 160, -120);
    this.scene.add(fill);

    this.tableGroup = new THREE.Group();
    this.scene.add(this.tableGroup);
    this.pathGroup = new THREE.Group();
    this.tableGroup.add(this.pathGroup);

    this.modelMesh = null;
    this.stockMesh = null;
    this.stockGrid = null;
    this.stockDirty = false;
    this.fixtureMesh = null;
    this.gridHelper = null;
    this.axesHelper = null;
    this.toolGroup = null;
    this.toolPose = null;
    this.simMode = "table";
    this.pivot = [0, 0, 0];
    this.showStock = true;
    this.showModel = true;
    this.pathObjects = [];

    this.gizmoScene = new THREE.Scene();
    this.gizmoCamera = new THREE.OrthographicCamera(-1.7, 1.7, 1.7, -1.7, 0.1, 10);
    this.gizmoCamera.position.set(2.6, -2.6, 2.2);
    this.gizmoCamera.up.set(0, 0, 1);
    this.gizmoCamera.lookAt(0, 0, 0);
    this.gizmo = buildGizmoCube();
    this.gizmoScene.add(this.gizmo);
    this.gizmoSize = 96;
    this.gizmoMargin = 10;
    this.gizmoRay = new THREE.Raycaster();

    this.needsRender = true;
    this.onViewChange = null;
    const viewer = this;
    this.controls.addEventListener("change", function () {
      if (viewer.onViewChange) viewer.onViewChange();
    });

    const tick = this.tick.bind(this);
    function loop() {
      requestAnimationFrame(loop);
      tick();
    }
    loop();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(function () { viewer.resize(); });
      observer.observe(canvas.parentNode || canvas);
    }
    window.addEventListener("resize", function () { viewer.resize(); });
    this.resize();
  }

  CamViewer.prototype.tick = function () {
    const moving = this.controls.update();
    if (moving) this.needsRender = true;
    if (this.stockDirty) {
      this.rebuildStock();
      this.needsRender = true;
    }
    if (!this.needsRender) return;
    this.needsRender = false;
    const renderer = this.renderer;
    const width = this.lastWidth || 1;
    const height = this.lastHeight || 1;
    renderer.clear();
    renderer.setViewport(0, 0, width, height);
    renderer.render(this.scene, this.camera);
    // Orientation cube pinned to the top-right corner.
    const size = Math.min(this.gizmoSize, width * 0.28);
    const x = width - size - this.gizmoMargin;
    renderer.setViewport(x, height - size - this.gizmoMargin, size, size);
    renderer.setScissor(x, height - size - this.gizmoMargin, size, size);
    renderer.setScissorTest(true);
    renderer.clearDepth();
    this.gizmo.quaternion.copy(this.camera.quaternion).invert();
    renderer.render(this.gizmoScene, this.gizmoCamera);
    renderer.setScissorTest(false);
  };

  CamViewer.prototype.invalidate = function () {
    this.needsRender = true;
  };

  CamViewer.prototype.resize = function () {
    const host = this.canvas.parentNode || this.canvas;
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    this.lastWidth = width;
    this.lastHeight = height;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.needsRender = true;
  };

  CamViewer.prototype.setModel = function (mesh, origin) {
    if (this.modelMesh) {
      this.tableGroup.remove(this.modelMesh);
      this.modelMesh.geometry.dispose();
      this.modelMesh = null;
    }
    if (!mesh || !mesh.triangles || !mesh.triangles.length) return;
    const shift = origin || [0, 0, 0];
    const count = mesh.triangles.length;
    const positions = new Float32Array(count * 9);
    const normals = new Float32Array(count * 9);
    for (let i = 0; i < count; i += 1) {
      const tri = mesh.triangles[i];
      const at = i * 9;
      positions[at] = tri.a[0] - shift[0];
      positions[at + 1] = tri.a[1] - shift[1];
      positions[at + 2] = tri.a[2] - shift[2];
      positions[at + 3] = tri.b[0] - shift[0];
      positions[at + 4] = tri.b[1] - shift[1];
      positions[at + 5] = tri.b[2] - shift[2];
      positions[at + 6] = tri.c[0] - shift[0];
      positions[at + 7] = tri.c[1] - shift[1];
      positions[at + 8] = tri.c[2] - shift[2];
      for (let k = 0; k < 3; k += 1) {
        normals[at + k * 3] = tri.n ? tri.n[0] : 0;
        normals[at + k * 3 + 1] = tri.n ? tri.n[1] : 0;
        normals[at + k * 3 + 2] = tri.n ? tri.n[2] : 1;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    const material = new THREE.MeshStandardMaterial({
      color: 0x7d94b5,
      metalness: 0.2,
      roughness: 0.55,
      side: THREE.DoubleSide
    });
    this.modelMesh = new THREE.Mesh(geometry, material);
    this.modelMesh.visible = this.showModel;
    this.tableGroup.add(this.modelMesh);
    this.needsRender = true;
  };

  CamViewer.prototype.setShowModel = function (shown) {
    this.showModel = shown;
    if (this.modelMesh) this.modelMesh.visible = shown;
    this.needsRender = true;
  };

  CamViewer.prototype.setShowStock = function (shown) {
    this.showStock = shown;
    if (this.stockMesh) this.stockMesh.visible = shown;
    this.needsRender = true;
  };

  // Chuck / collet fixture: a copper-tinted cylinder under the stock. It is
  // part of the collision world, so it swings with the table like the stock.
  CamViewer.prototype.setFixture = function (fixture) {
    if (this.fixtureMesh) {
      this.tableGroup.remove(this.fixtureMesh);
      this.fixtureMesh.geometry.dispose();
      this.fixtureMesh.material.dispose();
      this.fixtureMesh = null;
    }
    if (!fixture || !(fixture.radius > 0)) {
      this.needsRender = true;
      return;
    }
    const height = Math.max(fixture.top - fixture.bottom, 1);
    const geometry = new THREE.CylinderGeometry(fixture.radius, fixture.radius, height, 40);
    geometry.rotateX(Math.PI / 2);
    geometry.translate(fixture.cx || 0, fixture.cy || 0, fixture.bottom + height / 2);
    const material = new THREE.MeshStandardMaterial({
      color: 0xc07a4a,
      metalness: 0.35,
      roughness: 0.5,
      transparent: true,
      opacity: 0.32,
      depthWrite: false
    });
    this.fixtureMesh = new THREE.Mesh(geometry, material);
    this.tableGroup.add(this.fixtureMesh);
    this.needsRender = true;
  };

  // Stock comes from the carved height grid. Rebuilds happen in the render
  // tick, so dragging the simulation slider never stacks rebuilds.
  CamViewer.prototype.setStockGrid = function (grid) {
    this.stockGrid = grid;
    this.stockDirty = true;
  };

  function columnTopOf(column) {
    if (!column || !column.spans.length) return null;
    let top = column.spans[0][1];
    for (let i = 1; i < column.spans.length; i += 1) {
      if (column.spans[i][1] > top) top = column.spans[i][1];
    }
    return top;
  }

  CamViewer.prototype.rebuildStock = function () {
    this.stockDirty = false;
    if (this.stockMesh) {
      this.tableGroup.remove(this.stockMesh);
      this.stockMesh.geometry.dispose();
      this.stockMesh = null;
    }
    const grid = this.stockGrid;
    if (!grid || !this.showStock) return;
    const positions = [];
    const normals = [];
    const nx = grid.nx;
    const ny = grid.ny;
    const hx = grid.sizeX / 2;
    const hy = grid.sizeY / 2;
    const minZ = grid.minZ;
    function at(i, j) {
      if (i < 0 || j < 0 || i >= nx || j >= ny) return null;
      return grid.columns[j * nx + i];
    }
    function face(a, b, c, rgb) {
      const ux = b[0] - a[0];
      const uy = b[1] - a[1];
      const uz = b[2] - a[2];
      const vx = c[0] - a[0];
      const vy = c[1] - a[1];
      const vz = c[2] - a[2];
      let nxv = uy * vz - uz * vy;
      let nyv = uz * vx - ux * vz;
      let nzv = ux * vy - uy * vx;
      const length = Math.hypot(nxv, nyv, nzv) || 1;
      nxv /= length;
      nyv /= length;
      nzv /= length;
      [a, b, c].forEach(function (p) {
        positions.push(p[0], p[1], p[2]);
        normals.push(nxv, nyv, nzv);
      });
    }
    function quad(a, b, c, d) {
      face(a, b, c);
      face(a, c, d);
    }
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const column = at(i, j);
        const top = columnTopOf(column);
        if (top == null) continue;
        const x0 = column.x - hx;
        const x1 = column.x + hx;
        const y0 = column.y - hy;
        const y1 = column.y + hy;
        quad([x0, y0, top], [x0, y1, top], [x1, y1, top], [x1, y0, top]);
        quad([x0, y0, minZ], [x1, y0, minZ], [x1, y1, minZ], [x0, y1, minZ]);
        const sides = [
          [columnTopOf(at(i + 1, j)), [x1, y0, top], [x1, y1, top], y1, "x1"],
          [columnTopOf(at(i - 1, j)), [x0, y1, top], [x0, y0, top], y0, "x0"],
          [columnTopOf(at(i, j + 1)), [x1, y1, top], [x0, y1, top], x1, "y1"],
          [columnTopOf(at(i, j - 1)), [x0, y0, top], [x1, y0, top], x0, "y0"]
        ];
        sides.forEach(function (side) {
          const neighborTop = side[0] == null ? minZ : side[0];
          if (top - neighborTop < 0.05) return;
          if (side[4] === "x1") quad(side[1], [x1, y0, neighborTop], [x1, y1, neighborTop], side[2]);
          else if (side[4] === "x0") quad(side[1], [x0, y1, neighborTop], [x0, y0, neighborTop], side[2]);
          else if (side[4] === "y1") quad(side[1], [x1, y1, neighborTop], [x0, y1, neighborTop], side[2]);
          else quad(side[1], [x0, y0, neighborTop], [x1, y0, neighborTop], side[2]);
        });
      }
    }
    if (!positions.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(normals), 3));
    const material = new THREE.MeshStandardMaterial({
      color: 0xb9c3d2,
      metalness: 0.05,
      roughness: 0.72,
      flatShading: false
    });
    this.stockMesh = new THREE.Mesh(geometry, material);
    this.stockMesh.visible = this.showStock;
    this.tableGroup.add(this.stockMesh);
    this.needsRender = true;
  };

  // Toolpaths: one line object per operation, cut and rapid colored per
  // vertex; the selected operation draws brighter with tool-axis ticks.
  // Points lifted by collision avoidance render as red dots.
  CamViewer.prototype.setToolpaths = function (operations, selectedId) {
    const viewer = this;
    this.pathObjects.forEach(function (object) {
      viewer.pathGroup.remove(object);
      object.geometry.dispose();
      if (object.material.dispose) object.material.dispose();
    });
    this.pathObjects = [];
    operations.forEach(function (op) {
      if (!op.toolpath || !op.toolpath.points || op.visible === false) return;
      const selected = op.id === selectedId;
      const points = op.toolpath.points;
      const positions = [];
      const colors = [];
      const cut = selected ? [0.3, 0.9, 0.82] : [0.16, 0.45, 0.42];
      const rapid = selected ? [0.26, 0.31, 0.39] : [0.18, 0.22, 0.28];
      for (let i = 1; i < points.length; i += 1) {
        const a = points[i - 1];
        const b = points[i];
        const color = b.rapid ? rapid : cut;
        positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
        colors.push(color[0], color[1], color[2], color[0], color[1], color[2]);
      }
      if (selected) {
        for (let i = 0; i < points.length; i += 40) {
          const p = points[i];
          if (p.rapid) continue;
          positions.push(p.x, p.y, p.z, p.x + (p.i || 0) * 6, p.y + (p.j || 0) * 6, p.z + (p.k || 1) * 6);
          colors.push(0.95, 0.7, 0.28, 0.95, 0.7, 0.28);
        }
      }
      if (positions.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
        geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(colors), 3));
        const material = new THREE.LineBasicMaterial({ vertexColors: true });
        const lines = new THREE.LineSegments(geometry, material);
        viewer.pathGroup.add(lines);
        viewer.pathObjects.push(lines);
      }
      const adjusted = points.filter(function (point) { return point.adjusted > 0; });
      if (adjusted.length) {
        const markerPositions = [];
        adjusted.forEach(function (point) {
          markerPositions.push(point.x, point.y, point.z);
        });
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(markerPositions), 3));
        const material = new THREE.PointsMaterial({ color: 0xff5d5d, size: 5, sizeAttenuation: false });
        const markers = new THREE.Points(geometry, material);
        viewer.pathGroup.add(markers);
        viewer.pathObjects.push(markers);
      }
    });
    this.needsRender = true;
  };

  function buildToolGeometry(params) {
    const radius = Math.max((Number(params.diameter) || 6) / 2, 0.3);
    const type = params.type || "ball";
    const flute = Math.max(Number(params.flute) || radius * 3, radius);
    const stickout = Math.max(Number(params.stickout) || flute, flute);
    const holderDiameter = Number(params.holderDiameter) || 0;
    const profile = [];
    function push(r, z) {
      profile.push(new THREE.Vector2(Math.max(r, 0.01), z));
    }
    if (type === "ball" || type === "taperball") {
      const ballRadius = type === "taperball" ? radius : radius;
      const steps = 8;
      push(0.01, 0);
      for (let s = 1; s <= steps; s += 1) {
        const angle = (Math.PI / 2) * (s / steps);
        push(Math.sin(angle) * ballRadius, ballRadius - Math.cos(angle) * ballRadius);
      }
      const taper = type === "taperball" ? Math.tan(((Number(params.taperAngle) || 0) * Math.PI) / 180) : 0;
      const topRadius = Math.min(radius + taper * Math.max(0, flute - ballRadius), radius * 2.2);
      push(topRadius, flute);
    } else if (type === "bull") {
      const corner = Math.min(Math.max(Number(params.cornerRadius) || 0, 0.2), radius);
      const steps = 6;
      push(0.01, 0);
      for (let s = 1; s <= steps; s += 1) {
        const angle = (Math.PI / 2) * (s / steps);
        push(Math.sin(angle) * corner, corner - Math.cos(angle) * corner);
      }
      push(radius, flute);
    } else {
      const tipRadius = type === "taper" || type === "chamfer"
        ? Math.max((Number(params.tipDiameter) || 0) / 2, 0.2)
        : radius;
      push(tipRadius, 0);
      push(radius, flute);
    }
    const fluteGeometry = new THREE.LatheGeometry(profile, 28);
    fluteGeometry.rotateX(Math.PI / 2);
    const parts = [{ geometry: fluteGeometry, material: "flute" }];
    if (stickout > flute + 0.1) {
      const holderRadius = Math.max(holderDiameter / 2, radius);
      const holderGeometry = new THREE.CylinderGeometry(holderRadius, holderRadius * 0.92, stickout - flute, 28);
      holderGeometry.rotateX(Math.PI / 2);
      holderGeometry.translate(0, 0, flute + (stickout - flute) / 2);
      parts.push({ geometry: holderGeometry, material: "holder" });
    }
    return parts;
  }

  CamViewer.prototype.setTool = function (params) {
    if (this.toolGroup) {
      this.scene.remove(this.toolGroup);
      this.toolGroup.traverse(function (child) {
        if (child.geometry) child.geometry.dispose();
        if (child.material && child.material.dispose) child.material.dispose();
      });
      this.toolGroup = null;
    }
    if (!params) {
      this.needsRender = true;
      return;
    }
    const group = new THREE.Group();
    const fluteMaterial = new THREE.MeshStandardMaterial({ color: 0xe3e8ef, metalness: 0.85, roughness: 0.3 });
    const holderMaterial = new THREE.MeshStandardMaterial({ color: 0x5b6678, metalness: 0.5, roughness: 0.55 });
    buildToolGeometry(params).forEach(function (part) {
      const mesh = new THREE.Mesh(part.geometry, part.material === "holder" ? holderMaterial : fluteMaterial);
      group.add(mesh);
    });
    this.toolGroup = group;
    this.scene.add(group);
    this.needsRender = true;
  };

  // Pose in workpiece coordinates. In "table" mode the part swings about the
  // trunnion pivot and the tool stays on machine Z; in "tool" mode the part
  // holds still and the cutter tilts.
  CamViewer.prototype.setSimPose = function (pose, mode, pivot) {
    if (pose) {
      this.toolPose = pose;
      this.simMode = mode || "table";
      this.pivot = pivot || [0, 0, 0];
    } else {
      this.toolPose = null;
    }
    this.applySimTransform();
    this.needsRender = true;
  };

  CamViewer.prototype.applySimTransform = function () {
    const pose = this.toolPose;
    if (!pose) {
      this.tableGroup.quaternion.set(0, 0, 0, 1);
      this.tableGroup.position.set(0, 0, 0);
      if (this.toolGroup) this.toolGroup.visible = false;
      return;
    }
    const b = (pose.b || 0) * Math.PI / 180;
    const c = (pose.c || 0) * Math.PI / 180;
    if (this.simMode === "table") {
      const rotation = new THREE.Matrix4()
        .makeRotationZ(-c)
        .multiply(new THREE.Matrix4().makeRotationY(-b));
      const quaternion = new THREE.Quaternion().setFromRotationMatrix(rotation);
      const center = new THREE.Vector3(this.pivot[0], this.pivot[1], this.pivot[2]);
      const swung = center.clone().applyQuaternion(quaternion);
      this.tableGroup.quaternion.copy(quaternion);
      this.tableGroup.position.copy(center).sub(swung);
    } else {
      this.tableGroup.quaternion.set(0, 0, 0, 1);
      this.tableGroup.position.set(0, 0, 0);
    }
    if (this.toolGroup) {
      this.toolGroup.visible = true;
      let tip;
      let axis;
      if (this.simMode === "table") {
        tip = new THREE.Vector3(pose.x, pose.y, pose.z).sub(
          new THREE.Vector3(this.pivot[0], this.pivot[1], this.pivot[2])
        ).applyQuaternion(this.tableGroup.quaternion).add(
          new THREE.Vector3(this.pivot[0], this.pivot[1], this.pivot[2])
        );
        axis = new THREE.Vector3(0, 0, 1);
      } else {
        tip = new THREE.Vector3(pose.x, pose.y, pose.z);
        axis = new THREE.Vector3(pose.i || 0, pose.j || 0, pose.k == null ? 1 : pose.k).normalize();
      }
      this.toolGroup.position.copy(tip);
      this.toolGroup.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), axis);
    }
  };

  CamViewer.prototype.setGround = function (minZ, span) {
    if (this.gridHelper) {
      this.scene.remove(this.gridHelper);
      this.gridHelper.geometry.dispose();
      this.gridHelper = null;
    }
    if (this.axesHelper) {
      this.scene.remove(this.axesHelper);
      this.axesHelper.traverse(function (child) {
        if (child.dispose) child.dispose();
      });
      this.axesHelper = null;
    }
    if (minZ == null) return;
    const size = Math.max(span * 2, 40);
    const divisions = Math.max(8, Math.round(size / (span / 4 || 5)));
    const grid = new THREE.GridHelper(size, Math.min(divisions, 40), 0x3d4c60, 0x232d3b);
    grid.rotation.x = Math.PI / 2;
    grid.position.z = minZ - 0.02;
    this.gridHelper = grid;
    this.scene.add(grid);
    const arrowLength = Math.max(span * 0.28, 10);
    this.axesHelper = new THREE.Group();
    const axes = [
      [new THREE.Vector3(1, 0, 0), 0xd35b5b],
      [new THREE.Vector3(0, 1, 0), 0x5bd37a],
      [new THREE.Vector3(0, 0, 1), 0x5b8dd3]
    ];
    axes.forEach(function (item) {
      const arrow = new THREE.ArrowHelper(
        item[0],
        new THREE.Vector3(0, 0, 0),
        arrowLength,
        item[1],
        arrowLength * 0.18,
        arrowLength * 0.08
      );
      this.axesHelper.add(arrow);
    }.bind(this));
    this.scene.add(this.axesHelper);
    this.needsRender = true;
  };

  CamViewer.prototype.frame = function (bounds) {
    const box = bounds || this.contentBounds();
    if (!box) return;
    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    if (!(sphere.radius > 0)) return;
    const distance = (sphere.radius / Math.sin((this.camera.fov * Math.PI / 180) / 2)) * 1.15;
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    if (direction.lengthSq() < 1e-9) direction.set(-0.6, -0.7, 0.4).normalize();
    this.controls.target.copy(sphere.center);
    this.camera.position.copy(sphere.center).addScaledVector(direction, distance);
    this.camera.near = Math.max(0.1, distance / 100);
    this.camera.far = distance * 40;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.invalidate();
    if (this.onViewChange) this.onViewChange();
  };

  CamViewer.prototype.contentBounds = function () {
    const box = new THREE.Box3();
    let found = false;
    if (this.modelMesh && this.modelMesh.visible) {
      box.expandByObject(this.modelMesh);
      found = true;
    }
    if (this.stockMesh && this.stockMesh.visible) {
      box.expandByObject(this.stockMesh);
      found = true;
    }
    if (!found && this.stockGrid) {
      box.min.set(this.stockGrid.minX, this.stockGrid.minY, this.stockGrid.minZ);
      box.max.set(this.stockGrid.maxX, this.stockGrid.maxY, this.stockGrid.maxZ);
      found = true;
    }
    return found ? box : null;
  };

  CamViewer.prototype.setStandardView = function (id) {
    const views = standardViews();
    const chosen = views.filter(function (view) { return view.id === id; })[0];
    if (!chosen) return;
    const box = this.contentBounds() || new THREE.Box3(new THREE.Vector3(-20, -20, 0), new THREE.Vector3(20, 20, 40));
    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    const distance = (sphere.radius / Math.sin((this.camera.fov * Math.PI / 180) / 2)) * 1.15;
    this.controls.target.copy(sphere.center);
    this.camera.position.set(
      sphere.center.x + chosen.dir[0] * distance,
      sphere.center.y + chosen.dir[1] * distance,
      sphere.center.z + chosen.dir[2] * distance
    );
    this.camera.up.set(0, 0, 1);
    this.controls.update();
    this.invalidate();
    if (this.onViewChange) this.onViewChange();
  };

  CamViewer.prototype.activeStandardView = function () {
    const direction = this.camera.position.clone().sub(this.controls.target);
    if (direction.lengthSq() < 1e-9) return "";
    direction.normalize();
    let best = "";
    let bestDot = 0.985;
    standardViews().forEach(function (view) {
      const dot = direction.x * view.dir[0] + direction.y * view.dir[1] + direction.z * view.dir[2];
      if (dot > bestDot) {
        bestDot = dot;
        best = view.id;
      }
    });
    return best;
  };

  function buildGizmoCube() {
    const group = new THREE.Group();
    const size = 1;
    const colors = {
      right: 0xe8756f, left: 0x8a4a46,
      back: 0x74dc90, front: 0x3f7a55,
      top: 0x7cabec, bottom: 0x40598a
    };
    const materials = {
      right: new THREE.MeshBasicMaterial({ color: colors.right }),
      left: new THREE.MeshBasicMaterial({ color: colors.left }),
      back: new THREE.MeshBasicMaterial({ color: colors.back }),
      front: new THREE.MeshBasicMaterial({ color: colors.front }),
      top: new THREE.MeshBasicMaterial({ color: colors.top }),
      bottom: new THREE.MeshBasicMaterial({ color: colors.bottom })
    };
    const geometry = new THREE.BoxGeometry(size, size, size);
    const cube = new THREE.Mesh(geometry, [
      materials.right, materials.left,
      materials.top, materials.bottom,
      materials.back, materials.front
    ]);
    cube.userData.faces = ["right", "left", "top", "bottom", "back", "front"];
    group.add(cube);
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry),
      new THREE.LineBasicMaterial({ color: 0x0d1015 })
    );
    group.add(edges);
    group.userData.cube = cube;
    return group;
  }

  CamViewer.prototype.gizmoRect = function () {
    const width = this.lastWidth || 1;
    const height = this.lastHeight || 1;
    const size = Math.min(this.gizmoSize, width * 0.28);
    return {
      x: width - size - this.gizmoMargin,
      y: height - size - this.gizmoMargin,
      size: size
    };
  };

  CamViewer.prototype.gizmoFaceAt = function (px, py) {
    const rect = this.gizmoRect();
    if (px < rect.x || px > rect.x + rect.size || py < rect.y || py > rect.y + rect.size) return "";
    const ndc = new THREE.Vector2(
      ((px - rect.x) / rect.size) * 2 - 1,
      -(((py - rect.y) / rect.size) * 2 - 1)
    );
    this.gizmoRay.setFromCamera(ndc, this.gizmoCamera);
    const hits = this.gizmoRay.intersectObject(this.gizmo.userData.cube, false);
    if (!hits.length || hits[0].face == null) return "";
    const faceIndex = hits[0].face.materialIndex || 0;
    return this.gizmo.userData.cube.userData.faces[faceIndex] || "";
  };

  CamViewer.prototype.standardViews = standardViews;

  root.CamViewer = CamViewer;
})(typeof globalThis !== "undefined" ? globalThis : this);
