import js from "@eslint/js"
import tseslint from "typescript-eslint"

export default tseslint.config(
  { ignores: ["node_modules", "reports", ".stryker-tmp*", ".wrangler", "tests/integration/worker-configuration.d.ts"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  // Tests reach into parsed JSON and fakes, where `any` says no less than a cast would.
  { files: ["tests/**"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
)
