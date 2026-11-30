import type {Map as GLMap} from "maplibre-gl";
import type {PointDataset} from "../../../../../../packages/data/src";

export const POINT_HIT_RADIUS = 12;

const normalizeLongitudeDelta = (longitude: number, reference: number) =>
  longitude - reference - 360 * Math.floor((longitude - reference + 180) / 360);

type NearestMapPoint = {timestamp: number; coordinate: [number, number]};

export const findNearestMapPoint = (
  map: Pick<GLMap, "project" | "unproject">,
  point: {x: number; y: number},
  pointDataset: PointDataset,
): NearestMapPoint | null => {
  const clickLocation = map.unproject([point.x, point.y]);
  // With bearing or pitch, any of the four corners can be the extremum.
  const corners = [-POINT_HIT_RADIUS, POINT_HIT_RADIUS].flatMap(dx =>
    [-POINT_HIT_RADIUS, POINT_HIT_RADIUS].map(dy => map.unproject([point.x + dx, point.y + dy])));
  const maximumLongitudeDelta = Math.min(180, Math.max(...corners.map(corner => Math.abs(corner.lng - clickLocation.lng))));
  const minimumLatitude = Math.min(...corners.map(corner => corner.lat));
  const maximumLatitude = Math.max(...corners.map(corner => corner.lat));
  let nearest: NearestMapPoint | null = null;
  let nearestDistanceSquared = POINT_HIT_RADIUS * POINT_HIT_RADIUS;
  let nearestPriority = -1;

  const inspectPoints = (
    coordinates: ArrayLike<number>,
    timestamps: ArrayLike<number>,
    priority: number,
  ) => {
    const pointCount = Math.min(
      timestamps.length,
      Math.floor(coordinates.length / 2),
    );

    for (let index = 0; index < pointCount; index += 1) {
      const coordinateIndex = index * 2;
      const longitude = coordinates[coordinateIndex];
      const latitude = coordinates[coordinateIndex + 1];

      if (
        latitude < minimumLatitude ||
        latitude > maximumLatitude ||
        Math.abs(normalizeLongitudeDelta(longitude, clickLocation.lng)) >
          maximumLongitudeDelta
      ) {
        continue;
      }

      // Project the same repeated world that is under the pointer.
      const projectedPoint = map.project([clickLocation.lng + normalizeLongitudeDelta(longitude, clickLocation.lng), latitude]);
      const horizontalDistance = projectedPoint.x - point.x;
      const verticalDistance = projectedPoint.y - point.y;
      const distanceSquared =
        horizontalDistance * horizontalDistance +
        verticalDistance * verticalDistance;

      if (
        distanceSquared < nearestDistanceSquared ||
        (distanceSquared === nearestDistanceSquared &&
          priority > nearestPriority)
      ) {
        nearest = {timestamp: timestamps[index], coordinate: [longitude, latitude]};
        nearestDistanceSquared = distanceSquared;
        nearestPriority = priority;
      }
    }
  };

  inspectPoints(
    pointDataset.footprintCoordinates,
    pointDataset.footprintTimestamps,
    0,
  );
  inspectPoints(
    pointDataset.photoCoordinates,
    pointDataset.photoTimestamps,
    1,
  );

  return nearest;
};
