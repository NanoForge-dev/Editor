# ADR 0008 — Real-time collaboration: Yjs documents relayed by the editor server

- Status: accepted (2026-11-29)
- Related: #98 (epic), #229 (this ADR), #230 (server relay), #231 (collaborative documents),
  #232 (history with authors), #233 (presence)

## Context

Several users must be able to edit one project at the same time and see each other's changes as
they happen. What the code does at this point:

- **One server per project.** `ProjectRegistry._getOrCreate` returns the same `OpenProject` (one
  folder, one watcher) to every session that opens a project. ONLINE projects are git checkouts of
  their gateway in `<FS_ROOT>/gw-<gatewayId>`. The API checks access when a session opens one
  (`api.gatewayProject`), and `ProjectRegistry.get` then lets in only the sessions holding the grant
  (`session.projects`). OFFLINE sessions are all let in, and their user is the OS user
  (`{ id: 'local' }`).
- **Saves already reach other sessions**, at file level: the watcher's `fs.changes` stream feeds
  `DocumentBackend.onDidChange`, and a session with unsaved edits gets a conflict. Unsaved typing
  doesn't reach anyone.
- **Every edit is text.** Code is the source of truth: the ECS and scene editors, codegen and the
  settings UI write `.ts` and `.json` files (`docs/specs/ecs.md`, `docs/specs/scene.md`). Typing
  lives in the Monaco model behind `OpenDocument`, with Monaco's own undo. Operations
  (`DocumentService.edit`: codegen, ECS, scene) are `HistoryStack` steps.
- **The seams.** `HistoryStack.record` adds a change applied elsewhere as a step that can't be
  undone. `CommandOrigin` already has a `remote` kind. The `DocumentBackend` seam was kept for
  collaboration (`docs/specs/code-editor.md`). Its whole-file `read`/`write`, though, can't carry
  live typing.
- **Transport and deployment.** One multiplexed WebSocket (`/rpc/ws`, ADR 0002) carries the RPC
  streams. The hosted editor runs one replica (`nanoforge.yaml`, `replicaCount: 1`), with
  projects on that pod's disk.

## Decision

### Sync model

- **Yjs CRDT, one `Y.Doc` per shared text file**, its text in a `Y.Text`. ECS, scene and settings
  edits are text edits of those files, so the same model covers them: no separate model for
  structured edits. Binary and custom documents (images, audio) stay file-level: last save wins,
  through the watcher, as today.
- **The live seam is the open document**, not `DocumentBackend`. The code editor binds the Monaco
  model to the `Y.Text`. `DocumentService.edit` applies its edits to the shared doc: when it targets
  a file nobody has open, it joins the file's doc if one exists, and otherwise writes through the
  backend as today. `DocumentBackend` stays the store of files that nobody shares.
- New dependencies: `yjs` and `y-protocols`, in a `pnpm-workspace.yaml` catalog. Whether to use
  `y-monaco` or a binding of our own is #231's choice (`y-monaco` pins Monaco versions).

### Modes and who may join

- **ONLINE**: the sessions that `ProjectRegistry.get(session, projectId)` lets in, that is, the
  users the API let open the gateway project. No new API endpoint, and no roles: every member
  edits. A session whose user changes or signs out loses its grants, and it leaves every channel
  of the project.
- **LOCAL** (OFFLINE): the host shares their editor through the existing guards. The editor listens
  on a non-loopback `HOST` with `ALLOW_REMOTE_OFFLINE=1`, behind an `EDITOR_TOKEN`. The host sends
  the token link, and **every guest has the host's rights**: it runs project code as the host's OS
  user. Two tabs of one user are two sessions and sync the same way.
- **Identity**: ONLINE uses the API user (`id`, `name`). In LOCAL every session is `local`, so each
  session picks a display name when it joins (kept in a cookie). Its id is the session id.

### Relay and persistence

- **The server holds each shared doc** while at least one session has the file open, and drops it
  when the project closes. A doc is created from the file on disk, or from the first client's
  unsaved text, as the unsaved store restores it today. Each doc has a **generation id**: a client
  that comes back with a doc from another generation (after a server restart, for example) drops
  it and re-applies its unsaved text as one edit on the new doc. It never merges docs of two
  generations, because that would duplicate the text.
- **Messages go over the existing WebSocket**, in a new RPC namespace in `packages/protocol`. Yjs
  sync and update messages travel per document, and awareness messages per project. The channels
  live in the server process and are keyed by project id.
