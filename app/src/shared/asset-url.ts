function baseHref(): string {
  return typeof location === "undefined" ? "http://localhost/" : location.href
}

export function normalizeBaseUrl(raw: string): string {
  return new URL(raw.endsWith("/") ? raw : `${raw}/`, baseHref()).toString()
}

export function assetUrl(baseUrl: string, key: string): string {
  const encoded = key
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/")
  return new URL(encoded, normalizeBaseUrl(baseUrl)).toString()
}

export function manifestUrl(baseUrl: string): string {
  return assetUrl(baseUrl, "manifest.json")
}
