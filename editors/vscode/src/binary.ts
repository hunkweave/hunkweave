import fs from "node:fs";
import path from "node:path";

export type BinarySource = "custom" | "bundled" | "path";

export interface ResolvedBinary {
  command: string;
  source: BinarySource;
}

export interface ResolveBinaryOptions {
  configuredPath?: string;
  extensionPath: string;
  platform?: NodeJS.Platform;
  existsSync?: (candidate: string) => boolean;
}

/**
 * Resolves the `hunkweave` CLI executable in priority order:
 * 1. Explicit `hunkweave.binaryPath` setting (throws if non-empty and missing)
 * 2. Bundled binary in `<extensionPath>/bin/hunkweave(.exe)`
 * 3. `hunkweave` on `PATH`
 */
export function resolveHunkweaveBinary(opts: ResolveBinaryOptions): ResolvedBinary {
  const exists =
    opts.existsSync ??
    ((candidate: string) => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  const platform = opts.platform ?? process.platform;
  const binaryName = platform === "win32" ? "hunkweave.exe" : "hunkweave";

  const custom = opts.configuredPath?.trim();
  if (custom) {
    if (!exists(custom)) {
      throw new Error(`Configured hunkweave.binaryPath does not exist: ${custom}`);
    }
    return { command: custom, source: "custom" };
  }

  const bundled = path.join(opts.extensionPath, "bin", binaryName);
  if (exists(bundled)) {
    return { command: bundled, source: "bundled" };
  }

  return { command: binaryName, source: "path" };
}
