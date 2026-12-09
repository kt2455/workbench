/**
 * Runs the news brief prototype once (CCA-12). Started by hand from the
 * "Run the news brief" job in the private kt2455/news-brief repository, never
 * on a schedule.
 *
 * Reads the API key from the NEWS_AGENT_API_KEY environment variable, which
 * the job fills from a GitHub secret that Kyle entered. The key is never
 * printed. Writes the full results to OUT_DIR/run.json, a readable brief to
 * OUT_DIR/brief.md (src/news/render.ts), and prints a summary with numbers
 * only. The results file includes the text of every page read
 * (public news from allowlisted sources), so it must stay in the private
 * repository's job results and never be printed or committed here.
 *
 * Optional: WINDOW_FROM and WINDOW_TO (YYYY-MM-DD) to cover other days than
 * the last seven. INTERESTS_FILE: a text file of what Kyle wants the front
 * page to favour, kept in the private news-brief repository; without it, the
 * front page uses a general reader.
 *
 * With batches on (src/news/settings.ts), the job can wait for the batch
 * service until `batchStopAfterMinutes` after the start, so its time limit in
 * the news-brief repository must allow for that.
 *
 * Build and run: npm run news-brief:build && node dist/news-brief.mjs
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderBrief } from "../src/news/render";
import { parseWindow, runBrief, summarise, type BriefRun } from "../src/news/run";
import { NEWS_AGENT_SETTINGS } from "../src/news/settings";
import { batchToolCaller, callAgentTurn, callModel, callTool, type BatchStats, type ToolCaller } from "../src/provider";

const key = process.env.NEWS_AGENT_API_KEY ?? "";
if (key === "") {
  console.error("NEWS_AGENT_API_KEY is not set. Add it as a secret in the news-brief repository.");
  process.exit(1);
}

const parsed = parseWindow(process.env.WINDOW_FROM ?? "", process.env.WINDOW_TO ?? "", new Date());
if (!parsed.ok) {
  console.error("WINDOW_FROM and WINDOW_TO must both be blank, or both YYYY-MM-DD dates with FROM on or before TO.");
  process.exit(1);
}

const interestsFile = process.env.INTERESTS_FILE ?? "";
const interests = interestsFile !== "" && existsSync(interestsFile) ? readFileSync(interestsFile, "utf8").trim() : "";
if (interestsFile !== "" && interests === "") console.log("The interests file was not found or is empty; the front page uses a general reader.");

// Extraction and verification go through the batch service at half price when the settings say so (CCA-20).
const settings = NEWS_AGENT_SETTINGS;
let toolCaller: ToolCaller = (request) => callTool(key, request);
let batchStats: BatchStats | null = null;
if (settings.useBatches) {
  const batches = batchToolCaller(key, {
    pollMs: settings.batchPollSeconds * 1000,
    maxWaitMs: settings.batchMaxWaitMinutes * 60_000,
    stopAfterMs: settings.batchStopAfterMinutes * 60_000,
  });
  toolCaller = batches.caller;
  batchStats = batches.stats;
}

const outDir = process.env.OUT_DIR ?? "brief-output";
mkdirSync(join(outDir, "readers"), { recursive: true });

let run: BriefRun;
try {
  run = await runBrief({
    turnCaller: (request) => callAgentTurn(key, request),
    toolCaller,
    modelCaller: (request) => callModel(key, request),
    interests,
    // The crash-recovery manifest (CCA-21): each reader's result is saved as soon as it finishes, so a run that
    // stops later still leaves what was read. Page text, like run.json, so it stays in the private job results.
    onReader: (reader, report) => {
      writeFileSync(join(outDir, "readers", `${reader.name}.json`), `${JSON.stringify({ reader, report }, null, 2)}\n`);
    },
    settings,
    window: parsed.window,
  });
} catch {
  // One fixed line, so the log stays numbers only. The error is not printed.
  console.error("The run stopped with an unexpected error. Readers that finished are saved in readers/; nothing else was.");
  process.exit(1);
}

writeFileSync(join(outDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
// The readable brief. The news-brief job saves it in that private repository.
writeFileSync(join(outDir, "brief.md"), renderBrief(run, { runDate: new Date().toISOString().slice(0, 10) }));

const batchLine = batchStats
  ? `Batches: ${batchStats.batches} sent, ${batchStats.requests} requests, ${batchStats.answered} answered, ${batchStats.notAnswered} not answered (${batchStats.maybeCharged} possibly charged); waited ${Math.round(batchStats.waitedMs / 60_000)} min`
  : "Batches: off";
const summary = `${summarise(run)}\n${batchLine}`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## News brief run\n\n\`\`\`\n${summary}\n\`\`\`\n`);
}

// A run that stopped early still writes its results, but the job shows as failed.
if (run.agent.outcome !== "finished") process.exit(2);
