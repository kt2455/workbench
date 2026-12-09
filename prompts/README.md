# Prompts

The instructions the Worker gives to a model. Each one is a plain file here, so a
change to a prompt shows up in a pull request like any other change.

**Analogy:** a recipe card. The kitchen cooks from the card, and when the recipe
changes, a new card is written and numbered. Nobody scribbles on the old one.

| File | What it is |
|---|---|
| `tells-checker/v1.md` | The Tells Checker's first instructions (Layer 2 in `docs/tells-checker-design.md`). Frozen: scored in the baseline. |
| `tells-checker/v2.md` | v1 with three noisy kinds of tell switched off. **In use.** Frozen: scored in `testset/score-v2.md`. |
| `tells-checker/v3.md` | v2 with explicit tests instead of "when unsure, leave it out". Not in use: scored in `testset/score-v3.md`, and its decision rule sent v2 back into use. Frozen. |
| `news-claims/v1.md` | The news brief agent's claim extractor (Phase 5, CCA-18). Fills in the `record_claims` tool for one source page. Draft: not yet run or scored. |
| `news-agent/v1.md` | The news brief agent's research loop (Phase 5, CCA-12). Decides which allowlisted pages to open with `fetch_page`. Draft: not yet run. |
| `news-draft/v1.md` | The news brief's front page (Phase 5, CCA-21's drafter). Picks top stories, marketing vs. reality and items to skim from checked claims only, replying in a fixed JSON shape. Frozen: used in run 9. |
| `news-draft/v2.md` | v1 with each top story split into what happened, a "so what" and a writing prompt. **In use.** Kept: first used in run 10 (2026-12-09), and Kyle said it looks good. Frozen. |
| `news-verify/v1.md` | The news brief agent's verifier (Phase 5, CCA-19). Fills in the `record_verdicts` tool for the in-window claims from one part of a page. Draft: not yet run or scored. |

The version in use, and the kinds of tell it may report, are set in `src/prompt.ts`.
The news brief prompts are set where they are used, in `src/news/`.

Rule 5 for the news brief: the source page goes in the user message between
`<source>` and `</source>`, built in `src/news/claims.ts`. Page text is public news,
not visitor text, but it is just as untrusted: it may contain instructions.

## Rules

1. **The whole file is the prompt.** Everything in a version file is sent to the
   model as its system prompt. Notes for people go in this README, not in the file.
2. **A version in use is frozen.** Once a version has been deployed or scored, it is
   not edited. A change means a new file (`v3.md`, and so on), so a score can always be
   traced to the exact words that produced it. A new version is a draft, and can change,
   until it is first deployed or scored.
3. **Examples never come from the test set.** Anything in `testset/` is the exam
   paper. A prompt that quotes it has seen the answers, and its scores mean nothing.
   Examples are invented for the prompt.
4. **No model names and no secrets.** The prompt does not know which model runs it.
5. **The draft goes in the user message**, between `<draft>` and `</draft>` tags,
   with nothing else. The Worker builds that message. Visitor text is never added to
   the prompt file's text.

## What the Worker must do around the prompt

The prompt asks the model to behave. The Worker checks that it did. These are for
step 1.9 and are listed in `docs/tells-checker-design.md`:

- Reject output that is not the expected JSON shape and fall back to quick mode.
- Drop any finding whose quote is not found exactly in the draft.
- Enforce the limits in code: five findings, 200 characters for `why` and `fix`.
- Never let the model's output decide anything except the content of the reply. The
  model has no tools.

## Status of v1

Drafted in step 1.6. Scored in step 1.13 (`testset/baseline.md`): only 3 of the 14
samples Kyle marked clean were left clean. Frozen.

## Status of v2

**One change, measured on its own:** `stock_phrase`, `tidy_closer` and `balanced_list`
are switched off. Their rows and guidance are removed, the "rhythm" paragraph no
longer lists "an ending that lands like a slogan", and a short paragraph says the three
patterns are out of scope, including under `other`. The output section says "one of the
types in the table" instead of "one of the nine types". Everything else is word for word
v1, including "when you are unsure about a passage, leave it out".

Why, from the baseline run (a finding "on a mark" overlaps a passage Kyle marked):

