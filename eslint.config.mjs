// Flat ESLint config for the whole monorepo. Recommended (non-type-checked)
// rules — fast enough to run on every commit; typechecking is tsc's job.
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dist-ios/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "apps/mobile/android/**",
      "apps/mobile/ios/**",
      "**/node_modules/**",
      "**/.expo/**",
      "**/.turbo/**",
      "**/coverage/**",
      "apps/server/prisma/migrations/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // tsc already errors on real unused locals; keep lint focused on signal
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // the codebase uses `any` deliberately at a few JSON/payload boundaries
      "@typescript-eslint/no-explicit-any": "off",
      // empty catch = intentional best-effort pattern here (documented inline)
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    // mobile: browser-ish runtime (fetch, timers) + JSX
    files: ["apps/mobile/**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    // CommonJS config files (metro, babel) legitimately use require()
    files: ["**/*.{js,cjs}"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);
