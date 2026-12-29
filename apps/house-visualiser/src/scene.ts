import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";

const range = (minimum: number, maximum: number) =>
  S.Finite.check(S.isBetween({ minimum, maximum }));
const coord = range(-45, 45);
const label = S.String.check(S.isBetweenLength(1, 60), S.isPattern(/\S/u));
const prose = S.String.check(S.isBetweenLength(1, 750));
const list = <A extends S.Top>(schema: A, max = 200, min = 0) =>
  S.Array(schema).check(S.isBetweenLength(min, max));
export const PointSchema = S.Tuple([coord, coord]);
export type Point = typeof PointSchema.Type;
export const RectSchema = S.Tuple([coord, coord, coord, coord]);
export type Rect = typeof RectSchema.Type;
const phase = S.Literals(["retained", "new"]);
const evidence = S.Struct({
  basis: S.Literals(["Traced", "Inferred", "Household"]),
  name: label,
  note: prose,
});
const opening = S.Struct({
  evidence: S.optionalKey(evidence),
  kind: S.Literals(["entry", "door", "slider", "window", "arch", "pocket"]),
  glazed: S.optionalKey(S.Boolean),
  hingeEnd: S.optionalKey(S.Boolean),
  reverse: S.optionalKey(S.Boolean),
  start: coord,
  end: coord,
  sill: range(0, 1.8),
  head: range(1, 2.55),
});
export type Opening = typeof opening.Type;
const WallSchema = S.Struct({
  axis: S.Literals(["x", "z"]),
  at: coord,
  start: coord,
  end: coord,
  thickness: range(0.06, 0.8),
  phase,
  openings: list(opening, 24),
});
export type Wall = typeof WallSchema.Type;
const ItemSchema = S.Struct({
  kind: S.Literals([
    "sofa",
    "armchair",
    "table",
    "chair",
    "bed",
    "counter",
    "sink",
    "hob",
    "tall",
    "fridge",
    "oven",
    "wardrobe",
    "desk",
    "shower",
    "basin",
    "wc",
    "bath",
    "laundry",
    "shelf",
    "coffee",
    "tv",
    "rug",
    "plant",
    "planter",
    "lamp",
    "cabinet",
    "dishwasher",
    "garage",
    "bench",
    "gardenSeat",
    "side",
    "stove",
  ]),
  box: RectSchema,
  face: S.Literals(["N", "S", "E", "W"]),
});
export type Item = typeof ItemSchema.Type;
const AccentSchema = S.Struct({
  kind: S.Literals(["hood", "print", "ledge", "mirror"]),
  at: PointSchema,
  span: range(0.35, 4),
  face: S.Literals(["S", "E", "N", "W"]),
});
export type Accent = typeof AccentSchema.Type;
export const RoomSchema = S.Struct({
  id: label,
  name: label,
  box: RectSchema,
  alcove: S.optionalKey(RectSchema),
  alcoveName: S.optionalKey(label),
  note: prose,
  area: S.optionalKey(range(0.1, 400)),
  anchor: S.optionalKey(PointSchema),
});
export type Room = typeof RoomSchema.Type;
const RoofSchema = S.Struct({
  box: RectSchema,
  form: S.Literals(["ridge-x", "ridge-z", "low"]),
  ceiling: S.optionalKey(range(2.4, 6)),
  vaultFrom: S.optionalKey(coord),
  rise: range(0, 4.5),
  phase,
  lights: list(RectSchema, 16),
  pv: list(RectSchema, 12),
});
export type Roof = typeof RoofSchema.Type;

