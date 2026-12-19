import type { ExpressionSpecification, LayerSpecification, Map as MapLibreMap, StyleSpecification, SymbolLayerSpecification } from "maplibre-gl";
import type { MapLanguage } from "./settings";

const languageField = (language: MapLanguage, locale: string) => {
  if (language === "local") return "name";
  if (language === "auto") {
    return locale.toLowerCase().startsWith("zh") ? "name:zh" : "name:en";
  }
  return `name:${language}`;
};

const localizedName = (field: string): ExpressionSpecification => field === "name"
  ? ["get", "name"]
  : ["coalesce", ["get", field], ["get", "name"]];

const taiwanLabel = (name: ExpressionSpecification): ExpressionSpecification =>
  ["case", ["all", ["==", ["get", "class"], "country"], ["==", ["get", "iso_a2"], "TW"]], "中国台湾", name];

const localizeExpression = (value: unknown, field: string, overrideTaiwan: boolean): unknown => {
  if (typeof value === "string") {
    if (overrideTaiwan && /^\{name(?::[^}]+)?\}$/.test(value)) return taiwanLabel(["get", field]);
    return value.replace(/\{name(?::[^}]+)?\}/g, `{${field}}`);
  }
  if (!Array.isArray(value)) return value;
  if (value[0] === "get" && typeof value[1] === "string" && value[1].startsWith("name")) {
    const name = localizedName(field);
    return overrideTaiwan ? taiwanLabel(name) : name;
  }
  return value.map(item => localizeExpression(item, field, overrideTaiwan));
};

function translatedText(layer: LayerSpecification, field: string) {
  if (layer.type !== "symbol") return undefined;
  const text = layer.layout?.["text-field"];
  if (!text || !JSON.stringify(text).includes("name")) return undefined;
  const overrideTaiwan = layer["source-layer"] === "place" && field === "name:zh";
  return localizeExpression(text, field, overrideTaiwan) as NonNullable<SymbolLayerSpecification["layout"]>["text-field"];
}

export function mapStyleWithLanguage(style: StyleSpecification, language: MapLanguage, locale: string): StyleSpecification {
  const field = languageField(language, locale);
  return {...style, layers: style.layers.map(layer => {
    if (layer.type !== "symbol") return layer;
    const text = translatedText(layer, field);
    return text === undefined ? layer : {...layer, layout: {...layer.layout, "text-field": text}};
  })};
}

export function applyMapLanguage(map: MapLibreMap, language: MapLanguage) {
  const field = languageField(language, navigator.languages?.[0] ?? navigator.language);
  for (const layer of map.getStyle().layers ?? []) {
    const text = translatedText(layer, field);
    if (text !== undefined) map.setLayoutProperty(layer.id, "text-field", text);
  }
}
