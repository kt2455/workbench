/**
 * The source allowlist for the weekly AI news brief (plan step 5.2), and the
 * hook that enforces it (CCA-15).
 *
 * Kyle chose these sources on 2026-12-04 (comment on CCA-35). That comment
 * calls them 12, but its list names 13 (five changelogs), and all 13 are here. The agent
 * reads nothing else. The prompt tells it so, but a prompt only makes that
 * likely; `checkFetch` below makes it certain, because it runs in code before
 * every fetch and the model cannot talk its way past it.
 *
 * Analogy: the prompt is the sign on the door saying "staff only". The hook
 * is the lock.
 *
 * Each source has a starting address (usually a feed or a changelog page) and
 * the address prefixes the agent may follow from there, so it can open an
 * article linked from the feed without being able to wander off the site.
 *
 * The addresses were checked by web search on 2026-12-04. Four were changed on
 * 2026-12-08 after the first two runs: claude-code, gemini-api, latent-space and
 * import-ai. A wrong one
 * shows up as a coverage gap, not as a silent miss.
 *
 * Two trade-press sources were added on 2026-12-09, when Kyle named the AI
 * consulting and services industry, and deals in it, as things he wants in the
 * brief. None of the first 13 covers them. Both pages list dated articles; the
 * addresses were checked by fetching them that day.
 *
 * Five frontier-lab sources were added on 2026-12-10, when Kyle asked for new
 * posts from Anthropic, OpenAI and other frontier labs. OpenAI News already
 * covered OpenAI's posts. Anthropic News did not cover Anthropic's engineering
 * and research posts, which live under /research/ and are listed on two index
 * pages, so that source starts at both. The others: Google DeepMind, Meta AI,
 * xAI (now SpaceX Super Intelligence; x.ai/news redirects to spacexsi.com) and
 * Mistral. The addresses were checked by fetching them that day.
 */

/**
 * Groups decide labelling: changelogs and company blogs are "announced",
 * trade press is "reported" (a journalist's account of someone else's news),
 * and commentary is "commentary".
 */
export type SourceGroup = "changelog" | "company" | "trade_press" | "commentary";

export interface Source {
  id: string;
  name: string;
  group: SourceGroup;
  /** Where the agent starts reading this source. */
  start: string;
  /** More index pages to start from, for a source whose posts are listed in more than one place. */
  alsoStart?: string[];
  /** Address prefixes the agent may fetch for this source, `start` and `alsoStart` included. */
  allow: string[];
  /** Something the reader of the brief should know about this source. */
  note?: string;
}