export const CourtSchema = S.Struct({
  northBank: S.optionalKey(S.Struct({ setback: range(1, 12), returnAt: range(-4, 28) })),
  connection: S.optionalKey(S.Struct({ from: PointSchema, to: PointSchema, width: range(2, 7) })),
  drive: list(RectSchema, 16, 1),
  bays: list(RectSchema, 6, 1),
  planting: list(S.Struct({ box: RectSchema, height: range(0.2, 2.5) }), 20),
  car: S.Struct({
    length: range(3, 6.5),
    breadth: range(1.4, 2.7),
    rear: range(0.4, 1.8),
    radius: range(3, 9),
    straight: range(0.1, 5),
  }),
  note: prose,
});
export type Court = typeof CourtSchema.Type;
export const carBox: (court: Court, bay: Rect) => Rect = function carBox(court, bay) {
  const [x, z] = centre(bay);
  const { length, breadth } = court.car;
  return [x - breadth / 2, z - length / 2, x + breadth / 2, z + length / 2];
};

export const SceneSchema = S.Struct({
  court: S.optionalKey(CourtSchema),
  version: S.Literal(1),
  frame: S.Literal("house-m-v1"),
  id: S.String.check(S.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  name: label,
  origin: S.Literals(["Existing", "Proposal", "Concept"]),
  summary: prose,
  tradeoff: prose,
  roofNote: prose,
  source: prose,
  slabs: list(S.Struct({ box: RectSchema, phase }), 30, 1),
  paving: list(RectSchema, 24),
  walls: list(WallSchema, 180, 4),
  removed: list(RectSchema, 60),
  rooms: list(RoomSchema, 60, 1),
  items: list(ItemSchema, 240),
  terrace: S.optionalKey(list(ItemSchema, 30)),
  accents: S.optionalKey(list(AccentSchema, 40)),
  roofs: list(RoofSchema, 24, 1),
  canopy: S.optionalKey(
    S.Struct({
      box: RectSchema,
      posts: list(RectSchema, 12),
      screens: S.optionalKey(list(RectSchema, 5)),
      cover: S.optionalKey(S.Literal("main-roof")),
      note: prose,
    }),
  ),
  chimney: S.optionalKey(RectSchema),
  hatch: S.optionalKey(RectSchema),
  timberEntrance: S.optionalKey(S.Boolean),
  entryFace: S.Literals(["N", "S", "E", "W"]),
  route: list(PointSchema, 24),
  serving: S.optionalKey(list(PointSchema, 24, 2)),
  views: S.optionalKey(S.Record(S.String, S.Tuple([PointSchema, PointSchema]))),
  extensionTable: S.optionalKey(RectSchema),
  measures: list(
    S.Struct({
      name: label,
      from: PointSchema,
      to: PointSchema,
      hosting: S.optionalKey(S.Boolean),
    }),
    20,
  ),
});
export type Scene = typeof SceneSchema.Type;
export type Face = Scene["entryFace"];
export const width = ([x, , u]: Rect) => u - x;
export const depth = ([, z, , v]: Rect) => v - z;
export const area = (r: Rect) => width(r) * depth(r);
export const centre: (input0: Rect) => Point = ([x, z, u, v]) => [(x + u) / 2, (z + v) / 2];
export const contains = ([x, z, u, v]: Rect, [px, pz]: Point, r = 0) =>
  px >= x - r && px <= u + r && pz >= z - r && pz <= v + r;
export const overlaps = (a: Rect, b: Rect, t = 0.001) =>
  a[2] > b[0] + t && a[0] < b[2] - t && a[3] > b[1] + t && a[1] < b[3] - t;
export const inset: (input0: Rect, n: number) => Rect = ([x, z, u, v], n) => [
  x + n,
  z + n,
  u - n,
  v - n,
];
export const bounds: (boxes: readonly Rect[]) => Rect = function bounds(boxes) {
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ];
};
export const footprint = (s: Scene) => bounds(s.slabs.map((a) => a.box));
export const gross = (s: Scene) =>
  s.slabs.reduce((m, p) => m + (p.phase === "new" ? area(p.box) : 0), 0);
export const roomBoxes: (r: Room) => readonly Rect[] = (r) =>
  r.alcove ? [r.box, r.alcove] : [r.box];
