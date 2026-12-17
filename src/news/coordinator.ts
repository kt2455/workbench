/**
 * The coordinator for the weekly AI news brief (CCA-21): it splits the
 * research among readers, one per kind of source, runs them at the same
 * time, checks that every source was opened, and joins what they read.
 *
 * Analogy: an editor with four reporters. Each covers one beat (changelogs,
 * company blogs, trade press, commentary) and gets only that beat's list, so
 * two never chase the same story. They go out at the same time, each with
 * their own expense budget, so one busy beat cannot use up the others'. When
 * they are back, the editor checks the list: any source nobody opened gets
 * one more reporter, paid from what the others did not spend.
 *
 * Each reader is the existing research loop (src/news/agent.ts) given only
 * its group's sources. The allowlist hook then refuses anything outside them,
 * so the split is enforced in code, not just asked for in a prompt. A reader
 * starts with no memory of the others: its task message lists its sources and
 * the window, and that is all it knows.
 *
 * The coordinator is plain code, not a model (Kyle's choice, 2026-12-09): the
 * source list is fixed, so splitting it needs no judgment. In an Agent SDK
 * coordinator the same shape is a model with the Task tool (named Agent in
 * newer Claude Code) in its allowedTools, starting every subagent in one
 * response so they run in parallel.
 */

import { runAgent, MAX_FETCHES, type RunOptions, type RunOutcome, type RunReport } from "./agent";
import type { SourceGroup, Source } from "./sources";

/** The order readers are listed and their pages joined in, so a run never depends on which reader finished first. */
export const GROUP_ORDER: readonly SourceGroup[] = ["changelog", "company", "trade_press", "commentary"];

export interface ReaderResult {
  /** The group's name, or "follow_up" for the reader sent after sources nobody opened. */
  name: SourceGroup | "follow_up";
  sourceIds: string[];
  budgetUsd: number;
  /** Its share of the run's page and call limits. */
  maxFetches: number;
  maxCalls: number;
  /** The outcome the run counts. See noteSkipped. */
  outcome: RunOutcome;
  /**
   * True when the reader stopped at its budget after opening at least one page from each of its sources. It
   * then counts as finished (Kyle's choice, 2026-12-09): no source is a gap, though it may not have followed
   * every link it meant to, and it skipped its closing note, which is where it would flag a page that tried to
   * give it instructions. The summary and the brief say so.
   */
  noteSkipped: boolean;
  modelCalls: number;
  spentUsd: number;
  pagesRead: number;
  /** The reader's own final note, when it finished. */
  finalNote: string | null;
}

/** Worst first: the run's outcome is the worst any reader had. */
const OUTCOME_RANK: readonly RunOutcome[] = [
  "provider_unavailable",
  "refused",
  "stopped_other",
  "reply_cut_off",
  "stopped_at_call_cap",
  "stopped_at_spend_cap",
  "finished",
];

export interface CoordinatorOptions extends Omit<RunOptions, "sources" | "maxFetches"> {
  sources: readonly Source[];
  /** Told about each reader as it finishes, so its result can be saved (the crash-recovery manifest). */
  onReader?: (reader: ReaderResult, report: RunReport) => void;
}

/** Shares `total` in proportion to `weights`, rounded down to the cent so the shares never add up to more. */
function share(total: number, weight: number, sum: number): number {
  return Math.floor((total * weight * 100) / sum) / 100;
}

/**
 * Each reader's budget: shared by number of sources, but no reader gets less than `minUsd` (Kyle's choice,
 * 2026-12-10). A reader with few sources still needs a second call to open the articles its index pages
 * list, and the worst case booked before that call does not shrink with the number of sources. The top-up
 * comes out of the other readers' shares, by their number of sources, so the shares never add up to more
 * than the whole. If the whole cannot give every reader the minimum, it is shared by sources alone.
 */
export function readerBudgets(total: number, counts: readonly number[], minUsd: number): number[] {
  const n = counts.reduce((sum, c) => sum + c, 0);
  const plain = counts.map((c) => share(total, c, n));
  if (minUsd <= 0 || minUsd * counts.length > total) return plain;
  const floored = new Set<number>();
  for (;;) {
    const rest = total - minUsd * floored.size;
    const others = counts.reduce((sum, c, i) => (floored.has(i) ? sum : sum + c), 0);
    const budgets = counts.map((c, i) => (floored.has(i) ? minUsd : share(rest, c, others)));
    const low = budgets.findIndex((b, i) => !floored.has(i) && b < minUsd);
    if (low === -1) return budgets;
    floored.add(low);
  }
}

