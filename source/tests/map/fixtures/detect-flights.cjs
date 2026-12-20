require('../../load-typescript.cjs');
const {buildCore} = require('../../../scripts/native/build-core.cjs');
const {detectNativeFlights} = require('../../../apps/desktop/src/main/nativeFlightDetection.ts');
const {DEFAULT_FLIGHT_THRESHOLD_METERS, unpackFlightDetection, unpackFlightSummary} = require('../../../apps/desktop/src/shared/flightDetection.ts');

let executable;
async function detectFlight(coordinates, timestamps, altitudes, ground, threshold = DEFAULT_FLIGHT_THRESHOLD_METERS, bridge, compact = false) {
  executable ??= buildCore();
  const columns = [coordinates, timestamps, altitudes, ground].map(column => Float64Array.from(column));
  const packed = await detectNativeFlights(executable, ...columns, threshold, bridge, undefined, compact);
  return compact ? unpackFlightSummary(packed, threshold) : unpackFlightDetection(packed, ...columns, threshold);
}

const detectFlightSummary = (coordinates, timestamps, altitudes, ground) =>
  detectFlight(coordinates, timestamps, altitudes, ground, undefined, undefined, true);

module.exports = {detectFlight, detectFlightSummary, DEFAULT_FLIGHT_THRESHOLD_METERS};
