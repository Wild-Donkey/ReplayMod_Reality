import { annotationVisualGeometry } from "../renderer/render-engine/AnnotationGeometry";
import { mapStyleWithLanguage } from "../shared/mapLanguage";
import { nativeBasemapStyle, styleWithAnnotations } from "../shared/nativeMapStyle";
import { publicBasemapStyle } from "../shared/basemapStyle";
import type { MapResources } from "./mapResources";
import type { StyleSpecification } from "maplibre-gl";

export async function loadProviderMapStyle(
  resources: MapResources,
  key: string,
  language: Parameters<typeof mapStyleWithLanguage>[1],
  locale: string,
  signal: AbortSignal,
): Promise<StyleSpecification> {
  const payload = await resources.load(publicBasemapStyle(key), false, signal);
  return mapStyleWithLanguage(JSON.parse(new TextDecoder().decode(payload)), language, locale);
}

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
    const provider = await loadProviderMapStyle(resources, key, language, locale, signal);
    base = nativeBasemapStyle(provider, visibility, key, true);
  }
  return JSON.stringify(annotations ? styleWithAnnotations(base, annotationVisualGeometry(annotations)) : base);
}
