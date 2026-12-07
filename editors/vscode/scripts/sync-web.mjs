import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(extRoot, "../..");
const webDist = path.join(repoRoot, "web", "dist");
const outDir = path.join(extRoot, "media", "web");

if (!fs.existsSync(path.join(webDist, "index.html"))) {
  throw new Error(
    `Missing ${path.join(webDist, "index.html")} — run \`pnpm --dir web build\` first.`
  );
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

function copyAndDecompress(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    if (entry.isDirectory()) {
      copyAndDecompress(srcPath, path.join(destDir, entry.name));
      continue;
    }
    if (!entry.isFile()) continue;

    if (entry.name.endsWith(".js.gz") || entry.name.endsWith(".css.gz")) {
      const targetName = entry.name.slice(0, -3);
      const decompressed = zlib.gunzipSync(fs.readFileSync(srcPath));
      fs.writeFileSync(path.join(destDir, targetName), decompressed);
    } else {
      fs.copyFileSync(srcPath, path.join(destDir, entry.name));
    }
  }
}

copyAndDecompress(webDist, outDir);

for (const doc of ["CHANGELOG.md", "LICENSE-MIT", "LICENSE-APACHE"]) {
  const src = path.join(repoRoot, doc);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(extRoot, doc));
  }
}

console.log(`Synced web cockpit bundle from ${webDist} -> ${outDir}`);