export async function runReaders(options: CoordinatorOptions): Promise<{ report: RunReport; readers: ReaderResult[] }> {
  const { settings, sources } = options;
  const budget = settings.runSpendCapUsd;
  const groups = GROUP_ORDER.map((group) => ({ group, sources: sources.filter((s) => s.group === group) })).filter(
    (g) => g.sources.length > 0,
  );

  const runOne = async (name: ReaderResult["name"], groupSources: readonly Source[], budgetUsd: number, maxFetches: number, maxCalls: number) => {
    const report = await runAgent({
      ...options,
      sources: groupSources,
      maxFetches,
      settings: { ...settings, runSpendCapUsd: budgetUsd, maxModelCalls: maxCalls },
    });
    const opened = new Set(report.pages.map((p) => p.sourceId));
    const noteSkipped = report.outcome === "stopped_at_spend_cap" && groupSources.every((s) => opened.has(s.id));
    const reader: ReaderResult = {
      name,
      sourceIds: groupSources.map((s) => s.id),
      budgetUsd,
      maxFetches,
      maxCalls,
      outcome: noteSkipped ? "finished" : report.outcome,
      noteSkipped,
      modelCalls: report.modelCalls,
      spentUsd: report.spentUsd,
      pagesRead: report.pages.length,
      finalNote: report.finalNote,
    };
    options.onReader?.(reader, report);
    return { reader, report };
  };

  // Every reader starts now and they run at the same time. Budget, pages and calls are shared by number of
  // sources, rounded down, so the shares never add up to more than the whole; the budget has a minimum per
  // reader (readerBudgets).
  const n = sources.length;
  const budgets = readerBudgets(budget, groups.map((g) => g.sources.length), settings.minReaderShareUsd);
  const first = await Promise.all(
    groups.map((g, i) =>
      runOne(
        g.group,
        g.sources,
        budgets[i],
        Math.max(1, Math.floor((MAX_FETCHES * g.sources.length) / n)),
        Math.max(1, Math.floor((settings.maxModelCalls * g.sources.length) / n)),
      ),
    ),
  );

  // Coverage: a source no reader opened gets one follow-up reader, paid from what is left. Not when the
  // provider was down or refused (a second reader would meet the same), and not for a source whose fetch
  // already failed twice (it is on the gaps list; fetching it again would only repeat that).
  const results = [...first];
  const opened = new Set(first.flatMap((r) => r.report.pages.map((p) => p.sourceId)));
  const failed = new Set(first.flatMap((r) => r.report.failures.map((f) => f.sourceId)));
  const missed = sources.filter((s) => !opened.has(s.id) && !failed.has(s.id));
  const blocked = first.some((r) => r.report.outcome === "provider_unavailable" || r.report.outcome === "refused");
  const spent = first.reduce((sum, r) => sum + r.report.spentUsd, 0);
  const left = Math.floor((budget - spent) * 100) / 100;
  const pagesLeft = MAX_FETCHES - first.reduce((sum, r) => sum + r.report.pages.length + r.report.failures.length, 0);
  const callsLeft = settings.maxModelCalls - first.reduce((sum, r) => sum + r.report.modelCalls, 0);
  if (missed.length > 0 && !blocked && left > 0 && pagesLeft > 0 && callsLeft > 0) {
    results.push(
      await runOne("follow_up", missed, left, Math.min(pagesLeft, missed.length * 4), Math.min(callsLeft, missed.length * 2)),
    );
  }

  // Joined in a fixed order: the groups as listed, then the follow-up.
  // The run's outcome is the worst any reader counted, so a reader that only skipped its closing note does not
  // turn the job red.
  const reports = results.map((r) => r.report);
  const outcome = results.reduce<RunOutcome>(
    (worst, r) => (OUTCOME_RANK.indexOf(r.reader.outcome) < OUTCOME_RANK.indexOf(worst) ? r.reader.outcome : worst),
    "finished",
  );
  const notes = results.flatMap((r) =>
    r.report.finalNote
      ? [`[${r.reader.name}] ${r.report.finalNote}`]
      : r.reader.noteSkipped
        ? [
            `[${r.reader.name}] No closing note: this reader's budget ran out after it had opened all its sources, so it did not report on them. The check in code still scanned every page it read for instructions aimed at AI.`,
          ]
        : [],
  );
  const report: RunReport = {
    outcome,
    modelCalls: reports.reduce((sum, r) => sum + r.modelCalls, 0),
    spentUsd: Math.round(reports.reduce((sum, r) => sum + r.spentUsd, 0) * 1_000_000) / 1_000_000,
    finalNote: notes.length > 0 ? notes.join("\n\n") : null,
    pages: reports.flatMap((r) => r.pages),
    failures: reports.flatMap((r) => r.failures),
    blocked: reports.flatMap((r) => r.blocked),
    datesNormalised: reports.reduce((sum, r) => sum + r.datesNormalised, 0),
    flagged: reports.flatMap((r) => r.flagged),
  };
  return { report, readers: results.map((r) => r.reader) };
}
