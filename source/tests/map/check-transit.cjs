const assert = require('node:assert/strict');
require('../load-typescript.cjs');
const {transitStationPoints} = require('../../apps/desktop/src/renderer/features/map/transitStations.ts');
const {featureFilter} = require('@maplibre/maplibre-gl-style-spec');
const {currentTransitOperational, currentTransitStationFilter} = require('../../apps/desktop/src/shared/currentTransitStyle.ts');

const loomPoints = (stations, lines) => transitStationPoints({stations, lines});
const lineFilter = featureFilter(currentTransitOperational);
const stationFilter = featureFilter(currentTransitStationFilter);
const currentInput = (stations, lines) => ({
  stations: stations.filter(station => stationFilter.filter({zoom: 11}, {type: 1, properties: station.properties})),
  lines: lines.filter(line => lineFilter.filter({zoom: 11}, {type: 2, properties: line.properties})),
});
const currentTransitStationPoints = (stations, lines) => transitStationPoints({stations: [], lines: []}, currentInput(stations, lines));

{
  const station = {
    source: 'metro', properties: {stationLabel: 'Station'},
    geometry: {type: 'Polygon', coordinates: [[[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]]},
  };
  const route = (name, color, coordinates, sourceLayer = 'inner-connections') => ({
    source: 'metro', sourceLayer, properties: {line: name, color, 'line-color': color},
    geometry: {type: 'LineString', coordinates},
  });
  const red = route('1', 'ff0000', [[0, 0.0005], [0.001, 0.0005]]);
  const crossing = route('2', '0000ff', [[0.0005, -1], [0.0005, 1]], 'lines');
  const blue = route('2', '0000ff', [[0.0005, 0], [0.0005, 0.001]]);
  const outline = {...blue, properties: {...blue.properties, color: '000000'}};
  const single = loomPoints([station, station], [red, red, crossing, outline]);
  assert.equal(single.features.length, 1, 'Duplicate tiles create one station dot');
  assert.equal(single.features[0].geometry.type, 'Point', 'Station polygons become fixed-size point symbols');
  assert.equal(single.features[0].properties.color, '#ff0000');
  assert.equal(single.features[0].properties.interchange, false, 'An unrelated crossing and casing do not create a transfer');
  const transfer = loomPoints([station], [red, blue]);
  assert.equal(transfer.features[0].properties.interchange, true);
  assert.equal(loomPoints([station], [red, {...blue, properties: {...red.properties, line: '2'}}]).features[0].properties.interchange, true,
    'Two routes with the same color still make a transfer');
  assert.equal(loomPoints([station], [route('1', 'ff0000', [[-1, 0.0005], [0, 0.0005]], 'lines')]).features.length, 1,
    'Terminus endpoints supply their route color');
  const otherNetwork = {...station, source: 'commuter'};
  assert.equal(loomPoints([station, otherNetwork], [red, {...blue, source: 'commuter'}]).features.length, 1);
  assert.equal(loomPoints([station, otherNetwork], [red, {...blue, source: 'commuter'}]).features[0].properties.interchange, true);
  assert.equal(loomPoints([station], [route('empty', 'ff0000', [])]).features.length, 0);
  console.log('Transit stations passed: compact point anchors, route colors, real interchanges, termini, same-color routes, crossings and duplicate/cross-network sites.');
}

{
  const {styleWithNativeTransit} = require('../../apps/desktop/src/shared/nativeMapStyle.ts');
  const station = {source: 'v4', properties: {name: 'New station', subclass: 'subway'}, geometry: {type: 'Point', coordinates: [117, 36.65]}};
  const line = (ref, colour, extra = {}) => ({source: 'v4', properties: {ref, colour, main: true, network: 'Jinan', ...extra},
    geometry: {type: 'LineString', coordinates: [[116.99, 36.65], [117.01, 36.65]]}});
  const red = line('4', '#ff0000');
  assert.equal(currentTransitStationPoints([station, station], [red]).features.length, 1);
  assert.equal(currentTransitStationPoints([station], [red]).features[0].properties.color, '#ff0000');
  assert(!currentTransitStationPoints([station], [red, line('9', '#0000ff', {construction: true})]).features[0].properties.interchange);
  assert(!currentTransitStationPoints([station], [red, line('6', '#0000ff', {service: 'yard'})]).features[0].properties.interchange);
  assert(!currentTransitStationPoints([station], [red, line('4', '#ff0000')]).features[0].properties.interchange, 'Duplicate route directions are one line');
  assert(currentTransitStationPoints([station], [red, line('6', '#ff0000')]).features[0].properties.interchange, 'Same-colour routes remain distinct');
  assert.equal(currentTransitStationPoints([{...station, properties: {...station.properties, construction: true}}], [red]).features.length, 0);
  assert.equal(currentTransitStationPoints([{...station, geometry: {type: 'Point', coordinates: [117, 36.7]}}], [red]).features.length, 0, 'A distant route does not colour a station');
  const nativeStyle = styleWithNativeTransit({version: 8, sources: {}, layers: []}, 'fixture', true);
  assert.deepEqual(nativeStyle.metadata['replaymod:transit-filters'].currentLines, currentTransitOperational);
  const {filter} = featureFilter(nativeStyle.metadata['replaymod:transit-filters'].currentLines);
  const drawsLine = properties => filter({zoom: 11}, {type: 2, properties: {main: true, ...properties}});
  assert(drawsLine({}));
  assert(!drawsLine({construction: 'true'}));
  assert(!drawsLine({construction: 1}), 'Rendered lines and station matching both exclude numeric construction flags');
  assert(!drawsLine({service: ''}), 'Rendered lines and station matching both exclude service layers');
  const name = '换乘 "东站"';
  const first = {...station, properties: {...station.properties, name}, geometry: {type: 'Point', coordinates: [0, 0]}};
  const second = {...first, geometry: {type: 'Point', coordinates: [.001, 0]}};
  const localLine = (id, x) => ({...line(id, '#ff0000'), geometry: {type: 'LineString', coordinates: [[x, -.001], [x, .001]]}});
  const fresh = currentInput([first, second], [localLine('4', -.0006), localLine('6', .0016)]);
  const legacy = {source: 'metro', properties: {stationLabel: name},
    geometry: {type: 'Polygon', coordinates: [[[-.001, -.001], [.001, -.001], [.001, .001], [-.001, .001], [-.001, -.001]]]}};
  const legacyLine = {source: 'metro', properties: {line: 'old', color: '00f', 'line-color': '00f'},
    geometry: {type: 'LineString', coordinates: [[0, 0], [.002, .002]]}};
  const loom = {stations: [legacy], lines: [legacyLine]};
  assert.equal(transitStationPoints(loom).features.length, 1);
  const preferred = transitStationPoints(loom, fresh).features;
  assert.equal(preferred.length, 1, 'An associated current station replaces the nearby legacy station');
  assert.deepEqual(preferred[0].properties, {name, color: '#ff0000', interchange: true},
    'Nearby current POIs combine serving routes, preserving escaped and non-ASCII names');
  assert.equal(transitStationPoints(loom, {stations: [first], lines: []}).features[0].properties.color, '#00f',
    'A current station without a serving route leaves the legacy station visible');
  console.log('Current transit passed: new station colours, duplicate routes, interchange detection and construction/service filtering.');
}

{
  const {mergeTransitEntrances} = require('../../apps/desktop/src/renderer/features/map/transitEntrances.ts');
  const entrance = (longitude, ref) => ({
    type: 'Feature', geometry: {type: 'Point', coordinates: [longitude, 40]},
    properties: {subclass: 'subway_entrance', ...(ref === undefined ? {} : {ref})},
  });
  const base = entrance(116);
  const numbered = entrance(116.000001, ' A1 ');
  const unnamed = entrance(116.00002);
  const remote = entrance(116.001);
  const merged = mergeTransitEntrances([base, base, remote], [numbered, numbered, unnamed]);
  assert.equal(merged.features.length, 3, 'Newer points replace old anonymous copies and tile duplicates');
  assert.deepEqual(Array.from(merged.features, feature => feature.properties.ref).sort(), ['', '', 'A1']);
  assert(merged.features.some(feature => feature.geometry.coordinates[0] === 116.00002),
    'A genuine nearby unnumbered entrance remains its own icon');
  assert.equal(mergeTransitEntrances([base], []).features[0].properties.ref, '', 'Old tiles provide icon-only fallback');
  assert.equal(mergeTransitEntrances([], [unnamed, entrance(116.00002, 'B')]).features[0].properties.ref, 'B',
    'A numbered copy replaces an anonymous tile duplicate at the same coordinate');
  const explicitText = '出口"东"😀';
  assert.equal(mergeTransitEntrances([], [entrance(116, explicitText.repeat(10))]).features[0].properties.ref,
    Array.from(explicitText.repeat(10)).slice(0, 32).join(''), 'Entrance reference truncation preserves escaped text and UTF-8');

  assert.equal(mergeTransitEntrances([], [entrance(116, 'A'), entrance(116.00002, 'B')]).features.length, 2,
    'Neighboring numbered exits are distinct');
  assert.equal(mergeTransitEntrances([{...base, properties: {subclass: 'parking_entrance'}}], []).features.length, 0);
  assert.equal(mergeTransitEntrances([{...base, properties: {...base.properties, name: 'Station'}}], []).features[0].properties.ref, '',
    'An entrance name is never guessed to be its exit number');
  console.log('Transit entrances passed: explicit numbering, unnumbered fallback, duplicate tiles, nearby distinct exits and non-subway filtering.');
}

{
  const {networkHull, networkFillsViewport} = require('../../apps/desktop/src/renderer/shared/geography.ts');
  // A 600x800 viewport has a 1000px diagonal. Check both sides of 1/2.
  assert(!networkFillsViewport([[0, 0], [499, 0]], 600, 800));
  assert(networkFillsViewport([[0, 0], [500, 0]], 600, 800));
  assert(networkFillsViewport([[0, 0], [300, 400]], 600, 800), 'Longest direction includes diagonal networks');
  assert(!networkFillsViewport([[0, 0], [500, 0]], 1200, 1600), 'Resizing changes the screen occupancy threshold');
  assert(networkFillsViewport([[0, 0], [0, 500]], 800, 600), 'Rotation preserves longest extent');
  const hull = networkHull([[0, 0], [500, 0], [300, 0], [0, 0]]);
  assert.equal(hull.length, 2, 'Duplicate tiles and interior points do not inflate extent');
  assert(networkFillsViewport(hull, 600, 800));
  assert(!networkFillsViewport([], 600, 800));
  assert(!networkFillsViewport([[0, 0]], 600, 800));
  assert(!networkFillsViewport([[0, 0], [100, 0]], 0, 0));
  console.log('Transit network scale passed: diagonal threshold, rotation, resize and duplicate/interior geometry.');
}
