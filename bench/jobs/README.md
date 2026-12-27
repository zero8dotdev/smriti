# Real coding jobs, with and without Smriti

Each job is a real merged change from a public repository. The agent gets the
repository as it was just before the change plus a description of what is
wanted. It is scored by the change's own tests, which it never sees.

## Rules

- **Same model, two arms.** `off` gets the task alone. `on` gets the task plus
  what Smriti gives. Nothing else differs.
- **Learn from the past only.** Each repository has `history` jobs (older) and
  `test` jobs (newer). Lessons come from sessions on `history` jobs alone.
- **Dev and held-out repositories never mix.** Builders may open dev jobs. A
  separate checker owns the held-out ones and reports pass or fail only.
- **Full cost.** Cost per finished job includes writing the lessons.
- **Every run counts.** Crashed or confused runs are failures, not re-rolls. A
  job is dropped only if its environment is broken, for all arms at once.

## A job

`<jobs>/<repo>/<job>/job.json`:

```json
{
  "id": "owner__repo-<short sha>",
  "repo": "https://github.com/owner/repo",
  "base": "<parent commit>",
  "fix": "<merged commit>",
  "merged": "2026-11-20",
  "role": "history | test",
  "task": "What the agent is told. Behaviour wanted, never the fix.",
  "testFiles": ["tests/test_x.py"],
  "setup": "commands that prepare the environment, run once",
  "run": "command that runs the tests; {tests} is replaced",
  "failToPass": ["test ids that fail on base and pass on fix"],
  "passToPass": ["test ids that pass on both"]
}
```

`task` names every new function, option or message the hidden tests rely on, so
a job tests skill and not guessing. It never says which file or line to change.

## Commands

```bash
bun bench/jobs/run.ts check   <job dir>              # base fails, fix passes, twice
bun bench/jobs/run.ts prepare <job dir> <work dir>   # clean checkout, no later history
bun bench/jobs/run.ts score   <job dir> <work dir>   # {"pass": true|false}
bun bench/jobs/run.ts cost    <transcript.jsonl>...  # tokens and dollars
```
