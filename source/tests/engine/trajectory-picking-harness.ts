import { checkVisibleReplayLayers, checkElevationVisualHandoff, checkAnnotationVisualHandoff, checkFootprintVisualHandoff } from "./visible-render-harness";
import { Deck, MapView, OrthographicView, WebMercatorViewport } from "@deck.gl/core";
import { ScatterplotLayer } from "@deck.gl/layers";
import { Map as MapLibreMap } from "maplibre-gl";
import { installMapScrollInput } from "../../apps/desktop/src/renderer/features/map/mapScrollInput";
import { ReplayScene } from "../../apps/desktop/src/renderer/render-engine/ReplayScene";
import { TrajectoryBuffer } from "../../apps/desktop/src/renderer/render-engine/buffers/TrajectoryBuffer";
import { DeckRenderBackend } from "../../apps/desktop/src/renderer/render-engine/backends/DeckRenderBackend";
import { createDeckLayerRegistry } from "../../apps/desktop/src/renderer/render-engine/backends/DeckLayerRegistry";
import type { PointDataset } from "../../packages/data/src";

(globalThis as any).runScrollCadenceCheck = async () => {
  const container = document.createElement("div");
  Object.assign(container.style, {width:"320px", height:"240px"});
  document.body.append(container);
  const map = new MapLibreMap({container, center:[0,0], zoom:8, attributionControl:false,
    style:{version:8,sources:{},layers:[]}});
  let moveEnds = 0;
  const countMoveEnd = () => { moveEnds++; };
  let stopInput: (()=>void) | undefined;
  let sendGesture: ((sample:{dx:number;dy:number;zoomDelta:number;x:number;y:number})=>void) | undefined;
  try {
    await new Promise<void>(resolve => map.once("load", () => resolve()));
    const pause = (ms:number) => new Promise(resolve => setTimeout(resolve,ms));
    const center = map.getCenter();
    map.on("moveend",countMoveEnd);
    for (let i=0;i<36;i++) map.panBy([3,2],{duration:0});
    const baseline = moveEnds;
    map.jumpTo({center});
    moveEnds = 0;
    Object.defineProperty(window, "replaymod", {configurable:true,value:{
      onScrollSource: () => () => {},
      onMapScrollGesture: (listener:typeof sendGesture) => { sendGesture=listener; return () => { sendGesture=undefined; }; },
    }});
    stopInput = installMapScrollInput(map);
    for (let i=0;i<12;i++) {
      for (let j=0;j<3;j++) map.getCanvasContainer().dispatchEvent(new WheelEvent("wheel",
        {deltaX:3,deltaY:2,bubbles:true,cancelable:true}));
      await pause(12);
    }
    await pause(180);
    const origin = map.project(center);
    const target = map.project(map.getCenter());
    const pan = {moveEnds, dx:target.x-origin.x, dy:target.y-origin.y};
    moveEnds = 0;
    const zoomBefore = map.getZoom();
    const anchor:[number,number] = [170,100];
    const location = map.unproject(anchor);
    const rect = map.getCanvasContainer().getBoundingClientRect();
    for (let i=0;i<8;i++) {
      sendGesture?.({dx:0,dy:0,zoomDelta:0.03125,x:rect.left+anchor[0],y:rect.top+anchor[1]});
      await pause(12);
    }
    await pause(180);
    const projected = map.project(location);
    return {baseline, pan, pinch:{moveEnds, zoom:map.getZoom()-zoomBefore, anchorError:Math.hypot(projected.x-anchor[0],projected.y-anchor[1])}};
  } finally {
    stopInput?.();
    map.off("moveend",countMoveEnd);
    map.remove();
    container.remove();
    Reflect.deleteProperty(window,"replaymod");
  }
};

(globalThis as any).runVanillaPickingProbe = async (mode = "1") => {
  const host = document.createElement("div");
  document.body.append(host);
  const orthographic = mode === "orthographic";
  const view = orthographic ? new OrthographicView({id:"map"}) : new MapView({id:"map"});
  const initialViewState = orthographic ? {target:[0,0,0],zoom:0} : {longitude:0,latitude:0,zoom:8};
  const deck = new Deck({parent:host,width:320,height:240,views:[view],initialViewState,layers:[
    new ScatterplotLayer({id:"point",data:[{position:[0,0]}],pickable:true,radiusUnits:"pixels",getRadius:8,getFillColor:[255,0,0,255]}),
  ]});
  try {
    const deadline=performance.now()+5000;
    do {
      await new Promise(resolve=>setTimeout(resolve, 16));
      if(deck.isInitialized&&deck.pickObject({x:160,y:120,radius:12})?.picked)return true;
    } while(performance.now()<deadline);
    return false;
  } finally {deck.finalize();host.remove();}
};

