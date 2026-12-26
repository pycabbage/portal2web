export function normalizeBaseUrl(raw: string): string {
  const base = new URL(
    raw.endsWith("/") ? raw : `${raw}/`,
    globalThis.location?.href ?? "http://localhost/"
  )
  return base.toString()
}

export function assetUrl(baseUrl: string, key: string): string {
  const base = new URL(
    baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
    globalThis.location?.href ?? "http://localhost/"
  )
  const encodedKey = key
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => encodeURIComponent(part))
    .join("/")
  return new URL(encodedKey, base).toString()
}

export function manifestUrl(baseUrl: string): string {
  return assetUrl(baseUrl, "manifest.json")
}
