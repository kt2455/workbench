# Connecting the MCP server to Claude Code

The server lives at `https://api.kyletebo.com/mcp` once it is deployed. It offers one
tool, `find_rhythm_tells`, and one resource, `tells://catalog`. No sign-in and no key:
the tool calls no AI model, so it costs nothing to run (see `docs/mcp-server-design.md`).

Checked against the Claude Code documentation on 2026-12-04
(https://code.claude.com/docs/en/mcp). That page changes often, so check it again
before relying on the details below.

## Two places a server can be listed

Think of it like a shared office cupboard and your own desk drawer.

| Where | Who gets it | File | Command |
|---|---|---|---|
| Project scope (the cupboard) | Everyone who opens this project | `.mcp.json` in the project folder, committed to git | `claude mcp add --scope project ...` |
| User scope (your drawer) | Only you, in every project | `~/.claude.json` in your home folder, never committed | `claude mcp add --scope user ...` |

There is also local scope, the default: only you, only this project, also stored in
`~/.claude.json`.

Use project scope for tools the whole team should share. Use user scope for tools that
are personal to you, or that need your own credentials.

### Your own setup (step 4.5)

For two weeks of daily use across all your writing, user scope is the right fit:

```bash
claude mcp add --transport http --scope user workbench https://api.kyletebo.com/mcp
```

Then, inside Claude Code, type `/mcp`. The server should show as connected.

### A shared project setup

A project's `.mcp.json` for the same server would read:

```json
{
  "mcpServers": {
    "workbench": {
      "type": "http",
      "url": "https://api.kyletebo.com/mcp"
    }
  }
}
```

Claude Code asks each person to approve a project's servers the first time.

## Tokens never go in the file

This server needs no token. If one ever does (for example the model-backed tools of
step 4.11, behind a sign-in), the file names an environment variable and never holds
the value:

```json
"headers": { "Authorization": "Bearer ${WORKBENCH_TOKEN}" }
```

Claude Code fills in `${WORKBENCH_TOKEN}` from your environment when it starts. The
file can then be committed safely, and each person supplies their own token. This is
hard rule 1 applied to client settings.

## Exercise: does Claude pick the tool?

The description is the only thing Claude reads to decide whether to use the tool. Try
requests where it might reach for something else instead:

1. Open a project with a few markdown drafts in it and ask: "Check my draft in
   `post.md` for the short punchy sentence thing before I publish." Claude might use
   Grep or just read the file itself. Did it call `find_rhythm_tells`?
2. Ask: "Was this email written by AI?" with someone else's email pasted in. The
   description says not to use the tool for this. Did Claude hold back?
3. Ask about a tell the rules do not check, such as an engagement hook. Did Claude
   read `tells://catalog` instead? (You can also attach it yourself: type `@` and pick
   the catalog from the list.)

When Claude picks wrong, the fix goes in the description (`TOOL_DESCRIPTION` in
`src/mcp.ts`, and `docs/mcp-server-design.md`), not in the code. Note what you
changed and why: it is exam material (domain 2).

## What the replies look like

A successful check, with findings or without, has `isError` false:

```json
{ "patternsChecked": ["staccato", "contrast_turn", "signpost"], "findings": [] }
```

An empty `findings` list is a real answer: the three patterns were checked and none was
found. A failure has `isError` true and says what kind of failure it is:

| Situation | `error` | `errorCategory` | `isRetryable` |
|---|---|---|---|
| Draft over the limit (8,000 characters, `MAX_DRAFT_CHARS`) | `text_too_long` | `validation` | false: shorten it |
| Empty, missing or non-text `text`, or extra fields | `invalid_input` | `validation` | false |
| More than 10 checks a minute | `rate_limited` | `transient` | true, after `retryAfterSeconds` |
| The checker's own safety checks cannot run | `service_unavailable` | `transient` | true |

Two limits apply before the tool runs at all: 60 requests a minute to `/mcp` for each
visitor (a plain HTTP 429), and a cap on the request's total size (HTTP 413).
