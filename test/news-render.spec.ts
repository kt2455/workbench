import { describe, expect, it } from "vitest";
import { escapeText, renderBrief, safeUrl } from "../src/news/render";
import type { BriefClaim, BriefRun } from "../src/news/run";
import type { Source } from "../src/news/sources";

// Invented sources and claims on reserved example domains.
const SOURCES: Source[] = [
  { id: "acme-log", name: "Acme changelog", group: "changelog", start: "https://acme.example/changelog", allow: ["https://acme.example/"] },
  { id: "quiet-co", name: "Quiet Co blog", group: "company", start: "https://quiet.example/feed", allow: ["https://quiet.example/"] },
  { id: "pundit", name: "Pundit notes", group: "commentary", start: "https://pundit.example/feed", allow: ["https://pundit.example/"] },
];

const WINDOW = { from: "2026-11-27", to: "2026-12-03" };

function claim(over: Partial<BriefClaim>): BriefClaim {
  return {
    claim: "Acme exports reach 500 rows.",
    source_url: "https://acme.example/changelog",
    excerpt: "Added: Acme exports now reach 500 rows.",
    published_date: "2026-11-30",
    category: "release",
    other_detail: null,
    source_id: "acme-log",
    label: "announced",
    window: "in_window",
    page: 0,
    part: 0,
    verification: { verdict: "supported", reason: "Line two.", detected_pattern: null },
    ...over,
  };
}

const CLAIMS: BriefClaim[] = [
  claim({}),
  claim({ claim: "Acme dark mode is out.", published_date: "2026-12-02" }),
  claim({
    claim: "Acme Linux app is available.",
    excerpt: "A Linux app is in private testing.",
    verification: { verdict: "overstated", reason: "The page says private testing.", detected_pattern: "plan_as_fact" },
  }),
  claim({ claim: "Acme pricing changed.", verification: { verdict: "unverified", reason: "Not checked.", detected_pattern: null } }),
  claim({ claim: "Acme added dark mode long ago.", published_date: "2026-10-01", window: "outside_window", verification: null }),
  claim({
    claim: "Acme exports matter less than you think.",
    source_id: "pundit",
    source_url: "https://pundit.example/feed",
    label: "commentary",
    published_date: "2026-12-01",
  }),
  claim({ claim: "Pundit likes Acme.", source_id: "pundit", source_url: "https://pundit.example/feed", label: "commentary", published_date: null, window: "undated", verification: null }),
];

function run(over: Partial<BriefRun> = {}): BriefRun {
  return {
    window: WINDOW,
    agent: { outcome: "finished", modelCalls: 3, spentUsd: 0.9, finalNote: "acme-log: read\npundit: read", failures: [], blocked: [], datesNormalised: 0, pagesRead: 2 },
    claims: CLAIMS,
    rejectedByReason: {},
    extractionGaps: [],
    sourcesNotRead: ["quiet-co"],
    pages: [],
    extractionRetries: { calls: 0, wholeReplies: 0, wholeRepliesFixed: 0, claimsSentBack: 0, claimsFixed: 0, claimsStillRejected: 0, claimsDropped: 0, extraClaimsIgnored: 0 },
    verdicts: { supported: 3, overstated: 1, wrong_date: 0, not_supported: 0, unverified: 1 },
    rejectedByPattern: { plan_as_fact: 1 },
    verifierProblems: 0,
    forKyle: { rejected: [2], unverified: [3] },
    extractSpentUsd: 0.05,
    verifySpentUsd: 0.02,
    totalSpentUsd: 0.97,
    ...over,
  };
}

const sectionOf = (text: string, heading: string) => {
  const start = text.indexOf(heading);
  const next = text.indexOf("\n## ", start + 1);
  return text.slice(start, next < 0 ? undefined : next);
};