export const inRoom = (r: Room, p: Point) => roomBoxes(r).some((q) => contains(q, p));
export const roomArea = (r: Room) => r.area ?? roomBoxes(r).reduce((a, b) => a + area(b), 0);
export const roomAt = (s: Scene, p: Point) => s.rooms.find((r) => inRoom(r, p));
export const inside = (s: Scene, p: Point) => s.slabs.some((a) => contains(a.box, p));
export const along: (w: Wall, a: number, offset?: number) => Point = (w, a, offset = 0) =>
  w.axis === "x" ? [a, w.at + offset] : [w.at + offset, a];
export const strip: (w: Wall, start?: number, end?: number, t?: number) => Rect = function strip(
  w,
  start = w.start,
  end = w.end,
  t = w.thickness,
) {
  const a = along(w, start, -t / 2);
  const b = along(w, end, t / 2);
  return [a[0], a[1], b[0], b[1]];
};
const hingedBounds: (w: Wall, o: Opening) => Rect = (w, o) => {
  const at = o.hingeEnd === true ? o.end - 0.024 : o.start + 0.024;
  const sign = o.reverse === true ? -1 : 1;
  const a = along(w, at - 0.022, sign * (w.thickness / 2 - 0.022));
  const b = along(w, at + 0.022, sign * (w.thickness / 2 + o.end - o.start - 0.086));
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
};
export const openLeaf = (w: Wall, o: Opening) =>
  o.kind === "door" || o.kind === "entry" ? hingedBounds(w, o) : undefined;
export const inDoorSwing = function inDoorSwing(w: Wall, o: Opening, q: Rect) {
  if (o.kind !== "door" && o.kind !== "entry") {
    return false;
  }
  const side = o.reverse === true ? -1 : 1;
  const hinge = o.hingeEnd === true ? o.end : o.start;
  const edge = side * (w.thickness / 2 - 0.022);
  const x = w.axis === "x" ? 0 : 1;
  const z = x === 0 ? 1 : 0;
  const endX = x === 0 ? 2 : 3;
  const endZ = z === 0 ? 2 : 3;
  const a = o.hingeEnd === true ? hinge - q[endX] : q[x] - hinge;
  const b = o.reverse === true ? w.at + edge - q[endZ] : q[z] - (w.at + edge);
  const dx = q[endX] - q[x];
  const dz = q[endZ] - q[z];
  return (
    a + dx > 0 && b + dz > 0 && Math.hypot(Math.max(0, a), Math.max(0, b)) < o.end - o.start - 0.064
  );
};
export const solids = (w: Wall) => {
  const boxes: Rect[] = [];
  let last = w.start;
  for (const o of w.openings) {
    if (o.start > last) {
      boxes.push(strip(w, last, o.start));
    }
    last = o.end;
  }
  if (w.end > last) {
    boxes.push(strip(w, last, w.end));
  }
  return boxes;
};
export const directions: Record<Face, Point> = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
export const entrance = function entrance(s: Scene) {
  for (const w of s.walls) {
    const door = w.openings.find((o) => o.kind === "entry");
    if (door) {
      return { wall: w, door, point: along(w, (door.start + door.end) / 2) };
    }
  }
  throw new Error("Missing entrance in validated scene");
};
export class InvalidDesign extends Data.TaggedError("InvalidDesign")<{ message: string }> {}
const invalid = (message: string) => new InvalidDesign({ message });
const validBox = (box: Rect) => width(box) >= 0.025 && depth(box) >= 0.025;
const inspectWall = function inspectWall(w: Wall) {
  if (w.end <= w.start) {
    return "A wall runs backwards or has no length.";
  }
  let last = w.start;
  for (const o of w.openings) {
    if (o.glazed === true && o.kind !== "door") {
      return "Glazed leaves belong on hinged doors.";
    }
    if (o.start < last || o.end > w.end || o.end - o.start < 0.15) {
      return "Check opening order, widths and wall ends.";
    }
    if (
      o.head <= o.sill ||
      (o.kind !== "window" && (o.sill !== 0 || o.head < 1.9 || o.end - o.start < 0.6))
    ) {
      return "An opening has unusable sill, head or width.";
    }
    last = o.end;
  }
  return null;
};

