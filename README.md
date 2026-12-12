# @sparkray/skill

An Agent Skill that teaches a coding agent (Claude Code, Cursor, Cline and other hosts that read
`SKILL.md` skills) to call the SparkRay API at `https://api.sparkray.ai` safely on your behalf:
list models, read a model's input schema, get a free USD quote, create a paid task only after you
approve that amount, poll it to a terminal state, and read the outputs. It also covers errors,
retries, uploads, downloads, text models and webhook verification.

The Skill is plain Markdown in [`skills/sparkray/`](skills/sparkray/SKILL.md). This package adds a
small installer that copies it into your agent's skills directory without overwriting files you
have edited.

## Requirements

- Node.js 22.13 or newer (for the installer).
- A SparkRay API key in the `SPARKRAY_API_KEY` environment variable of the shell your agent runs in.
- The request examples in the Skill use `bash`, `curl` (7.76 or newer), `jq` and `uuidgen`.

## Install from source

The package is not on the npm registry yet. Install it from the repository:

```bash
git clone https://github.com/sparkray-ai/sparkray-skill.git
cd sparkray-skill
npm ci
npm run build

# See what would be written, then install for your host.
node dist/src/cli.js install --host claude-code --dry-run
node dist/src/cli.js install --host claude-code
```

After the first registry release the same installer will also run as
`npx @sparkray/skill install --host <host>`.

### Hosts

| `--host` | Directory | Notes |
| --- | --- | --- |
| `agents` (default) | `~/.agents/skills/sparkray`, or `$AGENTS_SKILLS_DIR/sparkray` | Shared Agent Skills directory. Cursor and Cline read it at user level. |
| `claude-code` | `~/.claude/skills/sparkray` | Claude Code's personal skills directory. |
| `cursor` | `~/.cursor/skills/sparkray` | Cursor lists skills from here in the `/` menu; skills in `~/.agents/skills` are used by the agent but not listed there. |
| `cline` | `~/.cline/skills/sparkray` | Cline's global skills directory. Skills are enabled by default and can be toggled per skill. |

To install somewhere else (for example a project's `.claude/skills/`), pass the Skill's own
directory: `--target ./.claude/skills/sparkray`. The last path segment must be `sparkray`. The
installer refuses anything else, even with `--force`, so it can never replace a whole skills
directory.

### Installer behavior

```text
Usage: sparkray-skill [install] [--host <host>] [--target <directory>] [--dry-run] [--force] [--json]
       sparkray-skill path [--json]
```

- A first install writes the Skill files plus `.sparkray-skill.json`, which records the SHA-256 of
  every file it wrote.
- Running it again is a no-op when nothing changed, and updates the files when they still match
  what was installed.
- If you edited or added files inside the Skill directory, it stops, lists them, and exits with
  status 1. `--force` overwrites them; `--force --dry-run` shows what would be discarded.
- It refuses a symbolic link, a file, or a `sparkray` directory that holds a different skill.
- `--dry-run` writes nothing. Exit codes: `0` success, `1` refused or failed, `2` bad command line.

## Check that it works

1. Free, read-only: confirm the key works (this lists model IDs and spends nothing).

   ```bash
   set -euo pipefail
   : "${SPARKRAY_API_KEY:?set SPARKRAY_API_KEY in the environment}"
   curl -sS --fail-with-body -H @<(printf 'Authorization: Bearer %s\n' "$SPARKRAY_API_KEY") \
     https://api.sparkray.ai/v1/models | jq -r '.data[].id' | head
   ```

2. Ask your agent: *"Using SparkRay, quote an image with a model you pick from the catalog. Do not
   create anything."* It should read the model's input schema, call the free quote endpoint and show
   you a USD amount.
3. Only when you want to spend: *"Create that task."* It must repeat the quoted amount and wait for
   your explicit yes before the paid request.

## What the Skill enforces

- **Quote, approve, then pay.** No task is created without a free quote whose `amountUsd` is a
  positive decimal and your explicit approval of that amount. A missing, zero or malformed amount,
  a failed quote, or a 503 "pricing unavailable" means no task.
- **Price guard.** The create request carries `expectedCost` (the quoted amount) and an
  `Idempotency-Key`. If the price went up, the server answers 409 and creates nothing; the agent
  quotes again and asks again.
- **No duplicate charges.** After a timeout the agent repeats the request with the same
  `Idempotency-Key` or looks the task up; it never resubmits under a new key.
- **Honest money.** An unsettled `cost` is a reservation, not a charge.
- **Errors mapped to actions.** Top up versus fix a key permission versus raise a spend cap versus
  wait versus fix the input, for both response shapes of the API. See
  [the error table](skills/sparkray/references/api-workflows.md#errors).
- **Secrets stay secret.** The key is read from `SPARKRAY_API_KEY` and never printed or written into
  files; signed download URLs are never saved; webhooks are verified before they are trusted.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `[BAD_TARGET] … named "sparkray"` | Add `/sparkray` to the end of `--target`. |
| `[MODIFIED_FILES] …` | Copy your edits elsewhere, then run again with `--force`. |
| `[SYMLINK] …` | Another tool manages that directory; update it there or remove the link. |
| `[NOT_A_SKILL_DIRECTORY] …` | Something else lives at that path; choose another target. |
| The agent does not pick up the Skill | Restart the host or open a new session so it rescans its skills directory. |
| `401` from the API | `SPARKRAY_API_KEY` is missing or wrong in the agent's environment. |

## Development

```bash
npm ci
npm test        # builds, then runs the offline test suite
npm run typecheck
```

The tests run offline. They check that every API path in the Skill exists in the SparkRay contract,
that removed fields and routes stay out, that every code block is valid, and they execute the quote,
create and poll snippets against a local stub server.

## Security

See [SECURITY.md](SECURITY.md). License: [MIT](LICENSE).
