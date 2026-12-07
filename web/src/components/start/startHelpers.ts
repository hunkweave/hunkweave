import type { PreviewFileItem, ScopeChoice, StartContext, StartOptions, StartPreview } from "../../types/start";

export const reviewUrl = (id: string) => `/r/${encodeURIComponent(id)}`;
export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export type Analysis = Pick<StartOptions, "strategy" | "provider" | "model">;

/** The configured default provider when it is installed, else null. */
export function installedDefault(ctx: StartContext): string | null {
  const name = ctx.defaults.provider;
  return ctx.providers.some((p) => p.name === name && p.available) ? name : null;
}

/** Each CLI flag wins for its own field; otherwise the last Start, then AI with the configured or detected provider. */
export function initialAnalysis(ctx: StartContext): Analysis {
  const base: Analysis =
    ctx.last_analysis ??
    (ctx.auto_provider
      ? { strategy: "digest-ai", provider: installedDefault(ctx) ?? "auto", model: ctx.defaults.model }
      : { strategy: "none", provider: ctx.defaults.provider, model: ctx.defaults.model });
  const { flags_given: given, defaults } = ctx;
  const out = {
    strategy: given.strategy ? defaults.strategy : base.strategy,
    provider: given.provider ? defaults.provider : base.provider,
    model: given.model ? defaults.model : base.model,
  };
  if (!given.strategy && out.strategy !== "none" && !resolveProvider(ctx, out.provider)) out.strategy = "none";
  return out;
}

/** The provider an AI run would use, or null when none is available. */
export function resolveProvider(ctx: StartContext | null, provider: string | null): string | null {
  if (!provider || provider === "auto") return ctx?.auto_provider ?? null;
  const known = ctx?.providers.find((p) => p.name === provider);
  return known && !known.available ? null : provider;
}

export const parseSpecs = (text: string) =>
  text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function scopeCount(scope: ScopeChoice, files: number): string {
  switch (scope.kind) {
    case "uncommitted":
      return plural(files, `${scope.part === "all" ? "uncommitted" : scope.part} file`);
    case "branch":
      return `${plural(files, "file")} vs ${scope.base}`;
    case "recent":
      return `${plural(files, "file")} in recent commits`;
    case "custom":
      return `${plural(files, "file")} in ${scope.range}`;
  }
}

export function sendText(p: StartPreview, provider: string | null, sendsIntent: boolean): string {
  const s = p.send;
  const sent = [
    `${plural(s.handwritten_files, "hand-written file")} (~${s.handwritten_lines} lines)`,
    `${p.commit_subjects} commit subjects`,
    ...p.spec_names,
    ...(p.pr_specs === 1 ? ["the pull request's title and description"] : []),
    ...(p.pr_specs > 1 ? [`${p.pr_specs} pull requests' titles and descriptions`] : []),
    ...(sendsIntent ? ["your intent"] : []),
  ];
  const list = sent.length > 1 ? `${sent.slice(0, -1).join(", ")} and ${sent[sent.length - 1]}` : sent[0];
  const sensitive = `${plural(s.sensitive_files, "sensitive file")} ${s.sensitive_files === 1 ? "stays" : "stay"}`;
  return (
    `Sends ${list} to ${provider}. ` +
    `Names and sizes of ${s.generated_files} generated and ${s.bulk_files} bulk files are sent; their contents stay on this machine. ` +
    `${sensitive} on this machine (only the count is sent).`
  );
}

export interface PreviewResult {
  key: string;
  targetKey: string;
  data?: StartPreview;
  error?: string;
}

export function globToRegex(pattern: string): RegExp {
  let body = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          body += "(?:.*/)?";
        } else {
          body += ".*";
        }
      } else {
        body += "[^/]*";
      }
    } else if (ch === "?") {
      body += "[^/]";
    } else {
      body += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${body}$`);
}

export function matchesLocalExclude(
  file: PreviewFileItem,
  patterns: string[],
  knownRepoIds: Set<string>
): boolean {
  const baseName = file.rel_path.split("/").pop() ?? file.rel_path;
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let target = trimmed;
    const colon = trimmed.indexOf(":");
    if (colon > 0) {
      const prefix = trimmed.slice(0, colon);
      if (knownRepoIds.has(prefix)) {
        if (prefix !== file.repo_id) continue;
        target = trimmed.slice(colon + 1).trim();
        if (!target) continue;
      }
    }
    const lower = target.toLowerCase();
    if (lower === "@generated") {
      if (file.noise === "generated") return true;
      continue;
    }
    if (lower === "@bulk") {
      if (file.noise === "bulk_data") return true;
      continue;
    }
    if (lower === "@tests") {
      if (file.role === "test") return true;
      continue;
    }
    if (lower === "@docs") {
      if (file.role === "docs") return true;
      continue;
    }
    if (lower === "@config") {
      if (file.role === "config") return true;
      continue;
    }
    if (lower === "@migrations") {
      if (file.role === "migration") return true;
      continue;
    }
    if (target === file.rel_path) return true;
    const norm = target.startsWith("/") ? target.slice(1) : target;
    try {
      const re = globToRegex(norm);
      if (norm.includes("/") ? re.test(file.rel_path) : re.test(baseName) || re.test(file.rel_path)) {
        return true;
      }
    } catch {
      // Ignore invalid regex chars in partial user input.
    }
  }
  return false;
}

export interface PathCheck {
  path: string;
  status: "checking" | "ok" | "error";
  text: string;
}
