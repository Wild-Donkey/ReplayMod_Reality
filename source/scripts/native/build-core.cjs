const { buildNativeTarget } = require('./build-cmake.cjs');
const path = require('node:path');

const windows = process.platform === 'win32';
const resource = `native/build/replaymod-core${windows ? '.exe' : ''}`;

function buildCore(force = false, outputOverride) {
  const root = path.resolve(__dirname, '../..');
  const output = outputOverride ? path.resolve(outputOverride) : path.join(root, resource);
  return buildNativeTarget('replaymod-core', output, {force, isolated: Boolean(outputOverride)});
}

module.exports = { buildCore, resource };
if (require.main === module) buildCore();
