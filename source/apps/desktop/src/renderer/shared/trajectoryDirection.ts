import { normalizeLongitudeDelta } from "./geography";

export const directionBearing = (
  previous: readonly number[],
  next: readonly number[],
) => {
  const radians = (value: number) => value * Math.PI / 180;
  const longitudeDelta = radians(normalizeLongitudeDelta(next[0], previous[0]));
  const previousLatitude = radians(previous[1]);
  const nextLatitude = radians(next[1]);
  const y = Math.sin(longitudeDelta) * Math.cos(nextLatitude);
  const x = Math.cos(previousLatitude) * Math.sin(nextLatitude)
    - Math.sin(previousLatitude) * Math.cos(nextLatitude) * Math.cos(longitudeDelta);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
};
