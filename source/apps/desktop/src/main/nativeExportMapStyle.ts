import { annotationVisualGeometry } from "../renderer/render-engine/AnnotationGeometry";
import { mapStyleWithLanguage } from "../shared/mapLanguage";
import { nativeBasemapStyle, styleWithAnnotations } from "../shared/nativeMapStyle";
import { pointOfInterestLabels, publicBasemapStyle } from "../shared/basemapStyle";
import type { NativeMapResources } from "./nativeMapResources";
import type { StyleSpecification } from "maplibre-gl";

export async function loadProviderMapStyle(
  resources: Pick<NativeMapResources, "load">,
  key: string,
  language: Parameters<typeof mapStyleWithLanguage>[1],
  locale: string,
  signal: AbortSignal,
  poiLabels = false,
): Promise<StyleSpecification> {
  const payload = await resources.load(publicBasemapStyle(key), signal);
  const style: StyleSpecification = JSON.parse(new TextDecoder().decode(payload));
  const poi = poiLabels ? pointOfInterestLabels(style) : undefined;
  if (poi) {
    const firstLabel = style.layers.findIndex(layer => layer.type === "symbol");
    style.layers.splice(firstLabel < 0 ? style.layers.length : firstLabel, 0, poi);
  }
  return mapStyleWithLanguage(style, language, locale);
}

export async function loadNativeExportMapStyle(
  resources: Pick<NativeMapResources, "load">,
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