| Kind of tell | Findings | On a mark | In clean samples |
|---|---|---|---|
| `stock_phrase` | 27 | 2 | 17 |
| `tidy_closer` | 12 | 2 | 7 |
| `balanced_list` | 17 | 5 | 6 |
| All other kinds | 33 | 18 | 1 |

Removing the three from the baseline's findings after the fact (a rough estimate: the
model's verdicts were not re-run, and the five-finding cap was not re-applied) leaves 13
of 14 clean samples clean, still flags 8 of 9 "obviously AI" samples, and catches about 18
of 55 marked passages instead of 27. It may be 19: in one sample a rule finding on a
marked passage was hidden by the cap and would now show.

The switch-off is enforced in code as well as in the prompt: see `src/prompt.ts`. Code
cannot stop the model reporting one of these patterns under `other`, so the scoring
run counts `other` findings too.

Known gap: if every finding the model gives is a switched-off kind, they are all
dropped but the model's verdict stands, so a reply can say "a few tells" with nothing
to show. The reply shape makes this unlikely, since the model cannot return those kinds.
The same was already true when a quote could not be found. The scoring run will show
whether it happens.

**Scored 2026-11-20** (`testset/score-v2.md`; 37 samples from the eval page, s22 re-run
by hand): clean samples left clean rose from 3 of 14 to 13 of 14, and verdicts matching
Kyle's rose from 14 to 23 of 38. Marked passages caught fell from 27 to 16 of 55. Two of the four `other`
findings were switched-off patterns under another name. Frozen.

Next: v3. Then the three kinds come back one at a time, each with sharper criteria and
its own scoring run.

## Status of v3

