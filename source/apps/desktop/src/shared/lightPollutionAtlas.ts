export const lightPollutionAtlas = "https://djlorenz.github.io/astronomy";
export const lightPollutionRasterTiles = `${lightPollutionAtlas}/image_tiles/tiles2025`;
export const lightPollutionMaxZoom = 6;
export const lightPollutionCoverage = [-180, -65, 180, 75] as const;

export function isLightPollutionRaster(url: URL) {
  return url.origin === new URL(lightPollutionAtlas).origin && !url.username && !url.password && !url.search && !url.hash &&
    /^\/astronomy\/image_tiles\/tiles2025\/(?:black|tile_[0-6]_\d{1,2}_\d{1,2})\.png$/.test(url.pathname);
}
