import workersLint from "@cloudflare/oxlint-config/vite-plus"
import react from "@vitejs/plugin-react"
import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite-plus"
import tailwindcss from "@tailwindcss/vite"

export default defineConfig({
  devtools: true,
  plugins: [
    react({
      compiler: true,
    }),
    tailwindcss(),
    cloudflare(),
  ],
  fmt: {
    ignorePatterns: [".cloudflare/**"],
    semi: false,
    trailingComma: "es5",
  },
  lint: {
    extends: [workersLint],
    env: workersLint.env,
    ignorePatterns: [...workersLint.ignorePatterns, ".cloudflare/"],
    options: { typeAware: true, typeCheck: true },
  },
})
