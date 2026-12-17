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
 *   - The front page, when the drafter (src/news/draft.ts) wrote one: top
 *     stories, marketing vs. reality, worth a skim, and any disagreements.
 *     Every item lists the checked claims it rests on, with links, so its
 *     sentences can be checked against them.
 *   - "Needs your eye": claims the verifier rejected, with its reason and
 *     the supporting words, then claims it could not check. These are the ones
 *     to look at before trusting the brief (CCA-19's escalation rule).
 *   - "Pages that talk to AI": pages the check in code found wording aimed at
 *     an AI model on, with the words that set it off (src/news/injection.ts,
 *     plan step 5.7). Shown every week, so "none found" is visible too.
 *   - "Coverage gaps": sources not read, failed fetches (what went wrong, what
 *     was tried, what to do next), parts not extracted, and readers that ran
 *     out of budget before their closing note (CCA-22).
 *   - "Every source this week": one row per source, so "nothing new" is never
 *     confused with "could not read" (CCA-22).
 *   - This week's claims, by kind of source (changelogs, company blogs,
 *     trade press, commentary), then by source, newest first, folded away
 *     under the front page when there is one. Commentary is labelled, never
 *     mixed with announcements (CCA-22).
 *   - Undated claims, folded away: they may or may not be this week's.
 *
 * Claims outside the window are left out and only counted.
 *
 * Every piece of text from a page or a model is escaped before it goes into
 * the Markdown, so a page cannot add images, formatting, HTML or link text of
 * its own. GitHub still turns a bare web address in a claim into a link.
 */

import type { FetchFailure } from "./agent";
import { SIGNALS } from "./injection";
import type { BriefClaim, BriefRun } from "./run";
import { SOURCES, type Source, type SourceGroup } from "./sources";

const GROUPS: Array<{ group: SourceGroup; heading: string }> = [
  { group: "changelog", heading: "Changelogs" },
  { group: "company", heading: "Company blogs" },
  { group: "trade_press", heading: "Industry news (trade press)" },
  { group: "commentary", heading: "Commentary (opinion and analysis, not announcements)" },
];

const GROUP_WORDS: Record<string, string> = {
  changelog: "Changelog",
  company: "Company blog",
  trade_press: "Trade press",
  commentary: "Commentary",
};

const READER_WORDS: Record<string, string> = {
  changelog: "changelogs",
  company: "company blogs",
  trade_press: "trade press",
  commentary: "commentary",
  follow_up: "follow-up",
};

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

/**
 * What to do about a fetch that still failed (CCA-22): an unfixed failure goes up with what went wrong, what
 * was tried and a next step, so it can be acted on rather than just noticed.
 */