- **Reconnect**: the Yjs sync handshake (state vectors). Edits made while disconnected merge when
  the socket comes back.
- **Explicit save, by the server.** Any participant's Save makes the server write the doc's text,
  checking the hash of the last version it saw on disk. The save clears the dirty state for
  everyone. A shared file is dirty when its text differs from the last version saved or read.
  Nothing is saved automatically.

### Conflicts

- **Concurrent edits** of one file merge through the CRDT, including the edits made through
  `DocumentService.edit`.
- **A file changed on disk while shared** (git pull or checkout, a hand edit, another tool): the
  server applies the new disk text to the doc as one change, by diff, with origin `disk`. It merges
  with everyone's unsaved edits. This replaces the conflict dialog for shared files; unshared files
  keep it.
- **Git** works on the one shared checkout: the server's commit and push in ONLINE, the git plugin
  in LOCAL. A commit holds the saved state of every user's files. Unsaved shared edits are not in
  it. Any participant may commit.

### Presence

- **Yjs awareness, per project**: user id, name, color, open file, selection, and the entity being
  edited. It is never stored. It is throttled, at a rate #233 sets. A session's entry goes when its
  last socket closes.
- Names are shown next to colors, never color alone. Colors pass contrast in both themes.

### Undo and history

- **Undo is local only.** A shared doc's undo is a `Y.UndoManager` tracking the local origin, in
  place of Monaco's undo. Undo reverts only your own changes. Where a remote change touched the
  same range, it reverts what is left of yours.
- **Remote operations go into the history.** Each relayed `DocumentService.edit` carries its label
  and author. Other sessions add it with `HistoryStack.record` and
  `{ kind: 'remote', id: <author id> }`, so it shows muted, with the author's name, and can't be
  undone. Remote typing stays out of the history, as local typing does.

## Security

- Joining a document or presence channel goes through `ProjectRegistry.get`, so a session can't
  join a project it doesn't hold. Leaving follows the grant.
- Yjs messages are untrusted input:
  - there is a size cap per message and a rate cap per socket;
  - a message that doesn't decode removes that socket from the channel;
  - a member can write anything they can already write with `fs.write`, and nothing more.
- The host guard (`ALLOWED_HOSTS`), the origin check and the launch token stay in front of the
  WebSocket.
- A project plugin's server entry still never runs in a hosted editor: the relay adds no path to
  one.
- Sharing a LOCAL editor gives the guests the host's machine, since project code runs unsandboxed.
  The share flow must say so before it shows the link.

## Alternatives considered

1. **Server-ordered OT.** It needs no CRDT dependency, but we would write and maintain the
   transforms, and edits made offline merge less well. Not chosen.
2. **One editor per file at a time** (a lock; the others read only and see saves). Simpler, but
   it is not real-time co-editing, which #98 asks for. Not chosen.
3. **ONLINE only.** It needs no LOCAL identity and no share flow. Not chosen: the project owner
   wants LAN sessions too (2026-11-29).
4. **Clients write the file** through `DocumentBackend.write(expectedHash)`: clients race on save,
   and the losers get conflicts. Not chosen.
5. **Autosave of shared docs.** It would change the save UX for everyone. Not chosen.
6. **Global undo** (undo the last change on the file, whoever made it). It surprises users when two
   people type. Not chosen.

## Consequences

- **One replica.** The channels live in the server process, so all the sessions of a project must
  reach the same server. Scaling out needs routing by project id. The projects folder is on the
  pod's disk anyway, so the same routing is needed even without collaboration.
- **Server restart.** Unsaved shared text that no reconnecting client brings back is lost. Explicit
  save keeps the disk as the durable copy.
- **Disk changes merge silently.** A git checkout of another branch merges into open shared docs,
  with no dialog. Revisit if users lose work this way.
- **LOCAL guests have the host's rights.** A restricted guest role (no runtime, no install, no
  terminal) is not part of this decision.
- **Work items:**
  - #230: the relay, the channels, the limits and the generation ids;
  - #231: the Monaco binding, `DocumentService.edit` on shared docs and the server save;
  - #232: remote operations in the history;
  - #233: presence, plus the LOCAL display name and share flow;
  - the LOCAL share flow needs a home in one of them.
- Check under Bun, not only in the Node unit tests: `yjs` and `lib0` on the server, and the
  WebSocket messages.
