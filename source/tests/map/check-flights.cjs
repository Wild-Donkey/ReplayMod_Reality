const assert = require('node:assert/strict');
require('../load-typescript.cjs');
const geography = require('../../apps/desktop/src/renderer/shared/geography.ts');
const FL = require('../../apps/desktop/src/renderer/features/map/flights.ts');
const ZH = require('../../apps/desktop/src/shared/airportNameZh.ts');
const {buildCore} = require('../../scripts/native/build-core.cjs');
const {detectNativeFlights} = require('../../apps/desktop/src/main/nativeFlightDetection.ts');
const {DEFAULT_FLIGHT_THRESHOLD_METERS, unpackFlightSummary} = require('../../apps/desktop/src/shared/flightDetection.ts');

let executable;
async function detectFlight(coordinates, timestamps, altitudes, ground, threshold = DEFAULT_FLIGHT_THRESHOLD_METERS, bridge) {
  executable ??= buildCore();
  const columns = [coordinates, timestamps, altitudes, ground].map(column => Float64Array.from(column));
  const packed = await detectNativeFlights(executable, ...columns, threshold, bridge);
  return unpackFlightSummary(packed, threshold);
}

async function checkFlightDetection() {
  const timestamps = [0, 1000, 2000, 3000, 4000, 5000];
  const coordinates = timestamps.flatMap((_, i) => [i * 0.001, i * 0.002]);
  const ground = [50, 50, 50, 50, 50, 50];
  // -10 / 99.9 / 恰好100 / 100.1 / 海拔缺失 / 250
  const altitudes = [40, 149.9, 150, 150.1, Number.NaN, 300];
  const result = await detectFlight(coordinates, timestamps, altitudes, ground);
  assert.equal(result.totalCount, 6);
  assert.equal(result.resolvableCount, 5);
  assert.equal(result.flyingCount, 2);
  assert.equal(result.peakHeightAboveGround, 250);
  assert.equal(result.thresholdMeters, 100);
  assert.deepEqual(result.trips.map(trip => [trip.startIndex, trip.endIndex, trip.flyingPointCount]), [[3, 5, 2]]);

  // 地面高程缺失同样不可判定，不能误判为飞行。
  const missingGround = await detectFlight([0, 0, 1, 1], [0, 1000], [300, 400], [Number.NaN, 50]);
  assert.equal(missingGround.resolvableCount, 1);
  assert.equal(missingGround.trips[0].startIndex, 1);
  assert.equal(missingGround.peakHeightAboveGround, 350);

  // 自定义阈值生效。
  const lowThreshold = await detectFlight([0, 0], [0], [25], [0], 20);
  assert.equal(lowThreshold.flyingCount, 1);
  const highThreshold = await detectFlight([0, 0], [0], [25], [0], 30);
  assert.equal(highThreshold.flyingCount, 0);

  // 空输入安全返回空结果。
  const empty = await detectFlight([], [], [], []);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.flyingCount, 0);
  assert.deepEqual(empty.trips, []);
  assert.ok(Number.isNaN(empty.peakHeightAboveGround));

  // 趟次聚类：巡航中的不可判定/低空点与无点间隙在桥接窗口内并入同一趟，
  // 超出窗口（两趟航班之间的长时间接地）才切开。
  // 0-29min 一串飞行点（含中间一个地面点），120min 后另起一趟。
  const tripTimes = [0, 5 * 60, 10 * 60, 15 * 60, 29 * 60, 120 * 60, 150 * 60].map(v => v * 1000);
  const tripCoords = tripTimes.flatMap((_, i) => [i, i]);
  const tripGround = tripTimes.map(() => 0);
  // 第 3 个点掉到 50m（非飞行），把连续段切碎，但时间上仍属同一趟；
  // 高度达到巡航级以模拟真实航班。
  const tripAltitudes = [5000, 9000, 50, 9500, 9000, 8000, 8500];
  const tripsResult = await detectFlight(tripCoords, tripTimes, tripAltitudes, tripGround, 100, 30 * 60 * 1000);
  assert.equal(tripsResult.trips.length, 2, '时间间隙聚类成两趟');
  assert.equal(tripsResult.trips[0].startIndex, 0);
  assert.equal(tripsResult.trips[0].endIndex, 4, '29 分钟无飞行点仍在 30 分钟桥接窗口内');
  assert.equal(tripsResult.trips[0].flyingPointCount, 4, '中间低空点不计入飞行点数');
  assert.equal(tripsResult.trips[0].maxHeightAboveGround, 9500);
  assert.equal(tripsResult.trips[0].cruisePointCount, 4);
  assert.equal(tripsResult.trips[0].p90HeightAboveGround, 9500);
  assert.equal(tripsResult.trips[1].startIndex, 5);
  assert.equal(tripsResult.trips[1].flyingPointCount, 2);

  // 允许桥接 30–90 分钟的合理空中断档；恢复后的首个飞行点只有 167m，
  // 不得再用 2000m 门槛把同一趟航班拆开。
  const cruiseGap = await detectFlight(
    [103, 10, 100, 16, 100.5, 18],
    [0, 30 * 60_000, 50 * 60_000],
    [10_000, 0, 167], [0, 0, 0],
  );
  assert.equal(cruiseGap.trips.length, 1, '低空恢复点也应桥接到同一趟航班');

  // 巡航途中密集但只持续 10 分钟的低海拔异常簇，不足以证明真实落地。
  const noisyGroundCluster = await detectFlight(
    [101.26,12.35, 98.20,16.55, 98.20,16.55, 98.20,16.55, 100.45,18.08],
    [0, 32*60_000, 37*60_000, 42*60_000, 50*60_000],
    [11_000, 100, 100, 100, 11_400], [0,0,0,0,0],
  );
  assert.equal(noisyGroundCluster.trips.length, 1, '10 分钟异常低点簇不应切断巡航');

  // 桥接窗口为 0 时，只有同一时刻的飞行点才会同趟；时间戳各不相同则各自成趟。
  const noBridge = await detectFlight(tripCoords, tripTimes, tripAltitudes, tripGround, 100, 0);
  assert.equal(noBridge.trips.length, 6);
  assert.equal(noBridge.trips[0].endIndex, 0);

  // 非法桥接窗口必须报错。
  await assert.rejects(detectFlight([0, 0], [0], [5000], [0], 100, -1), /Invalid flight detection request/);

  // 数组长度不一致或阈值非法必须立即报错，而不是静默错位筛选。
  await assert.rejects(detectFlight([0, 0, 1, 1], [0], [0], [0]), /Invalid flight detection request/);
  await assert.rejects(detectFlight([0, 0, 1, 1], [0, 1], [0], [0, 1]), /Invalid flight detection request/);
  await assert.rejects(detectFlight([0, 0, 1, 1], [0, 1], [0, 0], [0]), /Invalid flight detection request/);
  await assert.rejects(detectFlight([0, 0], [0], [0], [0], -1), /Invalid flight detection request/);
  await assert.rejects(detectFlight([0, 0], [0], [0], [0], Number.NaN), /Invalid flight detection request/);

  console.log('Flight detection passed: 100m threshold boundary, missing elevations, peak height, bridged trip clustering and input validation.');
}

