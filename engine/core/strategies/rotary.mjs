// Rotary finishing for a part held on the rotary axis: the tool travels up
// or down while the part turns, so the pass is a helix around the Z axis
// through the centre. The tool faces the axis and is rested against the
// surface; a lead angle turns it into the feed.

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

export const ROTARY_DEFAULTS = {
  strategy: "rotary",
  pitch: 0.3,
  pointSpacing: 0.5,
  leadAngle: 0,
  fromStockTop: true,
  direction: "climb",
};

export async function rotary({ backend, tool, setup, params, onProgress = () => {} }) {
  const pitch = positive(params.pitch, "Feed per revolution");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const lead = (Number(params.leadAngle) || 0) * (Math.PI / 180);
  const bounds = backend.bounds;
  const center = Array.isArray(params.center) && params.center.length === 2 ? params.center.map(Number) : [(bounds.min[0] + bounds.max[0]) / 2, (bounds.min[1] + bounds.max[1]) / 2];
  const radius = Math.max(...[bounds.min[0], bounds.max[0]].map((x) => Math.abs(x - center[0])), ...[bounds.min[1], bounds.max[1]].map((y) => Math.abs(y - center[1]))) + tool.radius + 0.5;
  const top = params.fromStockTop !== false ? Math.max(setup.stock.max[2], bounds.max[2]) : bounds.max[2];
  const bottom = bounds.min[2];
  const turns = Math.max(1, (top - bottom) / pitch);
  const climb = params.direction !== "conventional";
  // The tool is on the outside of the cylinder of `radius` looking in.
  const samples = Math.max(8, Math.ceil((2 * Math.PI * radius * turns) / spacing));
  const passes = [];
  const run = [];
  // Climb milling turns the tool axis towards the feed; conventional away.
  const sense = climb ? 1 : -1;
  for (let step = 0; step <= samples; step += 1) {
    const theta = (2 * Math.PI * turns * step) / samples;
    const z = top - pitch * (theta / (2 * Math.PI));
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    // Facing the axis (inward), turned by the lead angle towards the feed.
    const inward = [-cos, -sin];
    const along = [-sense * sin, sense * cos];
    const axis = [inward[0] * Math.cos(lead) + along[0] * Math.sin(lead), inward[1] * Math.cos(lead) + along[1] * Math.sin(lead), 0];
    // The assembly brings the tool in along its axis as far as the model is
    // deep, to the drive's point: so the point is the axis itself, and the
    // tool comes in from outside the stock to rest on the surface. A point
    // out where the tool starts would end the search there, short of any
    // part slimmer than the stock.
    run.push({
      x: center[0],
      y: center[1],
      surface: z,
      n: null,
      feed: [along[0], along[1], 0],
      axis,
    });
  }
  if (run.length > 1) passes.push(run);
  onProgress(1, "Done");
  return { passes, info: { turns, radius, center } };
}