const ceilingHost = function ceilingHost(roofs: readonly Roof[], r: Roof) {
  const [x, z, u, v] = r.box;
  const stop = r.vaultFrom;
  return stop !== undefined && r.form === "ridge-z" && stop > z && stop < v
    ? roofs.find(
        (a) => a.form === "ridge-x" && contains(a.box, [x, z]) && contains(a.box, [u, stop]),
      )
    : undefined;
};
const inspectRoof = function inspectRoof(r: Roof, roofs: readonly Roof[]) {
  if (r.vaultFrom !== undefined) {
    const stop = r.vaultFrom;
    const host = ceilingHost(roofs, r);
    if (!host) {
      return "Start the gable vault within the cross roof that covers it.";
    }
    const overlap: Rect = [r.box[0], r.box[1], r.box[2], stop];
    if (r.lights.some((q) => q[1] <= stop) || host.lights.some((q) => overlaps(q, overlap))) {
      return "Keep rooflights clear of the junction between the two ceilings.";
    }
  }
  const openings = [...r.lights, ...r.pv];
  if (r.form !== "low" && r.rise < 0.1) {
    return "A pitched roof needs a rise.";
  }
  for (const [i, b] of openings.entries()) {
    if (!validBox(b) || !contains(r.box, [b[0], b[1]]) || !contains(r.box, [b[2], b[3]])) {
      return "Check the position of rooflights and panels.";
    }
    if (openings.slice(i + 1).some((a) => overlaps(a, b))) {
      return "Roof openings and panels overlap.";
    }
  }
  return null;
};

export const sideSeating: (box: Rect) => Item[] = function sideSeating(box) {
  const vertical = depth(box) > width(box);
  const length = vertical ? depth(box) : width(box);
  const places = Math.floor((length + 0.001) / 0.65);
  const seats: Item[] = [];
  const [x, z, u, v] = box;
  for (let n = 0; n < places; n += 1) {
    const at = (vertical ? z : x) + ((n + 0.5) * length) / places;
    if (vertical) {
      seats.push(
        { kind: "chair", box: [x - 0.47, at - 0.23, x - 0.01, at + 0.23], face: "E" },
        { kind: "chair", box: [u + 0.01, at - 0.23, u + 0.47, at + 0.23], face: "W" },
      );
    } else {
      seats.push(
        { kind: "chair", box: [at - 0.23, z - 0.47, at + 0.23, z - 0.01], face: "S" },
        { kind: "chair", box: [at - 0.23, v + 0.01, at + 0.23, v + 0.47], face: "N" },
      );
    }
  }
  return seats;
};

export const diningLayout = function diningLayout(s: Scene, extended: boolean) {
  const table = s.items.find((i) => i.kind === "table");
  const terrace = s.terrace ?? [];
  if (!table) {
    return { table, seats: [], items: [...s.items, ...terrace] };
  }
  const seatZone = inset(table.box, -0.56);
  const isSeat = (i: Item) => i.kind === "chair" && overlaps(i.box, seatZone);
  if (!extended || !s.extensionTable) {
    return { table, seats: s.items.filter(isSeat), items: [...s.items, ...terrace] };
  }
  const expanded = { ...table, box: bounds([table.box, s.extensionTable]) };
  const seats = sideSeating(expanded.box);
  const items = s.items.filter((i) => !isSeat(i)).map((i) => (i === table ? expanded : i));
  return {
    table: expanded,
    seats,
    items: [...items, ...seats, ...terrace.filter((i) => !isSeat(i))],
  };
};
export const furnished: (s: Scene, extended: boolean) => readonly Item[] = function furnished(
  s,
  extended,
) {
  return extended ? diningLayout(s, true).items : [...s.items, ...(s.terrace ?? [])];
};
const onFloor = function onFloor(s: Scene, q: Rect) {
  let covered = 0;
  for (const { box: r } of s.slabs) {
    const w = Math.min(r[2], q[2]) - Math.max(q[0], r[0]);
    const d = Math.min(r[3], q[3]) - Math.max(q[1], r[1]);
    covered += Math.max(0, w) * Math.max(0, d);
  }
  return Math.abs(area(q) - covered) < 0.0001;
};

