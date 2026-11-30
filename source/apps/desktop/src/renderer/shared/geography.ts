const radians = (degrees: number) => degrees * Math.PI / 180;

export function haversineMetres(a: readonly number[], b: readonly number[]) {
  const dLat = radians(b[1] - a[1]);
  const dLon = radians(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(a[1])) * Math.cos(radians(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function haversineKm(a: readonly number[], b: readonly number[]) {
  return haversineMetres(a, b) / 1000;
}

export function normalizeLongitudeDelta(longitude: number, reference: number) {
  const delta = longitude - reference;
  return delta - 360 * Math.floor((delta + 180) / 360);
}
