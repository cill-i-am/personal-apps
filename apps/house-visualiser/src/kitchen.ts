import { upperIndex } from "./geometry-index";
import {
  area,
  along,
  centre,
  contains,
  depth,
  directions,
  inRoom,
  overlaps,
  roomBoxes,
  roomArea,
  width,
} from "./scene";
import type { Item, Point, Rect, Room, Scene } from "./scene";

export const kitchenColumns = [
  ["longest", "Prep", "m"],
  ["total", "Total", "m"],
  ["reach", "Cold to sink", "m"],
  ["vertical", "Side", "m²"],
  ["overhead", "Roof", "m²"],
] as const;

const frontage: (i: Item) => Point = function frontage(i) {
  const [x, z] = centre(i.box);
  const [dx, dz] = directions[i.face];
  return [x + (dx * width(i.box)) / 2, z + (dz * depth(i.box)) / 2];
};
export const workingStrip: (i: Item, distance: number) => Rect = function workingStrip(
  i,
  distance,
) {
  const [x, z, u, v] = i.box;
  const frontageByFace: Record<Item["face"], Rect> = {
    N: [x, z - distance, u, z],
    S: [x, v, u, v + distance],
    W: [x - distance, z, x, v],
    E: [u, z, u + distance, v],
  };
  return frontageByFace[i.face];
};
const sections = function sections(i: Item, items: readonly Item[]) {
  const [dx] = directions[i.face];
  const [px, pz] = frontage(i);
  const plane = dx ? px : pz;
  const strip = workingStrip(i, 0.38);
  const axis = dx ? 1 : 0;
  let segments: [number, number][] = [[i.box[axis], i.box[upperIndex(axis)]]];
  for (const other of items) {
    if (other === i || !overlaps(strip, other.box)) {
      continue;
    }
    const lo = other.box[axis];
    const hi = other.box[upperIndex(axis)];
    segments = segments
      .flatMap<[number, number]>(([a, b]) => [
        [a, Math.min(b, lo)],
        [Math.max(a, hi), b],
      ])
      .filter(([a, b]) => a < b);
  }
  return segments.map(([start, end]) => ({ face: i.face, start, end, plane }));
};

const runs = function runs(items: readonly Item[]) {
  const spans = items
    .filter((i) => i.kind === "counter" || i.kind === "dishwasher")
    .flatMap((i) => sections(i, items))
    .toSorted((a, b) => a.start - b.start);
  const merged: typeof spans = [];
  for (const s of spans) {
    const end = merged.find(
      (r) =>
        r.face === s.face &&
        Math.abs(s.plane - r.plane) < 0.04 &&
        Math.abs(s.start - r.end) < 0.015,
    );
    if (end) {
      end.end = s.end;
    } else {
      merged.push({ ...s });
    }
  }
  return merged.map((r) => {
    const centreline = (r.start + r.end) / 2;
    const [dx, dz] = directions[r.face];
    const sample: Point = dx
      ? [r.plane - dx * 0.29, centreline]
      : [centreline, r.plane - dz * 0.29];
    return { sample, length: r.end - r.start };
  });
};
const openings = function openings(s: Scene, room: Room) {
  let vertical = 0;
  let overhead = 0;
  for (const w of s.walls) {
    for (const o of w.openings) {
      if (o.kind !== "window" && o.kind !== "slider") {
        continue;
      }
      if (
        roomBoxes(room).some((q) =>
          contains(q, along(w, (o.start + o.end) / 2), w.thickness / 2 + 0.03),
        )
      ) {
        vertical += (o.end - o.start) * (o.head - o.sill);
      }
    }
  }
  for (const r of s.roofs) {
    for (const b of r.lights) {
      if (inRoom(room, centre(b))) {
        overhead += area(b);
      }
    }
  }
  return { vertical, overhead };
};
export const kitchenFacts = function kitchenFacts(s: Scene) {
  const room = s.rooms.find((r) => r.id === "kitchen");
  if (!room) {
    return room;
  }
  const items = s.items.filter(
    (i) => i.kind !== "rug" && i.kind !== "lamp" && inRoom(room, centre(i.box)),
  );
  const spans = runs(items).toSorted((a, b) => b.length - a.length);
  const cold = items.find((i) => i.kind === "fridge");
  const sink = items.find((i) => i.kind === "sink");
  const parts = {
    ...openings(s, room),
    prep: spans[0]?.sample,
    longest: spans[0]?.length ?? 0,
    total: spans.reduce((sum, run) => sum + run.length, 0),
    floor: roomArea(room),
  };
  if (!cold || !sink) {
    return { ...parts, reach: undefined };
  }
  const [x, z] = frontage(cold);
  const [u, v] = frontage(sink);
  return { ...parts, reach: Math.hypot(u - x, v - z) };
};
