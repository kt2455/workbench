/**
 * The post-tool-use hook for dates (CCA-15, exam topic 1.5).
 *
 * Sources write dates in many ways: "Nov 3, 2026" in a changelog, "Tue, 03
 * Nov 2026 10:00:00 GMT" in a feed, "2026-11-03T09:00:00Z" in a page's
 * metadata, a Unix timestamp in JSON. This runs on every fetched page before
 * the model sees it and rewrites each full date it recognises as YYYY-MM-DD.
 *
 * Why in code and not in the prompt: the model would convert most dates
 * correctly most of the time. Code converts every one it recognises, the same
 * way, every time, and leaves alone anything it cannot read for certain.
 *
 * Left alone on purpose:
 * - dates with no year ("Nov 3"): the year would be a guess
 * - all-number dates such as 03/11/2026: is that 3 November or 11 March?
 * - a bare 10-digit number, unless a key such as "timestamp" or "date" names
 *   it: it could be an ID
 */

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
const WEEKDAY = "(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s+)?";

/** Unix timestamps from 2015 to 2040 only: well outside that is more likely an ID. */
const UNIX_MIN = 1_420_070_400;
const UNIX_MAX = 2_208_988_800;

function iso(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

const monthNumber = (name: string) => MONTHS[name.toLowerCase().replace(".", "")];

/** Rewrites every full date it recognises in `text` as YYYY-MM-DD, and counts them. */
export function normaliseDates(text: string): { text: string; changed: number } {
  let changed = 0;
  const swap = (original: string, replacement: string | null) => {
    if (replacement === null) return original;
    if (replacement !== original) changed += 1;
    return replacement;
  };

  let out = text;

  // 2026-11-03T09:30:00Z, 2026-11-03T09:30:00.000+02:00 → 2026-11-03
  out = out.replace(/\b(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, (m, y, mo, d) =>
    swap(m, iso(Number(y), Number(mo), Number(d))),
  );

  // Tue, 03 Nov 2026 10:00:00 GMT / 3 November 2026
  out = out.replace(
    new RegExp(`\\b${WEEKDAY}(\\d{1,2})\\s+${MONTH},?\\s+(\\d{4})(?:\\s+\\d{2}:\\d{2}(?::\\d{2})?(?:\\s+(?:GMT|UTC|Z|[+-]\\d{4}))?)?`, "gi"),
    (m, d, mo, y) => swap(m, iso(Number(y), monthNumber(mo), Number(d))),
  );

  // Tuesday, November 3, 2026 / Nov. 3, 2026 / Nov 3rd 2026
  out = out.replace(
    new RegExp(`\\b${WEEKDAY}${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "gi"),
    (m, mo, d, y) => swap(m, iso(Number(y), monthNumber(mo), Number(d))),
  );

  // "timestamp": 1762128000, published=1762128000
  out = out.replace(
    /(\b(?:timestamp|time|date|created|updated|published|modified)[\w]*["']?\s*[:=]\s*["']?)(\d{10})\b/gi,
    (m, key, seconds) => {
      const value = Number(seconds);
      if (value < UNIX_MIN || value > UNIX_MAX) return m;
      changed += 1;
      return `${key}${new Date(value * 1000).toISOString().slice(0, 10)}`;
    },
  );

  return { text: out, changed };
}