export const porchRoof = function porchRoof(s: Scene) {
  const cover = s.canopy;
  return cover?.cover === "main-roof"
    ? s.roofs.find((r) => {
        const [x, z, u, v] = cover.box;
        return r.form !== "low" && contains(r.box, [x, z]) && contains(r.box, [u, v]);
      })
    : undefined;
};
const validCanopy = function validCanopy(s: Scene) {
  const cover = s.canopy;
  return (
    !cover ||
    (validBox(cover.box) &&
      (cover.cover !== "main-roof" || !!porchRoof(s)) &&
      [...cover.posts, ...(cover.screens ?? [])].every(
        (q) =>
          validBox(q) && contains(cover.box, [q[0], q[1]]) && contains(cover.box, [q[2], q[3]]),
      ) &&
      !s.slabs.some((a) => overlaps(a.box, cover.box)))
  );
};
const inspectViews = function inspectViews(s: Scene) {
  for (const [id, [eye, look]] of Object.entries(s.views ?? {})) {
    const r = s.rooms.find((a) => a.id === id);
    if (
      !r ||
      !inRoom(r, eye) ||
      !inRoom(r, look) ||
      Math.hypot(eye[0] - look[0], eye[1] - look[1]) < 0.2
    ) {
      return `Check the viewpoint in ${s.name} / ${id}. Keep the eye and target in the room.`;
    }
  }
  return null;
};
const joined = function joined(a: Rect, b: Rect) {
  const x = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const z = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return (Math.abs(x) < 0.001 && z > 0.1) || (Math.abs(z) < 0.001 && x > 0.1);
};
const inspectCourt = function inspectCourt(s: Scene) {
  const c = s.court;
  if (!c) {
    return null;
  }
  if (c.connection && c.connection.to[0] - c.connection.from[0] < 2) {
    return "Set the approach from west to east with a clear run.";
  }
  const beds = c.planting.map((a) => a.box);
  const buildings = s.slabs.map((a) => a.box);
  const surfaces = [...c.drive, ...c.bays, ...beds];
  if (!surfaces.every(validBox)) {
    return "Check the corners of the drive, planting and parking spaces.";
  }
  if (surfaces.some((r) => buildings.some((b) => overlaps(r, b)))) {
    return "Keep parking, planting and the drive outside the house.";
  }
  if (beds.some((b) => c.drive.some((q) => overlaps(b, q)))) {
    return "Keep the planting clear of the driveway.";
  }
  if (c.car.rear >= c.car.length / 2) {
    return "Check the distance from the back axle to the bumper.";
  }
  for (const [i, b] of c.bays.entries()) {
    if (
      width(b) < c.car.breadth ||
      depth(b) < c.car.length ||
      !c.drive.some((r) => contains(r, [b[0], b[1]]) && contains(r, [b[2], b[3]]))
    ) {
      return "A car does not fit its space on the drive.";
    }
    if (
      [...c.bays.slice(i + 1), ...(s.canopy?.posts ?? []), ...s.paving].some((q) => overlaps(q, b))
    ) {
      return "Parking bays overlap or conflict with the entrance or terrace.";
    }
  }
  return null;
};
const inspectRooms = function inspectRooms(s: Scene) {
  if (new Set(s.rooms.map((r) => r.id)).size !== s.rooms.length) {
    return "Room identifiers must be unique.";
  }
  for (const r of s.rooms) {
    if (r.alcoveName !== undefined && r.alcoveName !== null && r.alcoveName !== "" && !r.alcove) {
      return "A named alcove needs its own floor rectangle.";
    }
    if (r.alcove && (!validBox(r.alcove) || !onFloor(s, r.alcove) || !joined(r.box, r.alcove))) {
      return "An alcove must meet the side of its room without overlapping.";
    }
    if (!onFloor(s, r.box) || (r.anchor && !contains(r.box, r.anchor))) {
      return `Check the floor and label for ${r.name}.`;
    }
  }
  return inspectViews(s);
};
const inspectFloor = function inspectFloor(s: Scene) {
  const loose = [s.chimney, s.hatch, s.extensionTable].filter((r): r is Rect => r !== undefined);
  if (!validCanopy(s)) {
    return "Check the open canopy and keep it outside the enclosed footprint.";
  }
  const boxes = [...s.slabs, ...s.rooms, ...s.items, ...s.roofs, ...(s.terrace ?? [])].map(
    (a) => a.box,
  );
  if (![...boxes, ...s.removed, ...s.paving, ...loose].every(validBox)) {
    return "Use rectangles with increasing x and z coordinates.";
  }
  for (const [i, a] of s.slabs.entries()) {
    if (s.slabs.slice(i + 1).some((b) => overlaps(a.box, b.box))) {
      return "Enclosed footprints overlap. Count each area only once.";
    }
  }
  if (!loose.every((r) => onFloor(s, r))) {
    return "Keep the flue, roof feature and table within the house.";
  }
  for (const a of s.accents ?? []) {
    if (!inside(s, a.at)) {
      return "An interior finish falls outside the house.";
    }
  }
  return inspectRooms(s);
};
const inspectOpenings = function inspectOpenings(s: Scene) {
  for (const w of s.walls) {
    const issue = inspectWall(w);
    if (issue) {
      return issue;
    }
  }
  for (const r of s.roofs) {
    const issue = inspectRoof(r, s.roofs);
    if (issue) {
      return issue;
    }
  }
  if (s.walls.flatMap((w) => w.openings).filter((o) => o.kind === "entry").length !== 1) {
    return "Mark exactly one main entrance.";
  }
  const { point, wall } = entrance(s);
  if ((wall.axis === "x") !== ["N", "S"].includes(s.entryFace)) {
    return "Entrance direction and wall disagree.";
  }
  const [dx, dz] = directions[s.entryFace];
  if (
    inside(s, [point[0] + dx * 0.5, point[1] + dz * 0.5]) ||
    !inside(s, [point[0] - dx * 0.5, point[1] - dz * 0.5])
  ) {
    return "Entrance must connect outside to the house.";
  }
  return null;
};
const inspectLeaf = function inspectLeaf(s: Scene) {
  const leaf = s.extensionTable;
  if (!leaf) {
    return null;
  }
  const table = s.items.find((t) => t.kind === "table");
  if (!table) {
    return "Add a dining table before extending it.";
  }
  const q = table.box;
  const axis = width(q) > depth(q) ? 0 : 1;
  const cross = axis === 0 ? 1 : 0;
  const endAxis = axis === 0 ? 2 : 3;
  const endCross = cross === 0 ? 2 : 3;
  const touches =
    Math.min(Math.abs(leaf[axis] - q[endAxis]), Math.abs(leaf[endAxis] - q[axis])) < 0.001;
  if (
    !touches ||
    Math.abs(leaf[cross] - q[cross]) > 0.001 ||
    Math.abs(leaf[endCross] - q[endCross]) > 0.001
  ) {
    return "The extension must meet the full short edge of the dining table.";
  }
  return null;
};
const solidItem = (i: Item) => i.kind !== "rug" && i.kind !== "lamp";
export const doorConflicts = function doorConflicts(s: Scene) {
  const normal = furnished(s, false).filter(solidItem);
  const extended = s.extensionTable ? furnished(s, true).filter(solidItem) : [];
  const conflicts: string[] = [];
  for (const wall of s.walls) {
    for (const door of wall.openings) {
      if (door.kind !== "entry" && door.kind !== "door") {
        continue;
      }
      const blocks = (item: Item) => inDoorSwing(wall, door, item.box);
      const everyday = normal.find(blocks);
      const hosting = extended.find(blocks);
      const clash = everyday ?? hosting;
      if (clash) {
        const where = door.kind === "entry" ? "entrance door" : "door";
        const when = everyday ? "" : " with the table extended";
        const at = centre(clash.box)
          .map((n) => n.toFixed(2))
          .join(", ");
        conflicts.push(`The ${clash.kind} at ${at} m blocks the ${where} swing${when}.`);
      }
    }
  }
  return conflicts;
};
const inspectFurniture = function inspectFurniture(s: Scene, extended: boolean) {
  const chairs = furnished(s, extended);
  const items = chairs.filter(solidItem);
  for (const t of chairs) {
    if (s.terrace?.includes(t) === true) {
      if (!s.paving.some((r) => contains(r, centre(t.box)))) {
        return "Place outdoor furniture on the patio.";
      }
    } else if (!onFloor(s, t.box)) {
      return `The ${t.kind} is outside the floor footprint.`;
    }
  }
  const walls = s.walls.flatMap((w) => [
    ...solids(w),
    ...w.openings.filter((o) => o.kind === "window").map((o) => strip(w, o.start, o.end)),
  ]);
  for (const [i, t] of items.entries()) {
    const clash = items.slice(i + 1).find((other) => overlaps(t.box, other.box));
    if (clash) {
      return `The ${t.kind} overlaps a ${clash.kind}${extended ? " with the table extended" : ""}.`;
    }
    if (walls.some((r) => overlaps(t.box, r, 0.012))) {
      return `The ${t.kind} intersects a wall at ${centre(t.box)
        .map((n) => n.toFixed(2))
        .join(", ")} m.`;
    }
  }
  return null;
};
export const geometryProblem = function geometryProblem(s: Scene) {
  return (
    inspectFloor(s) ??
    inspectCourt(s) ??
    inspectOpenings(s) ??
    inspectLeaf(s) ??
    inspectFurniture(s, false) ??
    (s.extensionTable && inspectFurniture(s, true))
  );
};
const decode = S.decodeUnknownEffect(SceneSchema, { onExcessProperty: "error" });
export const validate = (input: unknown) =>
  decode(input).pipe(
    Effect.mapError((e) => invalid(`Check the version and fields. ${e.message.slice(0, 180)}`)),
    Effect.flatMap((scene) => {
      const problem = geometryProblem(scene);
      return problem !== undefined && problem !== null && problem !== ""
        ? Effect.fail(invalid(problem))
        : Effect.succeed(scene);
    }),
  );
export const localVariant = (value: unknown) =>
  validate(value).pipe(
    Effect.map((s) =>
      s.origin === "Concept"
        ? s
        : {
            ...s,
            origin: "Concept" as const,
            source: `Local variation of a ${s.origin === "Proposal" ? "proposal" : "baseline"} file. Check its geometry, description and areas independently.`,
          },
    ),
  );
export const fitsDesignFile = (scene: Scene) =>
  new TextEncoder().encode(JSON.stringify(scene)).byteLength <= 512_000;
export const parseDesign = (text: string) =>
  Effect.try({
    try: () => {
      const value: unknown = JSON.parse(text);
      return value;
    },
    catch: () => invalid("Choose a valid JSON design file."),
  }).pipe(
    Effect.flatMap(localVariant),
    Effect.filterOrFail(fitsDesignFile, () =>
      invalid("The local variation exceeds 500 KiB. Reduce the file and try again."),
    ),
  );
export const checked = (s: Scene) => Effect.runSync(validate(s));