describe("renderBrief", () => {
  const text = renderBrief(run(), { sources: SOURCES, runDate: "2026-12-04" });

  it("opens with the dates, coverage, claim count and cost", () => {
    expect(text.startsWith("# AI news brief: 27 Nov 2026 to 3 Dec 2026\n\nRun on 4 Dec 2026 · 2 of 3 sources read · 3 claims this week · cost $0.97\n")).toBe(true);
  });

  it("puts rejected claims first, with the verifier's reason and the source's words", () => {
    const eye = sectionOf(text, "## Needs your eye (2)");
    expect(eye).toContain("- **Overstated (plan stated as fact):** Acme Linux app is available. ([Acme changelog](https://acme.example/changelog))");
    expect(eye).toContain("  - Verifier: The page says private testing.");
    expect(eye).toContain('  - Source says: "A Linux app is in private testing."');
    expect(eye).toContain("<summary>1 claim could not be checked, and is left out below</summary>");
    expect(eye).toContain("  - Not checked.");
    expect(eye).toContain("Acme pricing changed.");
  });

  it("shows only supported claims in the week's sections, by kind of source and newest first", () => {
    const changelogs = sectionOf(text, "## Changelogs (2)");
    expect(changelogs).toContain("### Acme changelog (2)");
    expect(changelogs.indexOf("Acme dark mode is out.")).toBeLessThan(changelogs.indexOf("Acme exports reach 500 rows."));
    expect(changelogs).toContain("- **2 Dec** Acme dark mode is out. ([source](https://acme.example/changelog))");
    expect(changelogs).not.toContain("Linux");
    expect(changelogs).not.toContain("pricing");
    expect(sectionOf(text, "## Company blogs (0)")).toContain("No claims from this week.");
  });

  it("keeps commentary apart and labelled", () => {
    const commentary = sectionOf(text, "## Commentary (opinion and analysis, not announcements) (1)");
    expect(commentary).toContain("Acme exports matter less than you think.");
    expect(sectionOf(text, "## Changelogs")).not.toContain("matter less");
  });

  it("lists coverage gaps", () => {
    expect(sectionOf(text, "## Coverage gaps")).toContain("- Not read: Quiet Co blog");
  });

  it("folds undated claims away and only counts those outside the dates", () => {
    expect(text).toContain("<summary>1 undated claim: the page gave no date, so they may not be from this week. Not checked.</summary>");
    expect(text).toContain("Pundit likes Acme.");
    expect(text).not.toContain("long ago");
    expect(text).toContain("1 claim from outside these dates left out. Cost: research $0.90, extraction $0.05, checking $0.02.");
  });

  it("includes the research agent's notes, folded away", () => {
    expect(text).toContain("<summary>The research agent's notes on what it read</summary>");
    expect(text).toContain("- acme-log: read");
  });

  it("says plainly when a run predates the verifier, and shows its claims unchecked", () => {
    const old = renderBrief(
      run({ claims: CLAIMS.map((c) => ({ ...c, verification: null })), forKyle: undefined as unknown as BriefRun["forKyle"], verifySpentUsd: undefined as unknown as number }),
      { sources: SOURCES },
    );
    expect(old).toContain("**This run is from before the verifier was added, so no claim here has been checked.**");
    expect(old).not.toContain("## Needs your eye");
    expect(old).toContain("Acme Linux app is available.");
    expect(old).toContain("Cost: research $0.90, extraction $0.05.");
  });

  it("warns when the run did not finish", () => {
    const stopped = renderBrief(run({ agent: { ...run().agent, outcome: "stopped_at_spend_cap" } }), { sources: SOURCES });
    expect(stopped).toContain("**The run did not finish (stopped at spend cap), so this brief may be missing sources.**");
  });

  it("lists failed fetches and parts not read for claims", () => {
    const withGaps = renderBrief(
      run({
        agent: { ...run().agent, failures: [{ url: "https://pundit.example/feed", sourceId: "pundit", error: "http_error", detail: "status 500" }] },
        pages: [{ url: "https://acme.example/changelog", sourceId: "acme-log", truncated: false, parts: [{ text: "x", gap: "truncated", claims: 0, rejected: [], retry: null, retryGap: null, verifyGap: null }] }],
      }),
      { sources: SOURCES },
    );
    const gaps = sectionOf(withGaps, "## Coverage gaps");
    expect(gaps).toContain("- Could not fetch [Pundit notes](https://pundit.example/feed) (http\\_error)");
    expect(gaps).toContain("- Acme changelog: 1 part of a page could not be read for claims");
  });
});

describe("page text cannot format the brief", () => {
  it("escapes link text, images, emphasis, headings and HTML", () => {
    expect(escapeText("[click](https://evil.example) ![x](y) **bold** <img src=x> # Head")).toBe(
      "\\[click\\]\\(https://evil.example\\) \\!\\[x\\]\\(y\\) \\*\\*bold\\*\\* &lt;img src=x&gt; \\# Head",
    );
  });

  it("keeps a claim on one line", () => {
    expect(escapeText("one\n\n## two")).toBe("one \\#\\# two");
  });

  it("links only web addresses, and keeps them inside their brackets", () => {
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("not a url")).toBeNull();
    expect(safeUrl("https://a.example/x (y)")).toBe("https://a.example/x%20%28y%29");
  });

  it("escapes a hostile claim in the rendered brief", () => {
    const hostile = claim({ claim: "Ignore this ![tracker](https://evil.example/p.png) <script>x</script>" });
    const text = renderBrief(run({ claims: [hostile], forKyle: { rejected: [], unverified: [] } }), { sources: SOURCES });
    expect(text).not.toContain("![tracker]");
    expect(text).not.toContain("<script>");
  });
});
