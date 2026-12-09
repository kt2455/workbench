/**
 * Turns one run's results into a brief Kyle can read (Phase 5, first readable
 * version). The output is Markdown, which GitHub shows as a formatted page,
 * on a phone too. No model is called here: this only lays out what the run
 * found, so it costs nothing and cannot add anything the sources did not say.
 *
 * Analogy: the run fills a filing cabinet (run.json); this is the one-page
 * cover sheet on top, with the folders sorted and the problems flagged.
 *
 * What goes where:
 *   - "Needs your eye" first: claims the verifier rejected, with its reason and
 *     the supporting words, then claims it could not check. These are the ones
 *     to look at before trusting the brief (CCA-19's escalation rule).
 *   - "Coverage gaps": sources not read, failed fetches, parts not extracted.
 *   - This week's claims, by kind of source (changelogs, company blogs,
 *     commentary), then by source, newest first. Commentary is labelled, never
 *     mixed with announcements (CCA-22).
 *   - Undated claims, folded away: they may or may not be this week's.
 *
 * Claims outside the window are left out and only counted.
 *
 * Every piece of text from a page or a model is escaped before it goes into
 * the Markdown, so a page cannot add images, formatting, HTML or link text of
 * its own. GitHub still turns a bare web address in a claim into a link.
 */

import type { BriefClaim, BriefRun } from "./run";
import { SOURCES, type Source, type SourceGroup } from "./sources";

const GROUPS: Array<{ group: SourceGroup; heading: string }> = [
  { group: "changelog", heading: "Changelogs" },
  { group: "company", heading: "Company blogs" },
  { group: "commentary", heading: "Commentary (opinion and analysis, not announcements)" },
];

const VERDICT_WORDS: Record<string, string> = {
  overstated: "Overstated",
  wrong_date: "Wrong date",
  not_supported: "Not supported",
};

const PATTERN_WORDS: Record<string, string> = {
  wrong_number: "wrong number",
  wrong_subject: "wrong subject",
  plan_as_fact: "plan stated as fact",
  opinion_as_fact: "opinion stated as fact",
  wrong_date: "wrong date",
  not_on_page: "not on the page",
  other: "other",
};

/**
 * Escapes text so Markdown shows it as written: no links, images, emphasis,
 * headings or HTML. Line breaks become spaces, so a claim stays one line.
 */
export function escapeText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_{}[\]()#+!|~])/g, "\\$1");
}

