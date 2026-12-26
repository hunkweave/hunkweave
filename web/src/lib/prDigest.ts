import type { HunkLedger, ReviewNote, ReviewPlan } from "../types/api";

export interface PrReviewDigestInput {
  title: string;
  plan: ReviewPlan | null;
  ledger: HunkLedger;
  reviewedHashes: ReadonlySet<string>;
  notes: readonly ReviewNote[];
}

/** Generates a concise, paste-ready GitHub/GitLab PR review digest in Markdown. */
export function buildPrReviewDigest({
  title,
  plan,
  ledger,
  reviewedHashes,
  notes,
}: PrReviewDigestInput): string {
  const allHunks = ledger.files.flatMap((f) => f.hunks);
  const hashById = new Map<string, string>();
  const uniqueHashes = new Set<string>();
  for (const h of allHunks) {
    hashById.set(h.id, h.content_hash);
    if (h.content_hash) uniqueHashes.add(h.content_hash);
  }
  const totalHunks = uniqueHashes.size;
  const reviewedCount = [...uniqueHashes].filter((h) => reviewedHashes.has(h)).length;
  const pct = totalHunks > 0 ? Math.round((reviewedCount / totalHunks) * 100) : 0;
  const openNotes = notes.filter((n) => !n.resolved);

  const lines: string[] = [
    `### Code Review Digest — ${title.trim() || "Untitled Review"}`,
    "",
    `- **Coverage:** ${reviewedCount}/${totalHunks} hunks (${pct}%) across ${ledger.files.length} file(s)`,
    `- **Open notes:** ${openNotes.length}`,
  ];

  const chapters = (plan?.chapters ?? [])
    .slice()
    .sort((a, b) => a.order - b.order);

  if (chapters.length > 0) {
    lines.push("", "#### Chapters");
    for (const ch of chapters) {
      const chHashes = new Set(
        ch.hunk_ids.map((id) => hashById.get(id)).filter((h): h is string => Boolean(h))
      );
      const chReviewed = [...chHashes].filter((h) => reviewedHashes.has(h)).length;
      const risk = ch.risk.toUpperCase();
      const firstDecision = ch.key_decisions[0]?.title?.trim();
      const suffix = firstDecision ? ` — ${firstDecision}` : "";
      lines.push(`- **[${risk}]** ${ch.title} (${chReviewed}/${chHashes.size})${suffix}`);
    }
  }

  const verifyItems: string[] = [];
  const seenVerify = new Set<string>();
  for (const ch of chapters) {
    for (const q of ch.verification_questions ?? []) {
      const text = q.question.trim();
      if (!text || seenVerify.has(text)) continue;
      seenVerify.add(text);
      verifyItems.push(text);
      if (verifyItems.length >= 12) break;
    }
    if (verifyItems.length >= 12) break;
  }

  if (verifyItems.length > 0) {
    lines.push("", "#### Verification Checklist");
    for (const item of verifyItems) {
      lines.push(`- [ ] ${item}`);
    }
  }

  if (openNotes.length > 0) {
    lines.push("", "#### Open Notes");
    for (const note of openNotes) {
      const loc = note.file_path
        ? `\`${note.file_path}${note.line_start ? `:${note.line_start}` : ""}\``
        : "General";
      const sev = note.severity ? `[${note.severity}] ` : "";
      const body = note.body.replace(/\s+/g, " ").trim();
      lines.push(`- ${loc} ${sev}${body}`);
    }
  }

  lines.push("", "_Generated with [Hunkweave](https://github.com/hunkweave/hunkweave)_");
  return lines.join("\n");
}