export const SOURCES: readonly Source[] = [
  // A. Release notes and changelogs
  {
    id: "anthropic-api",
    name: "Anthropic API release notes",
    group: "changelog",
    start: "https://platform.claude.com/docs/en/release-notes/overview",
    allow: ["https://platform.claude.com/docs/en/release-notes/"],
  },
  {
    id: "claude-code",
    name: "Claude Code changelog",
    group: "changelog",
    // The releases feed, not CHANGELOG.md: the changelog has version numbers but
    // no dates, so nothing in it could be placed in the window.
    start: "https://github.com/anthropics/claude-code/releases.atom",
    allow: ["https://github.com/anthropics/claude-code/releases.atom", "https://github.com/anthropics/claude-code/releases"],
  },
  {
    id: "openai-api",
    name: "OpenAI API changelog",
    group: "changelog",
    start: "https://developers.openai.com/api/docs/changelog",
    allow: ["https://developers.openai.com/api/docs/changelog"],
  },
  {
    id: "gemini-api",
    name: "Gemini API changelog",
    group: "changelog",
    // Moved: on 2026-12-08 the old ai.google.dev address redirected here.
    start: "https://aistudio.google.com/docs/changelog",
    allow: ["https://aistudio.google.com/docs/changelog"],
  },
  {
    id: "cloudflare-changelog",
    name: "Cloudflare changelog",
    group: "changelog",
    start: "https://developers.cloudflare.com/changelog/rss/index.xml",
    allow: ["https://developers.cloudflare.com/changelog/"],
  },
  // B. Company blogs
  {
    id: "anthropic-news",
    name: "Anthropic News",
    group: "company",
    start: "https://www.anthropic.com/news",
    allow: ["https://www.anthropic.com/news"],
  },
  {
    id: "openai-news",
    name: "OpenAI News",
    group: "company",
    start: "https://openai.com/news/rss.xml",
    allow: ["https://openai.com/news/", "https://openai.com/index/"],
  },
  {
    id: "google-ai-blog",
    name: "Google AI blog",
    group: "company",
    start: "https://blog.google/technology/ai/rss/",
    allow: ["https://blog.google/technology/", "https://blog.google/innovation-and-ai/", "https://blog.google/products/"],
  },
  {
    id: "cloudflare-blog-ai",
    name: "Cloudflare blog (AI posts)",
    group: "company",
    start: "https://blog.cloudflare.com/tag/ai/rss/",
    allow: ["https://blog.cloudflare.com/"],
  },
  {
    id: "anthropic-engineering-research",
    name: "Anthropic Engineering and Research",
    group: "company",
    // Both index pages link to posts under /research/; the /engineering entry lets the reader open its index page.
    start: "https://www.anthropic.com/engineering",
    alsoStart: ["https://www.anthropic.com/research"],
    allow: ["https://www.anthropic.com/engineering", "https://www.anthropic.com/research"],
  },
  {
    id: "google-deepmind",
    name: "Google DeepMind blog",
    group: "company",
    start: "https://deepmind.google/blog/feed",
    allow: ["https://deepmind.google/blog/"],
  },
  {
    id: "meta-ai",
    name: "Meta AI blog",
    group: "company",
    start: "https://ai.meta.com/blog/",
    allow: ["https://ai.meta.com/blog/"],
  },
  {
    id: "xai-news",
    name: "xAI news (SpaceX Super Intelligence)",
    group: "company",
    start: "https://spacexsi.com/news",
    allow: ["https://spacexsi.com/news"],
  },
  {
    id: "mistral-news",
    name: "Mistral AI news",
    group: "company",
    start: "https://mistral.ai/news/rss",
    allow: ["https://mistral.ai/news/"],
  },
  // C. Industry news (trade press)
  {
    id: "consulting-deals",
    name: "Consulting.us: M&A in consulting",
    group: "trade_press",
    // Every consulting deal, not only AI ones. The report step picks what matters.
    start: "https://www.consulting.us/news/consulting/ma-in-consulting",
    allow: ["https://www.consulting.us/news/"],
  },
  {
    id: "consulting-ai",
    name: "Consultancy.uk: AI and GenAI",
    group: "trade_press",
    // UK and European consulting news about AI: firms' AI services, partnerships and research.
    start: "https://www.consultancy.uk/news/expertise/ai-genai",
    allow: ["https://www.consultancy.uk/news/"],
  },
  // D. Commentary
  {
    id: "simon-willison",
    name: "Simon Willison's Weblog",
    group: "commentary",
    start: "https://simonwillison.net/atom/everything/",
    allow: ["https://simonwillison.net/"],
  },
  {
    id: "latent-space",
    name: "Latent Space",
    group: "commentary",
    // Moved off www.latent.space. This feed is articles and podcasts without
    // the daily AI News briefing, which would crowd out everything else.
    start: "https://latent.space/feeds/no-ainews.xml",
    allow: ["https://latent.space/"],
  },
  {
    id: "interconnects",
    name: "Interconnects (Nathan Lambert)",
    group: "commentary",
    start: "https://www.interconnects.ai/feed",
    allow: ["https://www.interconnects.ai/"],
  },
  {
    id: "import-ai",
    name: "Import AI (Jack Clark)",
    group: "commentary",
    // Substack refused GitHub's servers (HTTP 403). The same issues are posted
    // on jack-clark.net, a WordPress site with the standard feed address.
    start: "https://jack-clark.net/feed/",
    allow: ["https://jack-clark.net/"],
    note: "Jack Clark co-founded Anthropic.",
  },
];

export type FetchCheck = { allowed: true; source: Source; url: string } | { allowed: false; reason: string };

/**
 * The pre-tool-use hook: runs before every fetch, and on every redirect.
 *
 * It refuses anything that is not plain https on the exact host and path
 * prefix of an allowlisted source. It fails closed: an address it cannot
 * parse is refused.
 */
export function checkFetch(address: unknown, sources: readonly Source[] = SOURCES): FetchCheck {
  if (typeof address !== "string" || address.length > 2048) return { allowed: false, reason: "not_an_address" };

  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { allowed: false, reason: "not_an_address" };
  }
  // No other schemes, ports or credentials: each is a way round a prefix check.
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return { allowed: false, reason: "not_plain_https" };
  }
  url.hash = "";
  const normal = url.toString();

  for (const source of sources) {
    for (const prefix of source.allow) {
      if (matchesPrefix(normal, prefix)) return { allowed: true, source, url: normal };
    }
  }
  return { allowed: false, reason: "not_on_allowlist" };
}

/**
 * A prefix match that respects path boundaries, so "https://example.com/news"
 * allows "/news" and "/news/item" but not "/newsletter-spam".
 */
function matchesPrefix(address: string, prefix: string): boolean {
  if (!address.startsWith(prefix)) return false;
  if (address.length === prefix.length || prefix.endsWith("/")) return true;
  const next = address[prefix.length];
  return next === "/" || next === "?";
}
