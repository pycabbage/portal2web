/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly ASSET_BASE_URL?: string
  readonly VITE_ASSET_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
