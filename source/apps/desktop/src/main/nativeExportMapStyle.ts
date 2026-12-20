import { annotationVisualGeometry } from "../renderer/render-engine/AnnotationGeometry";
import { mapStyleWithLanguage } from "../shared/mapLanguage";
import { nativeBasemapStyle, styleWithAnnotations } from "../shared/nativeMapStyle";
import type { MapResources } from "./mapResources";
import type { StyleSpecification } from "maplibre-gl";

export async function loadNativeExportMapStyle(
  resources: MapResources,
  key: string,
  language: Parameters<typeof mapStyleWithLanguage>[1],
  locale: string,
  visibility: Parameters<typeof nativeBasemapStyle>[1],
  annotations: Parameters<typeof annotationVisualGeometry>[0] | null,
  signal: AbortSignal,
) {
  let base: StyleSpecification = {version: 8, sources: {}, layers: []};
  if (key) {
    const url = `https://api.maptiler.com/maps/dataviz-dark/style.json?key=${encodeURIComponent(key)}`;
    const provider = JSON.parse(new TextDecoder().decode(await resources.load(url, false, signal)));
    base = nativeBasemapStyle(mapStyleWithLanguage(provider, language, locale), visibility, key, true);
  }
  return JSON.stringify(annotations ? styleWithAnnotations(base, annotationVisualGeometry(annotations)) : base);
}
