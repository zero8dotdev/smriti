# Team server

A small server that lets a team share the lessons Smriti learns. One program,
one SQLite file, on a machine you control. It holds lessons and the short
evidence behind them, never your sessions. It makes no outgoing connections.

## Set it up

On the server:

```bash
smriti team create "Web team" --owner "Asha"   # prints your owner token, once
smriti team serve                              # http://127.0.0.1:7420
```

Teammates' computers only connect over https, so put a web server with a
certificate in front. With [Caddy](https://caddyserver.com) that is:

```
lessons.example.com {
    reverse_proxy 127.0.0.1:7420
}
```

Then run `smriti team serve --trust-proxy`, so that limits apply per visitor and
the sign-in cookie is marked secure. Use `--trust-proxy` only when everything
comes through the proxy. To keep the server running, start it from systemd or
whatever you use for services.

On your own computer:

```bash
smriti team join https://lessons.example.com smm_...   # your owner token
smriti team invite                                     # prints a command for a teammate
```

An invite works once, for 7 days. Use `--role reviewer` or `--role owner` for more
rights, or change them later with `smriti team role <name> <role>`. To use a second computer without a second seat, join with your own
token (`smriti team status --show-token`).

## Day to day

- `smriti team push` sends your proven lessons and how lessons did on your computer.
- `smriti team pull` gets what the team shared or retired.
- Open the server's address in a browser to review lessons and see results.

If the server is down, both commands say so and everything local keeps working.
A lesson you retire on your own computer stays retired there.

| | Member | Reviewer | Owner |
|---|---|---|---|
| Send and get lessons, see totals | yes | yes | yes |
| Approve, retire and erase lessons, see results per person and the activity log | | yes | yes |
| Invite, remove, change roles, settings, licence | | | yes |

Every new lesson waits for a reviewer. An owner can turn off "Review every lesson"
on the page. Then a lesson is shared at once if it comes with a failure and the
command that then worked. That proof is what the sender's computer reports; the
server cannot rerun it. Lessons for all projects, or given at the start of every
session, are always reviewed.

## Seats

Up to 3 people is free. For more, add the licence you were given:

```bash
export SMRITI_LICENCE_PUBLIC_KEY=...   # on the server, before `serve`
smriti team licence <licence>          # as an owner, from your computer
```

The licence is checked on the server, offline. When it runs out you have 14 days
before new lessons and invites stop. Reading, reviewing, retiring and removing
people always work, and nothing is deleted.

## Look after it

- **Where data is:** `~/.local/share/smriti/team-server.sqlite`. Change it with
  `--db` or `SMRITI_TEAM_DB`, using the same value for `serve`, `create` and `recover`.
- **Back up:** `sqlite3 team-server.sqlite ".backup copy.sqlite"`. Do not just
  copy the file while the server runs.
- **Someone leaves:** `smriti team remove <name>`. Their token stops working at
  once. Lessons already on their computer stay there.
- **Lost token or laptop:** on the server, `smriti team recover <name>` prints a
  new token and stops the old one.
- **Secrets:** removed on each computer before sending and again on the server.
  No filter catches everything. If one gets through, change it, then run
  `smriti team erase <lesson id>` or use Erase on the page. That deletes the lesson
  from the server for good and from teammates' computers at their next pull. The
  person who wrote it keeps their own copy, retired. Backups are not changed.
