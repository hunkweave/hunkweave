import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const MERMAID_DIAGRAM_STUB_ID = "\0hunkweave:mermaid-diagram-stub";
const MERMAID_KATEX_STUB_ID = "\0hunkweave:mermaid-katex-stub";
const MERMAID_LAYOUT_STUB_ID = "\0hunkweave:mermaid-layout-stub";

const KEPT_MERMAID_DIAGRAM_PREFIXES = [
  "flowDiagram-",
  "sequenceDiagram-",
  "stateDiagram-",
  "stateDiagram-v2-",
  "classDiagram-",
  "classDiagram-v2-",
  "erDiagram-",
];

function trimMermaidPlugin() {
  return {
    name: "hunkweave-trim-mermaid",
    enforce: "pre" as const,
    apply: "build" as const,
    resolveId(source: string, importer?: string) {
      if (source === "katex") {
        return MERMAID_KATEX_STUB_ID;
      }
      if (source === "cytoscape" || source === "cytoscape-cose-bilkent") {
        return MERMAID_LAYOUT_STUB_ID;
      }
      const normImporter = importer?.replace(/\\/g, "/") ?? "";
      if (normImporter.includes("/mermaid/dist/")) {
        const base = path.posix.basename(source);
        if (base.startsWith("cose-bilkent-")) {
          return MERMAID_LAYOUT_STUB_ID;
        }
        if (
          normImporter.endsWith("/mermaid.core.mjs") &&
          source.startsWith("./chunks/mermaid.core/")
        ) {
          if (
            base.startsWith("chunk-") ||
            KEPT_MERMAID_DIAGRAM_PREFIXES.some((prefix) => base.startsWith(prefix))
          ) {
            return null;
          }
          return MERMAID_DIAGRAM_STUB_ID;
        }
      }
      return null;
    },
    load(id: string) {
      if (id === MERMAID_DIAGRAM_STUB_ID) {
        return [
          "export const diagram = {",
          '  parser: { parse() { throw new Error("This Mermaid diagram type is not bundled in hunkweave"); } },',
          "  db: {},",
          '  renderer: { draw() { throw new Error("This Mermaid diagram type is not bundled in hunkweave"); } },',
          '  styles: () => "",',
          "};",
        ].join("\n");
      }
      if (id === MERMAID_KATEX_STUB_ID) {
        return [
          "export default {",
          "  renderToString() {",
          '    throw new Error("KaTeX math rendering is disabled in hunkweave");',
          "  },",
          "};",
        ].join("\n");
      }
      if (id === MERMAID_LAYOUT_STUB_ID) {
        return [
          "export default function () {",
          '  throw new Error("This Mermaid layout is not bundled in hunkweave");',
          "}",
          "export function render() {",
          '  throw new Error("This Mermaid layout is not bundled in hunkweave");',
          "}",
        ].join("\n");
      }
      return null;
    },
  };
}

function gzipEmbeddedAssetsPlugin() {
  return {
    name: "hunkweave-gzip-assets",
    apply: "build" as const,
    closeBundle() {
      const assetsDir = path.resolve(__dirname, "dist/assets");
      if (!fs.existsSync(assetsDir)) return;
      for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".js") && !entry.name.endsWith(".css")) continue;
        const rawPath = path.join(assetsDir, entry.name);
        const compressed = zlib.gzipSync(fs.readFileSync(rawPath), { level: 9 });
        fs.writeFileSync(`${rawPath}.gz`, compressed);
        fs.unlinkSync(rawPath);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), trimMermaidPlugin(), gzipEmbeddedAssetsPlugin()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4173",
        changeOrigin: false,
      },
      "/auth": {
        target: "http://127.0.0.1:4173",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // `mermaid.core` is lazy-loaded only when rendering diagrams and gzips to ~158 kB.
    chunkSizeWarningLimit: 700,
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
  },
});
