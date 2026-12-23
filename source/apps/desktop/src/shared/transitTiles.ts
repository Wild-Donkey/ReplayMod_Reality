export const TRANSIT_TILE_ORIGIN = "https://loom.cs.uni-freiburg.de";
export const TRANSIT_NETWORKS = ["subway-lightrail", "tram", "rail-commuter"] as const;
export const TRANSIT_MIN_ZOOM = 6;
// The public service publishes the geographic tiles through z17. MapLibre
// reuses those tiles when zooming in further.
export const TRANSIT_MAX_ZOOM = 17;