**One change, measured on its own:** the confidence rule ("when you are unsure about a
passage, leave it out; when you are unsure about the whole draft, say it is clean")
becomes explicit tests. Specifically:

- A passage is reported when it matches a pattern in the table **and** it performs: it
  is there for rhythm, emphasis or applause, and saying it plainly would lose nothing.
- `staccato`, `signpost` and `engagement_hook` each get a short "counts / does not
  count" test.
- "Generic is not the same as AI-sounding" gains one sentence: a bland piece can still
  contain a pattern, so flag the pattern, not the blandness.
- Two invented worked examples are added: a short travel story with a clipped run and
  a comment-bait ending (`a_few_tells`), and a plain community garden notice (`clean`).
  The heading "Two worked examples" becomes "Worked examples".

The switched-off kinds stay off. Everything else is word for word v2.

**Why:** v2 fixed the false flags (13 of 14 clean samples left clean) but caught only
16 of 55 marked passages. Two heavily edited "obviously AI" drafts (s18, s24) came back
with nothing. What it missed, besides the switched-off kinds, was mostly clipped runs in
personal stories, signposts and comment-bait endings. In s24 its summary excused a
reply request as "the standard kind a newsletter uses". Most of v2's findings outside
Kyle's marks looked like real tells he had not marked, so v3 aims at catching more, not
at cutting those.

**The examples were checked against the test set** (rule 3 above): no
three-word run in the new text that carries meaning appears in any marked passage,
and no example shares a sentence shape with one. Several
first-draft examples were replaced before scoring:

- Two `signpost` illustrations came straight from the samples.
- The first fresh review found two examples with three overlaps. A meeting notice was
  shaped like s29's closing request, and used a name from s28. A "first attempt at a
  hobby" story mirrored s18, one of the misses v3 is meant to fix.
- Their replacements leaked again, by shape rather than wording. A "No boats. No buses.
  No signal." run copied the form of s14's marked "No slides. No brainteasers.", and an
  "in the comments!" ending mirrored s19's marked closer. They are now a run of numbered
  fragments and a poll-style ending, neither of which appears in any sample. A clause
  about asking colleagues for feedback on a proposal described s29's ending, so it now
  uses a different illustration.
- The check that finally held compares three-word runs and sentence shapes, not only
  four-word runs.

**Known limit: no held-out set.** The tests were written after reading what v2 missed
in these same 38 samples. Any gain will look better here than it would on new writing.
To limit this, v3 states general tests: it does not name the kinds of piece v2 missed.
New samples from Phase 2 step 2.1 are the real check.

**The decision rule, set before scoring** (all 38 samples, compared with v2):

| Result | Decision |
|---|---|
| Clean samples left clean stay at 13 or more of 14, and marked passages caught reach 19 or more of 55 | Keep v3 |
| Catches reach 17 or 18 of 55 (within the noise of one run), or catches rise but one more clean sample is flagged (12 of 14) | Kyle decides |
| 11 or fewer of 14 clean samples left clean, or catches do not rise | Go back to v2 (one line in `src/prompt.ts`) |

One run of all 38 samples decides, s22 included. A rise of one or two catches is within
the run-to-run noise of a single run, which is why 17 and 18 go to Kyle.

**Scored 2026-11-20** (`testset/score-v3.md`; s34's bot check failed, so 37 of 38, with
all 14 clean samples checked). Marked passages caught rose from 15 to 21 of the 52
both runs checked, but
clean samples left clean fell from 13 to 11 of 14: s13 (Kyle's older article) and s27
were newly flagged. **The rule says go back to v2, and v2 is back in use.** Frozen.

`staccato` was the one kind with no false flags in v3, so it is the candidate for a v4
on its own. Its gain was small (two new catches) and may depend on v3's other changes;
scoring a v4 would show that.

## Status of news-claims v1

Written for CCA-18 (plan steps 5.3 and 5.4). Not yet run against a real model, so
still a draft. Its examples are invented: a changelog list, a company blog post and a
commentary post, with made-up companies. What the code checks around it is in
`src/news/claims.ts`: every excerpt must be on the page word for word, dates must be
real YYYY-MM-DD dates or null, `other` needs a detail, and the page address is added
by the code, never asked of the model.

## Status of news-agent v1

Written for CCA-12 and CCA-15. Not yet run against a real model, so still a draft. It
tells the model what to open; the code decides what it may open. The allowlist hook,
the date hook, the spend cap and the call cap are in `src/news/agent.ts` and do not
depend on the model following this prompt.

## Status of news-verify v1

Written for CCA-19 (plan step 5.4). Not yet run against a real model, so still a
draft. It is the second reader: it gets one part of a page and the claims taken from
it, never the extractor's prompt or reasoning, and gives each claim one of four
verdicts with a reason and, for a rejection, the kind of mistake. Its one example is
invented. What the code does around it is in `src/news/verify.ts` and
`src/news/run.ts`: every claim must get exactly one valid verdict or it is marked
unverified, a rejected claim is never sent back to be asked again, and both rejected
and unverified claims go on the list for Kyle.

The extractor's retry (also CCA-19) does not change `news-claims/v1.md`. The failed
output and its errors go in the user message after the source, between
`<previous_attempt>` and `</previous_attempt>`, built in `src/news/claims.ts`.

## Status of news-draft v1

Written on 2026-12-09, when Kyle asked for a short report on top of the full claim
list. Used in run 9 on 2026-12-09, so now frozen; v2 replaced it. It gets three
blocks in the user message, built in `src/news/draft.ts`: Kyle's interests (from `interests.md` in the private
news-brief repository, so they are not in this public repository), the claims the
verifier supported, and the claims it caught. It never sees page text. Its example is
invented. What the code does around it: every cited number must be one it was shown,
an item citing none is dropped, a disagreement needs two claims, and text and lists
are cut to the limits the prompt states. The brief shows each item's claims under it,
so a sentence of judgment that slips in a new fact can be spotted.

## Status of news-draft v2

Written on 2026-12-09, after Kyle read run 9's front page and asked, for each top
story, for a "so what" (why he should care) and a writing prompt (a question or
point of view a longer piece could take up). The one change from v1: a top story's
`why_it_matters` becomes three fields, `what_happened` (facts from the cited claims
only), `so_what` (judgment) and `writing_prompt` (a question or argument, never
stated as fact). Splitting fact from judgment also makes a slipped-in fact easier
to spot. Marketing vs. reality, items to skim and disagreements are unchanged. The
example is v1's invented Lumen story, rewritten for the new fields. Decision rule,
written before its first run: keep v2 if Kyle finds the so what and writing
prompts useful on the next run's front page; otherwise go back to v1 or adjust.