async function checkScreeningResume() {
  const {screenDatasetFlight} = require('../../apps/desktop/src/renderer/features/map/flightScreening.ts');
  const originalWindow = global.window;
  const first = new Date(2026, 11, 20, 12).getTime();
  const second = new Date(2026, 11, 21, 12).getTime();
  const dataset = {nativeDatasetId: 41, timelineTimestamps: Float64Array.of(first, second, second + 1000)};
  const legacy = {datasetStartTime: first, pointCount: 1, throughTimestamp: first, updatedAt: 'fixture',
    candidates: []};
  const calls = [];
  const progress = [];
  const checkpoints = [];
  const packed = new Uint8Array(Float64Array.of(2, 3, 3, 0, 0, 0, 0).buffer);
  global.window = {replaymod: {
    loadMapResource: async url => {
      assert.match(url, /terrain-rgb-v2\/tiles\.json/);
      return new TextEncoder().encode(JSON.stringify({maxzoom: 12, tiles: ['https://example.com/tiles/{z}/{x}/{y}']}));
    },
    beginFlightGround: async (id, session, resume) => {
      assert.equal(id, dataset.nativeDatasetId);
      assert(session > 0);
      assert.equal(resume.throughTimestamp, first);
      assert.equal(resume.updatedAt, legacy.updatedAt);
      assert(!('groundElevations' in resume), 'The renderer sends a resume reference, not the elevation column');
      return Float64Array.of(first, 0, 1, second, 1, 3);
    },
    sampleFlightGroundDay: async (_request, id, _session, end, zoom) => calls.push(['day', id, end, zoom]),
    checkpointFlightGround: async id => calls.push(['checkpoint', id]),
    classifyFlightGround: async (_request, id, _session, watermark) => {
      calls.push(['classify', id, watermark]);
      return packed;
    },
  }};
  try {
    const run = await screenDatasetFlight(dataset, 'fixture', new AbortController().signal, undefined, {
      cache: legacy,
      onCheckpoint: async cache => checkpoints.push(cache),
      onDayProgress: state => progress.push(state.completed),
    });
    assert.deepEqual(calls, [['day', 41, 3, 12], ['checkpoint', 41], ['classify', 41, first - 8 * 3600_000]]);
    assert.deepEqual(progress, [1, 2]);
    assert.equal(checkpoints[0].nativeGround, true);
    assert.equal(run.cache.throughTimestamp, second + 1000);
    assert.equal(run.detection.totalCount, 3);
    const controller = new AbortController();
    let cancelledRequest;
    global.window.replaymod.cancelFlightDetection = request => { cancelledRequest = request; };
    global.window.replaymod.sampleFlightGroundDay = async request => {
      controller.abort();
      assert.equal(cancelledRequest, request, 'Cancelling a download cancels the active native request');
    };
    calls.length = 0;
    await assert.rejects(screenDatasetFlight(dataset, 'fixture', controller.signal, undefined, {cache: legacy}), {name: 'AbortError'});
    assert.deepEqual(calls, [], 'An aborted day is neither checkpointed nor classified');
  } finally {
    if (originalWindow === undefined) delete global.window;
    else global.window = originalWindow;
  }
}

