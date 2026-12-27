# Lessons

A lesson is one short fact about a project that an agent would otherwise get
wrong: a command that only works one way here, a second file that must change
too, a rule reviewers keep repeating. Smriti learns them from past sessions and
hands the right one to the next agent.

## Turn it on

```bash
smriti hooks install            # for you, in every project
smriti hooks install --project  # only this project, in .claude/settings.json
```

Your settings file is copied first, and `smriti hooks uninstall` takes the hooks
out again. Claude Code then calls Smriti at these moments:

| Moment | What the agent gets |
|--------|---------------------|
| A session or subagent starts | Up to 5 lessons that always apply, and commands that need a special form |
| You give it a task | Up to 3 lessons that match the task |
| It opens or changes a file | A lesson about that file or its folder, at most 4 in one session |
| A command fails | The lesson that fixed the same error before, also when the failure hides behind a pipe or `; echo $?` |
| A turn ends | Nothing. Smriti learns from the commands that failed and then worked |

`smriti hooks install --review` adds one more: when a longer task that changed
files ends, the agent is sent back once to compare its work with the task. It is
off by default, because it costs another round and our practice runs do not show
that it helps.

A lesson is given at most once per session. Each call takes about 20 ms.

## Where lessons come from

- **Commands**, on their own, without a model: a command could not run, another
  form of it did.
- **Sessions**, with a model: `smriti learn <session-id> --passed` (or
  `--failed`, with `--notes` or `--merged <commit>`). The model must quote the
  session or the merged change for every lesson; a lesson whose quote is not
  there is thrown away. Set `SMRITI_LEARN_CMD` to a command that reads a prompt
  and prints an answer, such as `claude -p`, or use Ollama.
- **You**: `smriti lessons add --title .. --when .. --lesson ..`

## Which ones are given

Only proven lessons of the project you are in. Projects are told apart by their
git remote, so teammates share them wherever their folders are. When the same
error keeps coming back after a lesson was given, that counts against it; after
three more misses than hits it is retired.

```bash
smriti lessons                     # proven lessons (--status candidate, --all)
smriti lessons for "<task>"        # what an agent would be given
smriti lessons approve|retire|delete <id>
```

## Secrets

Passwords, keys and tokens are removed before a lesson is stored. No remover
catches everything, so read lessons before you share them.

## Share them

`smriti share` writes them to `.smriti/lessons.jsonl` for git, and `smriti sync`
reads them. For a team with many projects there is a [team server](team-server.md).

## Does it help?

`bench/jobs` measures it: the same real coding jobs, with and without lessons.
See [its README](../bench/jobs/README.md).
