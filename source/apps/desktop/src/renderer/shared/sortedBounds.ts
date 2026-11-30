/** Insertion index before equal values, or after them when inclusive is true. */
export function sortedBound(values: ArrayLike<number>, target: number, inclusive = false) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const value = values[middle];
    if (value < target || (inclusive && value === target)) low = middle + 1;
    else high = middle;
  }
  return low;
}