async function check() {
  await checkScreeningResume();
  await checkFlightDetection();
  // 时间线（秒）：
  // 0,1 地面；2,3 巡航；4 短暂掉破阈值（巡航中断，时间上仍同趟）；5 巡航；
  // 6,7 落地地面；8,9 低空地形噪声簇（离地 250 m，不应成为航班）；
  // 10 单点高空尖峰（点数不足）；11 地面。
  const lonLat = [
    [0.00, 0.00], [0.01, 0.01], [0.02, 0.02], [0.03, 0.03],
    [0.30, 0.30], [0.49, 0.49], [0.50, 0.50], [0.51, 0.51],
    [0.52, 0.52], [0.52, 0.52], [0.90, 0.90], [0.91, 0.91],
  ];
  const timestamps = [0, 60, 120, 180, 600, 900, 960, 1020, 4000, 4060, 8000, 8060].map(v => v * 1000);
  const coordinates = lonLat.flatMap(([lon, lat]) => [lon, lat]);
  const ground = lonLat.map(() => 0);
  const altitudes = [0, 0, 3000, 5000, 50, 6000, 0, 0, 250, 260, 4000, 0];
  const detection = await detectFlight(coordinates, timestamps, altitudes, ground);
  assert.equal(detection.trips.length, 3);    // 时间聚类：巡航趟 / 低空噪声趟 / 单点趟

  const airport = (iata, name, municipality, distanceKm, coord) => ({
    iata, icao: `${iata}C`, name, municipality, country: 'TS',
    latitude: coord[1], longitude: coord[0], distanceKm,
  });
  // 起飞锚点（index 1）附近有高可信机场；落地锚点（index 6）机场距离 80 km，
  // 超出默认 40 km 搜索半径，应判未知。
  const resolver = (coord) => {
    if (coord[0] === 0.01) return airport('DEP', 'Departure Intl', 'Depville', 5, coord);
    if (coord[0] === 0.50) return airport('FAR', 'Far Airfield', 'Farville', 80, coord);
    return null;
  };

  const flights = FL.inferFlights(detection, resolver);
  assert.equal(flights.length, 1, '低空地形簇与单点尖峰都不应进入航行列表');
  const flight = flights[0];
  assert.equal(flight.ordinal, 1);
  assert.equal(flight.departure.coordinate[0], 0.01, '起飞锚点取首飞行点前最后一个地面点');
  assert.equal(flight.arrival.coordinate[0], 0.50, '落地锚点取末飞行点后第一个地面点（跨过巡航中断）');
  assert.equal(flight.departure.confidence, 'high');
  assert.equal(flight.departure.airport.iata, 'DEP');
  assert.equal(flight.arrival.confidence, 'none');
  assert.equal(flight.arrival.airport, null, '超出搜索半径不得臆造机场');
  assert.equal(flight.pointCount, 3, '巡航趟含 3 个飞行点（中断处的低空点不计）');
  const start = flight.departure.coordinate, end = flight.arrival.coordinate;
  const [route] = FL.flightArcPaths([{start, end}]);
  assert.equal(route.length, 49, '航线应由起降端点生成平滑大圆弧线');
  assert.ok(Math.abs(route[0][0] - 0.01) < 1e-10 && Math.abs(route[0][1] - 0.01) < 1e-10);
  assert.ok(Math.abs(route.at(-1)[0] - 0.5) < 1e-10 && Math.abs(route.at(-1)[1] - 0.5) < 1e-10);
  assert.equal(route.some(point => point[0] === 0.02 && point[1] === 0.02), false,
    '航线不应穿过具体的飞行采样点');
  const [bowed] = FL.flightArcPaths([{start:[0, 10], end:[90, 10]}]);
  assert.ok(bowed[Math.floor(bowed.length / 2)][1] > 20, '中程应呈现明显的航线图弧度');
  const pairedRoutes = FL.flightArcPaths([{start, end}, {start:end, end:start}]);
  const chordMidLatitude = (flight.departure.coordinate[1] + flight.arrival.coordinate[1]) / 2;
  assert.ok((pairedRoutes[0][24][1] - chordMidLatitude) * (pairedRoutes[1][24][1] - chordMidLatitude) < 0,
    '往返航班都向自己的左侧弯，应自然落在连线两侧');
  const sameDirectionRoutes = FL.flightArcPaths([{start, end}, {start, end}]);
  assert.notEqual(sameDirectionRoutes[0][24][1], sameDirectionRoutes[1][24][1],
    '同方向重复航线应轻微错开曲率，避免中段箭头重叠');
  assert.equal(flight.maxHeightAboveGround, 6000);
  assert.equal(flight.startTime, 120000);
  assert.equal(flight.endTime, 900000);
  assert.equal(flight.durationMs, 780000, '时长跨越被桥接的巡航中断');
  const expectedDistance = geography.haversineKm([0.01, 0.01], [0.50, 0.50]);
  assert.ok(Math.abs(flight.legDistanceKm - expectedDistance) < 1e-9);

  // 巡航高度阈值可配：放到 0 时低空噪声簇也参与（仅用于验证过滤口径）。
  assert.equal(FL.inferFlights(detection, resolver, {
    minCruiseHeightMeters: 0, minDurationMs: 0, minDisplacementKm: 0,
  }).length, 2, '显式放宽高度、时长和位移后低空簇可参与');

  // 只放宽点数也不能让单点高空尖峰变成航班。
  const all = FL.inferFlights(detection, resolver, { minPoints: 1 });
  assert.equal(all.length, 1);

  // 数据起点即飞行：没有外侧地面点时回退首/末飞行点。
  const startDetection = await detectFlight([1, 1, 2, 2], [0, 1000], [5200, 5260], [0, 0]);
  assert.equal(startDetection.trips.length, 1);
  const anchored = FL.inferFlights(startDetection, () => airport('ORI', 'Origin', 'Ori', 3, [1, 1]), {
    minPoints: 1, minCruisePoints: 1, minDurationMs: 0, minDisplacementKm: 0, minMotionConsistency: 0,
  });
  assert.equal(anchored[0].departure.coordinate[0], 1);
  assert.equal(anchored[0].arrival.coordinate[0], 2);

  // 整段航班无 GPS：相邻地面点分别在两个高可信机场，间隙速度合理时补成缺测航班。
  const gapDetection = await detectFlight(
    [108.762, 34.442, 114.214, 30.775], [0, 76 * 60_000], [470, 45], [470, 45],
  );
  const gapResolver = coord => coord[0] < 110
    ? airport('XIY', "Xi'an", "Xi'an", 1, coord)
    : airport('WUH', 'Wuhan', 'Wuhan', 1, coord);
  const gapFlights = FL.inferFlights(gapDetection, gapResolver);
  assert.equal(gapFlights.length, 1, '机场间合理高速无点间隙应补成航班');
  assert.equal(gapFlights[0].departure.airport.iata, 'XIY');
  assert.equal(gapFlights[0].arrival.airport.iata, 'WUH');
  assert.equal(gapFlights[0].pointCount, 0);

  const gap = (startTime, endTime, departureCode, arrivalCode) => ({startTime, endTime, departureCode, arrivalCode});
  const accepted = geography.selectUntrackedFlights([{startTime: 10, endTime: 20}], [
    gap(0, 10, 'AAA', 'BBB'),  // Touches a tracked trip.
    gap(20, 30, 'BBB', 'AAA'), // Touches the other end.
    gap(21, 30, 'AAA', 'AAA'), // Same airport.
    gap(21, 30, null, 'AAA'),  // No high-confidence departure.
    gap(21, 30, '', 'AAA'),    // The departure requires an airport code.
    gap(21, 30, 'AAA', 'BBB'),
    gap(30, 40, 'BBB', 'AAA'), // Touches the previously accepted gap.
    gap(31, 40, 'BBB', 'AAA'),
  ]);
  assert.deepEqual([...accepted], [0, 0, 0, 0, 0, 1, 0, 1]);

  // 中可信：距离在近距阈值之外、搜索半径之内。
  const medium = FL.inferFlights(detection, (coord) =>
    coord[0] === 0.01 ? airport('MED', 'Medium Field', 'Med', 20, coord) : null);
  assert.equal(medium[0].departure.confidence, 'medium');

  // 格式化。
  assert.equal(FL.formatDuration(0), '0 分钟');
  assert.equal(FL.formatDuration(60000), '1 分钟');
  assert.equal(FL.formatDuration(3 * 3600_000 + 25 * 60000), '3 小时 25 分');
  assert.equal(FL.airportLabel(null), '未知机场');
  assert.ok(FL.airportLabel(flight.departure.airport).includes('DEP'));
  assert.ok(FL.airportLabel(flight.departure.airport).includes('Depville'));
  // 中国机场中文名优先，不再拼英文城市名。
  const zhAirport = { ...flight.departure.airport, iata: 'PEK', name: 'Beijing Capital International Airport', nameZh: '北京首都国际机场', municipality: 'Beijing', country: 'CN' };
  assert.equal(FL.airportLabel(zhAirport), 'PEK 北京首都国际机场');
  // 显式不要中文（en 设置）时即使有中文名也回退英文。
  assert.equal(FL.airportLabel(zhAirport, false), 'PEK Beijing Capital International Airport · Beijing，CN');

  // 语言偏好与底图设置对齐。
  assert.equal(FL.preferAirportChineseName('zh', 'JP', false), true, 'zh：所有机场都要中文');
  assert.equal(FL.preferAirportChineseName('en', 'CN', true), false, 'en：一律英文');
  assert.equal(FL.preferAirportChineseName('local', 'CN', false), true, 'local：中国机场用中文');
  assert.equal(FL.preferAirportChineseName('local', 'JP', true), false, 'local：外国机场回退英文，与系统语言无关');
  assert.equal(FL.preferAirportChineseName('auto', 'JP', true), true, 'auto：系统中文等同 zh');
  assert.equal(FL.preferAirportChineseName('auto', 'JP', false), false, 'auto：系统非中文等同 local');
  assert.equal(FL.preferAirportChineseName('auto', 'CN', false), true, 'auto：当地语言对中国机场始终为中文');

  // 随用随拉：单 ICAO 请求 URL 与 SPARQL text/csv 名称选取（简中 > zh > 繁中）。
  const url = ZH.buildAirportNameZhQueryUrl('RJTT');
  assert.ok(url.startsWith('https://query.wikidata.org/sparql?query='));
  assert.ok(decodeURIComponent(url.slice(url.indexOf('query=') + 6)).includes('wdt:P239 "RJTT"'));
  assert.throws(() => ZH.buildAirportNameZhQueryUrl('bad icao'), /非法 ICAO/);
  assert.equal(ZH.pickChineseNameFromCsv('hans,zh,hant\n北京首都国际机场,北京首都國際機場,北京首都國際機場\n'), '北京首都国际机场');
  assert.equal(ZH.pickChineseNameFromCsv('hans,zh,hant\n,東京國際機場,東京國際機場\n'), '東京國際機場', '无简中时回退繁体');
  assert.equal(ZH.pickChineseNameFromCsv('hans,zh,hant\n'), null, '只有表头视为查无中文名');
  // 已确认匹配：重扫会让锚点漂移、时间边界移动，身份必须按物理航班容错识别。
  const confirmedEndpoint = (iata, coord) => ({
    timestamp: 0, coordinate: coord, iata, icao: null, name: null,
  });
  const confirmedRecord = (id, startTime, endTime, dep, arr) => ({
    id, confirmedAt: '2026-01-01T00:00:00.000Z', startTime, endTime,
    departure: confirmedEndpoint(dep[0], dep[1]), arrival: confirmedEndpoint(arr[0], arr[1]),
    pointCount: 3, maxHeightAboveGround: 6000, distanceKm: 0,
  });
  const exactRecord = confirmedRecord(
    'exact', flight.startTime, flight.endTime,
    ['DEP', flight.departure.coordinate], [null, flight.arrival.coordinate],
  );
  assert.equal(FL.findConfirmedFlight(flight, [exactRecord]), exactRecord,
    '时间与端点一致时精确命中');
  // 到达锚点漂移约 4.4 km、起飞边界晚 10 分钟（重叠仍 > 90%），仍应判为同一趟。
  const driftedRecord = confirmedRecord(
    'drifted', flight.startTime + 10 * 60_000, flight.endTime,
    ['DEP', [flight.departure.coordinate[0] + 0.04, flight.departure.coordinate[1] + 0.01]],
    [null, [flight.arrival.coordinate[0] + 0.04, flight.arrival.coordinate[1]]],
  );
  assert.equal(FL.findConfirmedFlight(flight, [driftedRecord]), driftedRecord,
    '重扫锚点漂移数公里、时间边界移动十几分钟仍应匹配');
  // 记录端 IATA 不同且坐标也远离锚点时，不得仅凭时间重叠匹配。
  const iataRecord = confirmedRecord(
    'iata', flight.startTime, flight.endTime,
    ['DEP', flight.departure.coordinate],
    ['XXX', [flight.arrival.coordinate[0] + 0.3, flight.arrival.coordinate[1]]],
  );
  assert.equal(FL.findConfirmedFlight(flight, [iataRecord]), undefined,
    '到达端 IATA 为 XXX 且坐标漂移超过容限，不得仅凭时间匹配');
  // 给候选到达端补一个机场后，IATA 相同即应命中。
  const flightWithArrivalAirport = {
    ...flight,
    arrival: {
      ...flight.arrival,
      airport: airport('DST', 'Destination', 'Desttown', 2, flight.arrival.coordinate),
      confidence: 'high',
    },
  };
  const iataMatched = confirmedRecord(
    'iata2', flightWithArrivalAirport.startTime, flightWithArrivalAirport.endTime,
    ['DEP', [10, 10]], ['DST', [20, 20]],
  );
  assert.equal(FL.findConfirmedFlight(flightWithArrivalAirport, [iataMatched]), iataMatched,
    '两端 IATA 相同即同一趟，忽略坐标快照差异');
  // 反例：时间不重叠 / 锚点漂移过远 / IATA 不同，都不得误配。
  const noOverlap = confirmedRecord('no-overlap', flight.endTime + 86_400_000,
    flight.endTime + 86_400_000 + 3_600_000, ['DEP', flight.departure.coordinate], [null, flight.arrival.coordinate]);
  assert.equal(FL.findConfirmedFlight(flight, [noOverlap]), undefined, '时间窗不重叠不得匹配');
  const farDrift = confirmedRecord('far', flight.startTime, flight.endTime,
    ['DEP', flight.departure.coordinate], [null, [flight.arrival.coordinate[0] + 0.3, flight.arrival.coordinate[1]]]);
  assert.equal(FL.findConfirmedFlight(flight, [farDrift]), undefined, '锚点漂移超过 10 km 不得匹配');
  const wrongIata = confirmedRecord('wrong-iata', flightWithArrivalAirport.startTime,
    flightWithArrivalAirport.endTime, ['XXX', [10, 10]], ['DST', [20, 20]]);
  assert.equal(FL.findConfirmedFlight(flightWithArrivalAirport, [wrongIata]), undefined,
    '起飞 Iata 不同不得匹配');
  // 多条命中、重叠打平时，取端点漂移最小者。
  const closer = confirmedRecord(
    'closer', flight.startTime + 60_000, flight.endTime,
    ['DEP', flight.departure.coordinate], [null, flight.arrival.coordinate],
  );
  assert.equal(FL.findConfirmedFlight(flight, [driftedRecord, closer]), closer,
    '重叠比例并列时取端点漂移最小的一条');

  console.log('Flight inference passed: ground anchors, radius/confidence, unknown airports, noise filter, start fallback, distances, language preference, on-demand name fetch and formatting.');
}
check().catch(error => {console.error(error); process.exitCode = 1;});
