import { lineage, selectedLocation, selectedSegment } from "./core.js";
import type { RouteSelection, Segment, SelectedServices } from "./core.js";

type LocationWitness<S> =
  S extends Segment<infer L, unknown, unknown> ? (location: L) => void : never;
type AcceptedLocation<S> = LocationWitness<S> extends (location: infer L) => void ? L : never;

export function atRoute<L, A, R, S extends Segment<never, A, R> = Segment<L, A, R>>(
  location: L & NoInfer<AcceptedLocation<S>>,
  segment: S,
): RouteSelection<L, SelectedServices<S>>;
export function atRoute<L, R>(location: L, segment: Segment<L, unknown, R>) {
  return {
    [selectedLocation]: location,
    [selectedSegment]: () => lineage(segment, location),
  };
}