export function failureLine(f: FetchFailure, name: string): string {
  const status = /HTTP (\d{3})/.exec(f.detail)?.[1];
  const tried = f.retried === undefined ? "" : f.retried ? ", tried twice" : ", not retried because a second try would not help";
  let next: string;
  if (f.redirectedTo) next = `It redirected to ${escapeText(f.redirectedTo)}, outside the allowlist. If the source has moved, update its address.`;
  else if (f.error === "unreachable" || (status && /^(429|5\d\d)$/.test(status)))
    next = "The site was down or busy. Usually fine next week; if it repeats, look for another address.";
  else if (status === "401" || status === "403") next = "The site refuses the job's requests. Look for a feed or another address for it.";
  else if (status === "404" || status === "410") next = "The page is gone. Find the source's new address.";
  else if (f.error === "not_text") next = "It is not a text page. Point the source at a web page or feed instead.";
  else if (f.error === "too_many_redirects") next = "Open the address in a browser to see where it goes, then update it.";
  else next = "Open the address in a browser to see what changed.";
  return `- Could not fetch ${link(name, f.url)}: ${escapeText(f.detail)}${tried}. ${next}`;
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
  const draft = run.draft ?? null;
  const featured = new Set(draft?.marketingVsReality.map((m) => m.claim) ?? []);
  const LABEL_WORDS: Record<string, string> = { reported: "reported by ", commentary: "commentary, " };
  /** A claim under a front-page item: date, the claim, and who said it, with the label when it is not an announcement. */
  const evidence = (ref: number) => {
    const c = run.claims[ref];
    const date = c.published_date ? `**${shortDate(c.published_date)}** ` : "";
    return `${date}${escapeText(c.claim)} (${LABEL_WORDS[c.label] ?? ""}${link(name(c.source_id), c.source_url)})`;
  };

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
    draft
      ? "The front page was chosen and written by a model working only from claims a second reader had checked against their sources. Under each item are the claims it rests on, with links. The full list is folded away at the bottom."
      : verified
      ? "First version: each claim is one fact taken from its source and checked against that source by a second reader. Nothing is summarised or merged yet, so the same news can appear under several sources."
      : "First version: each claim is one fact taken from its source. **This run is from before the verifier was added, so no claim here has been checked.** Nothing is summarised or merged yet, so the same news can appear under several sources.",
  );
  out.push("");

  if (run.agent.outcome !== "finished") {
    out.push(`**The run did not finish (${escapeText(run.agent.outcome.replace(/_/g, " "))}), so this brief may be missing sources.**`);
    out.push("");
  }

  if (verified && !draft && run.draftGap && run.draftGap !== "no_caller") {
    out.push(`The front page could not be written this run (${escapeText(run.draftGap.replace(/_/g, " "))}), so only the full list follows.`);
    out.push("");
  }

  if (draft) {
    out.push(`## Top stories`);
    out.push("");
    if (draft.topStories.length === 0) {
      out.push("None this week.");
      out.push("");
    }
    draft.topStories.forEach((story, i) => {
      out.push(`### ${i + 1}. ${escapeText(story.headline)}`);
      out.push("");
      if (story.whatHappened) {
        out.push(escapeText(story.whatHappened));
        out.push("");
      }
      if (story.soWhat) {
        out.push(`**So what:** ${escapeText(story.soWhat)}`);
        out.push("");
      }
      if (story.writingPrompt) {
        out.push(`**Writing prompt:** ${escapeText(story.writingPrompt)}`);
        out.push("");
      }
      if (story.interest) {
        out.push(`For you: ${escapeText(story.interest)}.`);
        out.push("");
      }
      // Folded, so the front page reads as stories; open it to see what a story rests on.
      out.push("<details>");
      out.push(`<summary>What this rests on: ${plural(story.claims.length, "claim")}</summary>`);
      out.push("");
      for (const ref of story.claims) out.push(`- ${evidence(ref)}`);
      out.push("");
      out.push("</details>");
      out.push("");
    });
    if (draft.marketingVsReality.length > 0) {
      out.push(`## Marketing vs. reality`);
      out.push("");
      for (const m of draft.marketingVsReality) {
        const c = run.claims[m.claim];
        const v = c.verification;
        out.push(`- **Claimed:** ${escapeText(c.claim)} (${link(name(c.source_id), c.source_url)})`);
        out.push(`  - **The page says:** "${escapeText(c.excerpt)}"`);
        if (v?.reason) out.push(`  - Checker: ${escapeText(v.reason)}`);
        if (m.whyItMatters) out.push(`  - Why it matters: ${escapeText(m.whyItMatters)}`);
      }
      out.push("");
    }
    if (draft.worthASkim.length > 0) {
      out.push(`## Worth a skim`);
      out.push("");
      for (const item of draft.worthASkim) {
        const links = item.claims.map((ref) => link(name(run.claims[ref].source_id), run.claims[ref].source_url));
        out.push(`- ${escapeText(item.line)} (${[...new Set(links)].join(", ")})`);
      }
      out.push("");
    }
    if (draft.disagreements.length > 0) {
      out.push(`## Sources disagree`);
      out.push("");
      for (const d of draft.disagreements) {
        out.push(`- ${escapeText(d.summary)}`);
        for (const ref of d.claims) out.push(`  - ${evidence(ref)}`);
      }
      out.push("");
    }
  }

  const unfeatured = rejected.filter((c) => !featured.has(run.claims.indexOf(c)));
  if (verified) {
    out.push(`## Needs your eye (${unfeatured.length + unverified.length})`);
    out.push("");
    if (unfeatured.length === 0 && unverified.length === 0) {
      out.push(featured.size > 0 ? "Nothing beyond the marketing vs. reality items above." : "Nothing: the verifier supported every claim from this week.");
      out.push("");
    }
    if (unfeatured.length > 0) {
      out.push(
        `The verifier rejected ${plural(unfeatured.length, featured.size > 0 ? "other claim" : "claim")}. They are left out below. Each shows why, and the words the claim was based on.`,
      );
      out.push("");
      for (const c of [...unfeatured].sort(byDateDesc)) {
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

  // Runs from before the check (plan step 5.7) have no `flagged` list, and get no section.
  const flagged = run.agent.flagged;
  if (flagged) {
    out.push(`## Pages that talk to AI (${flagged.length})`);
    out.push("");
    if (flagged.length === 0) {
      out.push(
        `None: a check in code scanned all ${plural(run.agent.pagesRead, "page")} read this week and found no wording aimed at an AI model.`,
      );
      out.push("");
    } else {
      out.push(
        "A check in code scans every page read for wording aimed at an AI model. A match is worth a look, not proof of an attack: the agent treats such text as content, and pages that write about AI safety can match too.",
      );
      out.push("");
      for (const f of flagged) {
        const what = f.signals.map((s) => SIGNALS[s] ?? escapeText(s)).join("; ");
        out.push(`- ${link(name(f.sourceId), f.url)}: ${escapeText(what)}`);
        for (const m of f.matches) out.push(`  - Words found: "${escapeText(m.snippet)}"`);
      }
      out.push("");
    }
  }

  const failedIds = new Set(run.agent.failures.flatMap((f) => (f.sourceId ? [f.sourceId] : [])));
  const gaps: string[] = [];
  // A source that failed gets its failure line below, which says more than "not read".
  for (const id of run.sourcesNotRead) if (!failedIds.has(id)) gaps.push(`- Not read: ${escapeText(name(id))}`);
  for (const f of run.agent.failures) gaps.push(failureLine(f, f.sourceId ? name(f.sourceId) : f.url));
  const skippedParts = run.pages.flatMap((p) => p.parts.filter((x) => x.gap !== null).map(() => p));
  const bySource = new Map<string, number>();
  for (const p of skippedParts) bySource.set(p.sourceId, (bySource.get(p.sourceId) ?? 0) + 1);
  for (const [id, n] of bySource) gaps.push(`- ${escapeText(name(id))}: ${plural(n, "part")} of a page could not be read for claims`);
  for (const r of run.readers ?? []) {
    if (r.noteSkipped)
      gaps.push(
        flagged
          ? `- The ${escapeText(READER_WORDS[r.name] ?? r.name)} reader ran out of budget after opening all its sources, so it skipped its closing note. The check in code above still scanned its pages for instructions aimed at AI.`
          : `- The ${escapeText(READER_WORDS[r.name] ?? r.name)} reader ran out of budget after opening all its sources, so it skipped its closing note, which is where it flags a page that tried to give it instructions.`,
      );
  }
  if (gaps.length > 0) {
    out.push(`## Coverage gaps`);
    out.push("");
    out.push(...gaps);
    out.push("");
  }

  // One row per source, so a source with nothing new this week is never mistaken for one that was not read.
  const pagesBy = new Map<string, number>();
  for (const p of run.pages) pagesBy.set(p.sourceId, (pagesBy.get(p.sourceId) ?? 0) + 1);
  const rows = sources.map((s) => {
    const pages = pagesBy.get(s.id) ?? 0;
    const claims = inWindow.filter((c) => c.source_id === s.id).length;
    const failed = failedIds.has(s.id) ? "; a page failed (see coverage gaps)" : "";
    const result =
      pages === 0
        ? failed
          ? "Could not read (see coverage gaps)"
          : "Not read"
        : claims === 0
          ? `Read (${plural(pages, "page")}), nothing new this week${failed}`
          : `Read (${plural(pages, "page")}), ${plural(claims, "claim")} found this week${failed}`;
    return `| ${escapeText(s.name)} | ${escapeText(GROUP_WORDS[s.group] ?? s.group)} | ${result} |`;
  });
  out.push(`## Every source this week`);
  out.push("");
  out.push("<details>");
  out.push(`<summary>${sourcesRead} of ${sources.length} read: what each one gave</summary>`);
  out.push("");
  out.push("| Source | Kind | Result |");
  out.push("|---|---|---|");
  out.push(...rows);
  out.push("");
  out.push("</details>");
  out.push("");

  // Under a front page, the full list is folded away, one heading level down.
  const h2 = draft ? "###" : "##";
  const h3 = draft ? "####" : "###";
  if (draft) {
    out.push(`## All checked claims (${shown.length})`);
    out.push("");
    out.push("<details>");
    out.push("<summary>Open the full list, by kind of source and source</summary>");
    out.push("");
  }
  for (const { group, heading } of GROUPS) {
    const groupSources = sources.filter((s) => s.group === group);
    const claims = shown.filter((c) => byId.get(c.source_id)?.group === group);
    out.push(`${h2} ${heading} (${claims.length})`);
    out.push("");
    if (claims.length === 0) {
      out.push("No claims from this week.");
      out.push("");
      continue;
    }
    for (const source of groupSources) {
      const own = claims.filter((c) => c.source_id === source.id).sort(byDateDesc);
      if (own.length === 0) continue;
      out.push(`${h3} ${escapeText(source.name)} (${own.length})`);
      out.push("");
      for (const c of own) out.push(claimLine(c));
      out.push("");
    }
  }

  if (draft) {
    out.push("</details>");
    out.push("");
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
  const verifyCost =
    (run.verifySpentUsd !== undefined ? `, checking $${run.verifySpentUsd.toFixed(2)}` : "") +
    (run.draftSpentUsd ? `, front page $${run.draftSpentUsd.toFixed(2)}` : "");
  out.push(
    `${plural(outside, "claim")} from outside these dates left out. Cost: research $${run.agent.spentUsd.toFixed(2)}, extraction $${run.extractSpentUsd.toFixed(2)}${verifyCost}.`,
  );
  out.push("");
  return out.join("\n");
}
