require('../../load-typescript.cjs');
const {buildCore} = require('../../../scripts/native/build-core.cjs');
const {detectNativeFlights} = require('../../../apps/desktop/src/main/nativeFlightDetection.ts');
const {DEFAULT_FLIGHT_THRESHOLD_METERS, unpackFlightDetection} = require('../../../apps/desktop/src/shared/flightDetection.ts');

let executable;
async function detectFlight(coordinates, timestamps, altitudes, ground, threshold = DEFAULT_FLIGHT_THRESHOLD_METERS, bridge) {
  executable ??= buildCore();
  const columns = [coordinates, timestamps, altitudes, ground].map(column => Float64Array.from(column));
  const packed = await detectNativeFlights(executable, ...columns, threshold, bridge);
  return unpackFlightDetection(packed, ...columns, threshold);
}

module.exports = {detectFlight, DEFAULT_FLIGHT_THRESHOLD_METERS};
