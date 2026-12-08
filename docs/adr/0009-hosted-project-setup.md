# ADR 0009 — Hosted project setup: the editor's first git write

- Status: accepted (2026-12-09)
- Related: #401 (this change), CLI #388 (`nf new -t`), `packages/server-core/src/project/project-setup.ts`,
  `packages/server-core/src/project/template-catalog.ts`, `apps/editor/src/lib/project/ProjectSetup.svelte`

## Context

- The Project Dashboard creates a project with an empty GitHub repository: the API's
  `createRemote` pushes nothing. A hosted editor clones it into `<FS_ROOT>/gw-<gatewayId>` and
  opened it with no files.
- A hosted editor refused every git write (`git.*` is local only) and `projects.create`. Nothing
  could set such a project up, though the getting-started page described a first-time setup page.
- `nf new` asks the project's questions (language, server, strict…), and CLI #388 adds
  `-t org/repo[/template]`: a GitHub repository whose root `nanoforge.manifest.json` has
  `"type": "template"` lists its templates. A template's `.template` files are rendered by running
  their `<% %>` blocks as code.
- `git pull --ff-only` fails on a clone that has no commit, so an empty clone could not be
  reopened once the repository got commits elsewhere.

## Decision

1. **A setup page, in the hosted editor only.** `projects.setupState` is true for a gateway project
   whose clone was never pushed: no commit, or a first commit with no upstream
   (`rev-parse --verify @{u}` fails; a clone of an empty repository names an upstream that does
   not exist yet). The project page then shows the setup page instead of the workbench. Projects
   are still created only on the Project Dashboard.
2. **The first commit is the only git write.** `projects.initialize`:
   - first asks the remote, with a fresh token (`ls-remote --heads`). When it has any branch
     (pushed from another computer meanwhile, on any branch), nothing is generated nor pushed: the
     project closes and opens again on those commits, and `initialize` answers CONFLICT. When the
     clone opened again still has no commit, the commits are on another branch than the
     repository's default one (its `HEAD` names a branch never pushed): `initialize` answers
     PRECONDITION_FAILED, asking to set the default branch on GitHub, and the setup page shows it;
   - runs `nf new` with `cwd` = `FS_ROOT` (never inside the clone, which could hold an `nf` of its
     own) into `FS_ROOT/.nf-init/<id>`, removed afterwards, stopped after 5 minutes (its output
     goes to the server's log, not to the user), then copies what it wrote into the
     project, leaving out links and any `.git`, and keeping files already there;
   - commits everything on `main`, authored by the signed-in user (a no-reply address when the
     account has no email: the server has no git identity);
   - pushes it with `push -u origin main` and a token asked of the API just before (`authEnv`, never
     saved in `.git/config`). It never forces: a rejected push fails, and the next call finds the
     remote's commits as above.
     A first commit whose push failed is only pushed again (`setupState` says `pushOnly`). Once pushed, `initialize` answers
     CONFLICT. Concurrent calls share one run.
3. **Reopening a clone that was never pushed** (no upstream). One with no commit and no file is
   removed and cloned again. Otherwise the remote is asked: while it is empty, the clone stays as
   it is (its setup page). Once it has commits, a clone with commits (the setup's first commit,
   which may hold files written before this change) is never deleted: it moves to
   `FS_ROOT/.nf-kept/gw-<id>-<time>`, outside every project and never served, the server logs where,
   and the repository is cloned again. One with files but no commit (made before this change) is
   kept in place, with the remote's commits pulled under them (git refuses to overwrite one of its
   files).
4. **Templates come from `TEMPLATES_REPO`** (default `NanoForge-dev/templates`). The server reads
   its manifest from `raw.githubusercontent.com` (5 s timeout, cached 5 minutes) and offers its
   templates only when `nf new --help` names `--template` (asked once per server). Otherwise the
   template choice is hidden.
5. **Custom templates are local only.** A local editor's New project accepts any `org/repo` or
   `org/repo/template`; a project made from one is not trusted (it opens in restricted mode, even
   where a trusted folder of that name was before), and its dependencies are not installed (their
   scripts would run before the user trusts it). A
   hosted editor accepts only template names of `TEMPLATES_REPO`: rendering runs the template's
   code on the shared server.

## Alternatives considered

1. **The API pushes a starter project when it creates the repository.** Not chosen: the questions
   and templates would live in the Project Dashboard, and local editors would not get them.
2. **Custom templates in the hosted editor too.** Not chosen: any user could run code on the
   server through a template.
3. **Comparing a custom reference with `TEMPLATES_REPO` to trust it.** Not chosen: `create` takes a
   bare name for a default template, so "custom" is simply "has a slash".

## Consequences

- The hosted image pins `@nanoforge-dev/cli@2.3.1` (`Dockerfile`), which has no `-t`: until CLI #388
  is released and the pin bumped, the hosted setup page offers only a blank project.
- `TEMPLATES_REPO` does not exist yet: until it does, the template choice stays hidden.
- The setup page reads the clone only (no network on `setupState`): a repository that got commits
  while the page was open is found by **Create project**, which then opens them.
- A clone with files written before this change, whose remote got commits touching the same paths,
  can't open: git refuses to overwrite them, and its error shows.
- A project whose metadata names a `dir` gets its files in that folder of the clone; the commit
  holds the whole clone.
