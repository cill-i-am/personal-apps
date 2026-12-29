import { checked } from "../src/scene";
import type { Wall, Rect } from "../src/scene";

const side = (axis: Wall["axis"], at: number, ...openings: Wall["openings"]) =>
  ({
    axis,
    at,
    start: 0,
    end: 7,
    thickness: 0.16,
    phase: "new",
    openings,
  }) satisfies Wall;
const box: Rect = [0, 0, 7, 7];
const square = (id: string, light: Rect) =>
  checked({
    version: 1,
    frame: "house-m-v1",
    id,
    name: id,
    origin: "Concept",
    summary: "Square test cell",
    tradeoff: "Single room",
    roofNote: "One roof opening",
    source: "Generated unit grid",
    slabs: [{ box, phase: "new" }],
    rooms: [{ id: "kitchen", name: "Cell", box, note: "Unit grid" }],
    walls: [
      side("x", 0, { kind: "entry", start: 3, end: 4, sill: 0, head: 2 }),
      side("x", 7, { kind: "window", start: 2, end: 4, sill: 1, head: 2 }),
      side("z", 0),
      side("z", 7),
    ],
    roofs: [{ box, form: "low", rise: 0, phase: "new", lights: [light], pv: [] }],
    items: [
      { kind: "fridge", face: "S", box: [1, 1, 2, 2] },
      { kind: "counter", face: "S", box: [2, 1, 4, 2] },
      { kind: "sink", face: "S", box: [5, 1, 6, 2] },
      { kind: "counter", face: "N", box: [3, 5, 4, 6] },
    ],
    entryFace: "N",
    paving: [],
    removed: [],
    route: [],
    measures: [],
  });
export const singleLight = square("unit", [2, 2, 3, 3]);
export const wideLight = square("double", [2, 2, 4, 3]);
export const squareLight = square("four", [2, 2, 4, 4]);
