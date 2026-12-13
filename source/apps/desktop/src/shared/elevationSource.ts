export function elevationTileJSON(dataset: "terrain-rgb-v2" | "ocean-rgb", apiKey: string) {
  return `https://api.maptiler.com/tiles/${dataset}/tiles.json?key=${encodeURIComponent(apiKey)}`;
}
