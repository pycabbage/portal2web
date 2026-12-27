import workersLint from "@cloudflare/oxlint-config/vite-plus"
import react from "@vitejs/plugin-react"
import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite-plus"
import tailwindcss from "@tailwindcss/vite"

export default defineConfig({
  devtools: true,
  envPrefix: ["VITE_", "ASSET_BASE_URL"],
  worker: {
    format: "es",
  },
  plugins: [
    react({
      compiler: true,
    }),
    tailwindcss(),
    cloudflare(),
  ],
  fmt: {
    ignorePatterns: [".cloudflare/**"],
    printWidth: 80,
    semi: false,
    trailingComma: "es5",
  },
  lint: {
    extends: [workersLint],
    env: workersLint.env,
    ignorePatterns: [...workersLint.ignorePatterns, ".cloudflare/"],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "typescript/consistent-type-assertions": [
        "error",
        {
          assertionStyle: "never",
        },
      ],
      "typescript/no-unsafe-function-type": "error",
      "typescript/ban-ts-comment": "error",
      "no-var": "error",
      "func-style": ["error", "declaration"],
      "typescript/consistent-type-definitions": "error",
      "typescript/no-deprecated": "error",
      "no-restricted-globals": ["error", "globalThis", "window"],
      "unicorn/prefer-global-this": "error",
    },
  },
})