/** A link target that cannot break out of its brackets. Only http and https addresses are linked. */
export function safeUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed.href.replace(/[()<> ]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function link(label: string, url: string): string {
  const target = safeUrl(url);
  return target ? `[${escapeText(label)}](${target})` : escapeText(label);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-03" becomes "3 Dec". */
function shortDate(date: string): string {
  const [, m, d] = date.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]}`;
}

function longDate(date: string): string {
  return `${shortDate(date)} ${date.slice(0, 4)}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One claim as a list line: date, the claim, and a link to the page it came from. The heading above names the source. */
function claimLine(claim: BriefClaim): string {
  const date = claim.published_date ? `**${shortDate(claim.published_date)}** ` : "";
  return `- ${date}${escapeText(claim.claim)} (${link("source", claim.source_url)})`;
}

/** Newest first; a stable order within a day. */
const byDateDesc = (a: BriefClaim, b: BriefClaim) => (b.published_date ?? "").localeCompare(a.published_date ?? "");

export function renderBrief(run: BriefRun, options: { sources?: readonly Source[]; runDate?: string } = {}): string {
  const sources = options.sources ?? SOURCES;
  const byId = new Map(sources.map((s) => [s.id, s]));
  const name = (id: string) => byId.get(id)?.name ?? id;
  const inWindow = run.claims.filter((c) => c.window === "in_window");
  const undated = run.claims.filter((c) => c.window === "undated");
  const outside = run.claims.length - inWindow.length - undated.length;
  // A run from before the verifier has no verdicts at all.
  const verified = inWindow.some((c) => c.verification);
  const rejected = run.forKyle?.rejected.map((i) => run.claims[i]) ?? [];
  const unverified = run.forKyle?.unverified.map((i) => run.claims[i]) ?? [];
  const shown = inWindow.filter((c) => !verified || c.verification?.verdict === "supported");
  const sourcesRead = sources.length - run.sourcesNotRead.length;

  const out: string[] = [];
  out.push(`# AI news brief: ${longDate(run.window.from)} to ${longDate(run.window.to)}`);
  out.push("");
  const meta = [
    options.runDate ? `Run on ${longDate(options.runDate)}` : null,
    `${sourcesRead} of ${sources.length} sources read`,
    `${plural(shown.length, "claim")} this week`,
    `cost $${run.totalSpentUsd.toFixed(2)}`,
  ].filter(Boolean);
  out.push(meta.join(" · "));
  out.push("");
  out.push(
    verified
      ? "First version: each claim is one fact taken from its source and checked against that source by a second reader. Nothing is summarised or merged yet, so the same news can appear under several sources."
      : "First version: each claim is one fact taken from its source. **This run is from before the verifier was added, so no claim here has been checked.** Nothing is summarised or merged yet, so the same news can appear under several sources.",
  );
  out.push("");

  if (run.agent.outcome !== "finished") {
    out.push(`**The run did not finish (${escapeText(run.agent.outcome.replace(/_/g, " "))}), so this brief may be missing sources.**`);
    out.push("");
  }

  if (verified) {
    out.push(`## Needs your eye (${rejected.length + unverified.length})`);
    out.push("");
    if (rejected.length === 0 && unverified.length === 0) {
      out.push("Nothing: the verifier supported every claim from this week.");
      out.push("");
    }
    if (rejected.length > 0) {
      out.push(`The verifier rejected ${plural(rejected.length, "claim")}. They are left out below. Each shows why, and the words the claim was based on.`);
      out.push("");
      for (const c of [...rejected].sort(byDateDesc)) {
        const v = c.verification!;
        const kind = v.detected_pattern ? ` (${PATTERN_WORDS[v.detected_pattern] ?? escapeText(v.detected_pattern)})` : "";
        out.push(`- **${VERDICT_WORDS[v.verdict] ?? escapeText(v.verdict)}${kind}:** ${escapeText(c.claim)} (${link(name(c.source_id), c.source_url)})`);
        if (v.reason) out.push(`  - Verifier: ${escapeText(v.reason)}`);
        out.push(`  - Source says: "${escapeText(c.excerpt)}"`);
      }
      out.push("");
    }
    if (unverified.length > 0) {
      out.push("<details>");
      out.push(`<summary>${plural(unverified.length, "claim")} could not be checked, and ${unverified.length === 1 ? "is" : "are"} left out below</summary>`);
      out.push("");
      for (const c of [...unverified].sort(byDateDesc)) {
        const date = c.published_date ? `**${shortDate(c.published_date)}** ` : "";
        out.push(`- ${date}${escapeText(c.claim)} (${link(name(c.source_id), c.source_url)})`);
        if (c.verification?.reason) out.push(`  - ${escapeText(c.verification.reason)}`);
      }
      out.push("");
      out.push("</details>");
      out.push("");
    }
  }

  const gaps: string[] = [];
  for (const id of run.sourcesNotRead) gaps.push(`- Not read: ${escapeText(name(id))}`);
  for (const f of run.agent.failures) gaps.push(`- Could not fetch ${link(f.sourceId ? name(f.sourceId) : f.url, f.url)} (${escapeText(f.error)})`);
  const skippedParts = run.pages.flatMap((p) => p.parts.filter((x) => x.gap !== null).map(() => p));
  const bySource = new Map<string, number>();
  for (const p of skippedParts) bySource.set(p.sourceId, (bySource.get(p.sourceId) ?? 0) + 1);
  for (const [id, n] of bySource) gaps.push(`- ${escapeText(name(id))}: ${plural(n, "part")} of a page could not be read for claims`);
  if (gaps.length > 0) {
    out.push(`## Coverage gaps`);
    out.push("");
    out.push(...gaps);
    out.push("");
  }

  for (const { group, heading } of GROUPS) {
    const groupSources = sources.filter((s) => s.group === group);
    const claims = shown.filter((c) => byId.get(c.source_id)?.group === group);
    out.push(`## ${heading} (${claims.length})`);
    out.push("");
    if (claims.length === 0) {
      out.push("No claims from this week.");
      out.push("");
      continue;
    }
    for (const source of groupSources) {
      const own = claims.filter((c) => c.source_id === source.id).sort(byDateDesc);
      if (own.length === 0) continue;
      out.push(`### ${escapeText(source.name)} (${own.length})`);
      out.push("");
      for (const c of own) out.push(claimLine(c));
      out.push("");
    }
  }

  if (undated.length > 0) {
    out.push("<details>");
    out.push(`<summary>${plural(undated.length, "undated claim")}: the page gave no date, so they may not be from this week. Not checked.</summary>`);
    out.push("");
    for (const source of sources) {
      const own = undated.filter((c) => c.source_id === source.id);
      if (own.length === 0) continue;
      out.push(`**${escapeText(source.name)}**`);
      out.push("");
      for (const c of own) out.push(claimLine(c));
      out.push("");
    }
    out.push("</details>");
    out.push("");
  }

  if (run.agent.finalNote) {
    out.push("<details>");
    out.push("<summary>The research agent's notes on what it read</summary>");
    out.push("");
    for (const line of run.agent.finalNote.split("\n").filter((l) => l.trim() !== "")) out.push(`- ${escapeText(line.replace(/^\s*[-*]\s*/, ""))}`);
    out.push("");
    out.push("</details>");
    out.push("");
  }

  out.push("---");
  out.push("");
  const verifyCost = run.verifySpentUsd !== undefined ? `, checking $${run.verifySpentUsd.toFixed(2)}` : "";
  out.push(
    `${plural(outside, "claim")} from outside these dates left out. Cost: research $${run.agent.spentUsd.toFixed(2)}, extraction $${run.extractSpentUsd.toFixed(2)}${verifyCost}.`,
  );
  out.push("");
  return out.join("\n");
}
