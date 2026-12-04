import { defineConfig } from "tsup";

export default defineConfig([
  {
    clean: true,
    dts: true,
    entry: {
      index: "src/index.ts",
      "core/index": "src/core/index.ts",
    },
    format: ["esm"],
    sourcemap: true,
    splitting: false,
    target: "es2023",
  },
  {
    banner: {
      js: '"use client";',
    },
    clean: false,
    dts: true,
    entry: {
      "react/index": "src/react/index.ts",
    },
    external: ["react", "react-dom"],
    format: ["esm"],
    sourcemap: true,
    splitting: false,
    target: "es2023",
  },
]);
