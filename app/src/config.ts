import { normalizeBaseUrl } from "./shared/asset-url"

declare global {
  interface Window {
    __PORTAL2WEB_ASSET_BASE_URL__?: string
  }
}

export function resolveAssetBaseUrl(): string {
  const queryValue = new URLSearchParams(window.location.search).get("assetBaseUrl")
  const env = import.meta.env
  const raw =
    queryValue ??
    window.__PORTAL2WEB_ASSET_BASE_URL__ ??
    env.ASSET_BASE_URL ??
    env.VITE_ASSET_BASE_URL ??
    "/"
  return normalizeBaseUrl(raw)
}
