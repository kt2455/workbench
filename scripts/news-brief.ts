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
 * the last seven.
 *
 * Build and run: npm run news-brief:build && node dist/news-brief.mjs
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderBrief } from "../src/news/render";
import { parseWindow, runBrief, summarise, type BriefRun } from "../src/news/run";
import { NEWS_AGENT_SETTINGS } from "../src/news/settings";
import { callAgentTurn, callTool } from "../src/provider";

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

let run: BriefRun;
try {
  run = await runBrief({
    turnCaller: (request) => callAgentTurn(key, request),
    toolCaller: (request) => callTool(key, request),
    settings: NEWS_AGENT_SETTINGS,
    window: parsed.window,
  });
} catch {
  // One fixed line, so the log stays numbers only. The error is not printed.
  console.error("The run stopped with an unexpected error. Nothing was saved.");
  process.exit(1);
}

const outDir = process.env.OUT_DIR ?? "brief-output";
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
// The readable brief. The news-brief job saves it in that private repository.
writeFileSync(join(outDir, "brief.md"), renderBrief(run, { runDate: new Date().toISOString().slice(0, 10) }));

const summary = summarise(run);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## News brief run\n\n\`\`\`\n${summary}\n\`\`\`\n`);
}

// A run that stopped early still writes its results, but the job shows as failed.
if (run.agent.outcome !== "finished") process.exit(2);