(globalThis as any).runTrajectoryPickingCheck = async () => {
  const parent = document.createElement("div");
  Object.assign(parent.style, {position: "absolute", left: "31px", top: "47px", width: "320px", height: "360px"});
  document.body.append(parent);
  const coordinates = new Float64Array(180000 * 2), timestamps = new Float64Array(180000), altitudes = new Float64Array(180000);
  coordinates.set([0, 0, 179.9, 0]);
  timestamps.set([1000, 2000]);
  altitudes.fill(10, 1);
  for (let i = 2; i < timestamps.length; i++) {
    coordinates[i * 2] = 10 + (i % 1000) / 1000;
    coordinates[i * 2 + 1] = 10 + Math.floor(i / 1000) / 1000;
    timestamps[i] = 2000 + i;
  }
  const dataset: PointDataset = {sourceName: "gpu-check", footprintCoordinates: coordinates, footprintTimestamps: timestamps, photoCoordinates: [], photoTimestamps: [], timelineCoordinates: coordinates, timelineTimestamps: timestamps, timelineAltitudes: altitudes, pointCount: timestamps.length, footprintPointCount: timestamps.length, photoPointCount: 0, skippedRowCount: 0, bounds: [0, 0, 180, 11], timeBounds: [1000, timestamps.at(-1)!]};
  const scene = new ReplayScene();
  const trajectory = TrajectoryBuffer.fromPointDataset(dataset);
  if (trajectory.positions.buffer !== coordinates.buffer || trajectory.timestamps.buffer !== timestamps.buffer) {
    throw new Error("The render engine copied the imported coordinate or timestamp columns");
  }
  scene.setTrajectory(trajectory);
  scene.setMapViewState({longitude: 0, latitude: 0, zoom: 8, bearing: 0, pitch: 0});
  const backend = new DeckRenderBackend(parent, scene.current), registry = createDeckLayerRegistry();
  const draw = () => backend.render(scene.current, registry.build(scene.current, scene.clock.current));
  const pause = () => new Promise(resolve => requestAnimationFrame(resolve));
  try {
    backend.setViews([{id: "map", kind: "map", x: 0, y: 0, width: 320, height: 240}, {id: "timeline", kind: "orthographic", x: 0, y: 260, width: 320, height: 80}]);
    draw();
    let center = backend.pick({viewId: "map", x: 160, y: 120, radius: 12});
    const deadline = performance.now() + 15000;
    while (!center && performance.now() < deadline) { await pause(); draw(); center = backend.pick({viewId: "map", x: 160, y: 120, radius: 12}); }
    if (!center) {
      const deck = (backend as unknown as {deck: import("@deck.gl/core").Deck}).deck;
      const pixels: number[][] = [];
      const readbacks: number[][] = [];
      const glErrors: number[] = [];
      const device = (deck as any).device;
      const gl = device?.gl as WebGL2RenderingContext | undefined;
      const draws: unknown[] = [];
      const samples = gl?.createQuery();
      const draw = gl?.drawArraysInstanced;
      if (gl && draw) gl.drawArraysInstanced = function (mode, first, count, instances) {
        draws.push({count, instances, viewport: Array.from(gl.getParameter(gl.VIEWPORT)), scissor: Array.from(gl.getParameter(gl.SCISSOR_BOX)), colorMask: gl.getParameter(gl.COLOR_WRITEMASK), depthTest: gl.isEnabled(gl.DEPTH_TEST), depthFunc: gl.getParameter(gl.DEPTH_FUNC), blendColor: Array.from(gl.getParameter(gl.BLEND_COLOR))});
        const culling = gl.isEnabled(gl.CULL_FACE), discard = gl.isEnabled(gl.RASTERIZER_DISCARD);
        if (samples) gl.beginQuery(gl.ANY_SAMPLES_PASSED, samples);
        try { draw.call(this, mode, first, count, instances); }
        finally { if (samples) gl.endQuery(gl.ANY_SAMPLES_PASSED); }
        const box = gl.getParameter(gl.SCISSOR_BOX) as Int32Array;
        const buffer = new Uint8Array(box[2] * box[3] * 4);
        gl.readPixels(box[0], box[1], box[2], box[3], gl.RGBA, gl.UNSIGNED_BYTE, buffer);
        draws.push({culling,discard,afterDrawNonzeroBytes: buffer.reduce((count, byte) => count + Number(byte !== 0), 0), error: gl.getError()});
      };
      const read = device?.readPixelsToArrayWebGL;
      if (read) device.readPixelsToArrayWebGL = function (...args: any[]) {
        const result = read.apply(this, args);
        glErrors.push(this.gl.getError());
        const {sourceX, sourceY, sourceWidth, sourceHeight, target: values} = args[1];
        readbacks.push([sourceX, sourceY, sourceWidth, sourceHeight]);
        for (let i = 0; values && i < values.length; i += 4) {
          const pixel = Array.from(values.subarray(i, i + 4)) as number[];
          if (pixel.some(Boolean) && pixels.length < 8) pixels.push(pixel);
        }
        return result;
      };
      let hit;
      try { hit = deck.isInitialized ? deck.pickObject({x: 160, y: 120, radius: 12, layerIds: ["map/trajectory-picking"]}) : null; }
      finally { if (read) device.readPixelsToArrayWebGL = read; if (gl && draw) gl.drawArraysInstanced = draw; }
      const canvas = deck.getCanvas();
      const viewports = deck.getViewports().map(view => ({id: view.id, x: view.x, y: view.y, width: view.width, height: view.height}));
      const layers = deck.props.layers.map(layer => layer && typeof layer === "object" && "id" in layer ? layer.id : null);
      const projection = backend.getProjection("map")?.([0, 0]);
      let rasterized;
      if (gl && samples) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (gl.getQueryParameter(samples, gl.QUERY_RESULT_AVAILABLE)) rasterized = gl.getQueryParameter(samples, gl.QUERY_RESULT);
        gl.deleteQuery(samples);
      }
      throw new Error(`GPU trajectory center miss: ${JSON.stringify({initialized: deck.isInitialized, viewport: hit?.viewport?.id, layer: hit?.layer?.id, index: hit?.index, viewports, layers, projection, draws, rasterized, readbacks, pixels, glErrors, canvas: canvas && [canvas.width, canvas.height, canvas.clientWidth, canvas.clientHeight], dpr: devicePixelRatio})}`);
    }
    const nearby = backend.pick({viewId: "map", x: 168, y: 120, radius: 12});
    const empty = backend.pick({viewId: "map", x: 200, y: 160, radius: 12});
    const wrongView = backend.pick({viewId: "timeline", x: 160, y: 120});
    const canvas = parent.querySelector("canvas")!;
    const capture = document.createElement("canvas"); capture.width = canvas.width; capture.height = canvas.height;
    const context = capture.getContext("2d")!; context.drawImage(canvas, 0, 0);
    const visualAlpha = context.getImageData(0, 0, capture.width, capture.height).data.filter((_, index) => index % 4 === 3).reduce((sum, alpha) => sum + alpha, 0);
    scene.setVisibility({...scene.current.visibility, trajectory: false}); draw();
    const hidden = backend.pick({viewId: "map", x: 160, y: 120});
    scene.setVisibility({...scene.current.visibility, trajectory: true}); draw();
    const restored = backend.pick({viewId: "map", x: 160, y: 120});
    scene.setMapViewState({...scene.current.mapViewState, longitude: -179.9}); draw();
    const viewport = new WebMercatorViewport({width: 320, height: 240, ...scene.current.mapViewState});
    const [x, y] = viewport.project([-180.1, 0]);
    const wrapped = backend.pick({viewId: "map", x, y, radius: 12});
    scene.setMapViewState({...scene.current.mapViewState, longitude: 0});
    scene.setAnnotationGeometry({type: "FeatureCollection", features: [{type: "Feature", id: "route", properties: {id: "route"}, geometry: {type: "LineString", coordinates: [[-0.1, 0, 900], [0.1, 0, 900]]}}, {type: "Feature", id: "draft", properties: {id: "draft"}, geometry: {type: "Point", coordinates: [0, 0]}}]});
    draw(); await pause(); draw(); await pause();
    const annotation = backend.pick({viewId: "map", target: "annotation", x: 160, y: 120, radius: 5});
    const trajectoryOnly = backend.pick({viewId: "map", target: "trajectory", x: 160, y: 120, radius: 12});
    scene.setVisibility({...scene.current.visibility, annotations: false}); draw();
    const hiddenAnnotation = backend.pick({viewId: "map", target: "annotation", x: 160, y: 120, radius: 5});
    scene.setVisibility({...scene.current.visibility, annotations: true});
    const releaseMetric = scene.registerMetricSeries("timeline", {id: "test-speed", space: "timeline", x: new Float64Array([1000, 2000]), values: new Float64Array([0, 10]), xDomain: [1000, 2000], yDomain: [0, 10]});
    draw(); await pause(); draw(); await pause();
    const metric = backend.pick({viewId: "timeline", target: "metric", x: 160, y: 300, radius: 5});
    releaseMetric(); draw();
    const clearedMetric = backend.pick({viewId: "timeline", target: "metric", x: 160, y: 300});
    context.clearRect(0, 0, capture.width, capture.height); context.drawImage(canvas, 0, 0);
    const visualAlphaAfter = context.getImageData(0, 0, capture.width, capture.height).data.filter((_, index) => index % 4 === 3).reduce((sum, alpha) => sum + alpha, 0);
    scene.setTrajectory(null); draw();
    const cleared = backend.pick({viewId: "map", x, y});
    return {center, nearby, empty, wrongView, hidden, restored, wrapped, cleared, visualAlpha, annotation, trajectoryOnly, hiddenAnnotation, metric, clearedMetric, visualAlphaAfter, count: dataset.pointCount, dpr: devicePixelRatio};
  } finally { backend.destroy(); parent.remove(); }
};

(globalThis as any).runVisibleReplayCheck = checkVisibleReplayLayers;

(globalThis as any).runElevationHandoffCheck = checkElevationVisualHandoff;
(globalThis as any).runAnnotationHandoffCheck = checkAnnotationVisualHandoff;

(globalThis as any).runFootprintHandoffCheck = checkFootprintVisualHandoff;
