# ADR 0008 — Real-time collaboration: Yjs documents relayed by the editor server

- Status: accepted (2026-11-29)
- Related: #98 (epic), #229 (this ADR), #230 (server relay), #231 (collaborative documents),
  #232 (history with authors), #233 (presence), #365 (sharing a local editor), #366 (undo history
  dropped by an outside change)

## Context

Several users must be able to edit one project at the same time and see each other's changes as
they happen. What the code does at this point (`main` at 7ef2df9):

- **One server-side project per id.** `ProjectRegistry._getOrCreate` returns the same `OpenProject`
  (one folder, one watcher) to every session that opens a project.
  - ONLINE projects are git checkouts of their gateway in `<FS_ROOT>/gw-<gatewayId>`. The API
    checks access when a session opens one (`api.gatewayProject`). `ProjectRegistry.get` then lets
    in only the sessions holding the grant (`session.projects`).
  - OFFLINE sessions are let into every open project, and can open and trust any folder under
    `FS_ROOT`. Their user is the OS user (`{ id: 'local' }`).
  - A session is one browser: a signed cookie. Its tabs share it, each with its own socket.
- **Saved files already reach other sessions, at file level.** The code editor watches
  `ProjectFs.onDidChange`. An open document that has unsaved edits gets a conflict
  (`EditorDocument.onDiskChange`), and a clean one reloads. `DocumentBackend.onDidChange` only
  feeds `DocumentService._checkExternal`, for files no editor has open. Unsaved typing reaches no
  one.
- **Code is the source of truth.**
  - The ECS and scene editors and codegen edit `.ts` files through `DocumentService.edit`.
  - Creating a scene or an item writes a new file through `fs`, and undoing it deletes the file.
  - Project settings are written through `fs.write` with an `expectedHash`, not through a document.
  - The file manager renames, moves and deletes files.
- **Typing and operations undo separately.** Typing stays in the Monaco model behind `OpenDocument`,
  with Monaco's own undo. Operations (`DocumentService.edit`) are `HistoryStack` steps.
  - Such a step checks itself with a fingerprint of the whole file. When the check fails,
    `HistoryStack` drops the file's whole history (#366). Since fixed: a step is moved around
    changes to other lines, and the history is dropped only when its own lines changed.
- **Saves are not only explicit.** There is a per-user autosave. Scene steps save after each edit.
  Play saves every open document first (`saveBeforePlay`).
- **The seams.**
  - `HistoryStack.record` adds a change applied elsewhere as a step that can't be undone.
  - `CommandOrigin` already has a `remote` kind.
  - `DocumentBackend` was kept for collaboration (`docs/specs/code-editor.md`), but its whole-file
    `read`/`write` can't carry live typing.
- **Git** runs only in a local editor (`git.implementation.ts` refuses ONLINE). An ONLINE project
  is pulled when it opens, and pushing from a hosted editor is planned for phase 14.
- **Transport and deployment.** One multiplexed WebSocket (`/rpc/ws`, ADR 0002) carries the RPC
  streams. The hosted editor runs one replica (`nanoforge.yaml`, `replicaCount: 1`), with
  projects on that pod's disk.

## Decision

### Sync model

- **Yjs CRDT, one `Y.Doc` per shared text file**, its text in a `Y.Text`. ECS, scene and codegen
  edits are text edits of those files, so they need no model of their own.
- **File-level files.** Binary files (images, audio) and project settings stay file-level:
  - binary files: last save wins, through the watcher, as today;
  - settings: `fs.write` with `expectedHash`, as today.
- **The live seam is the open document**, not `DocumentBackend`.
  - The code editor binds the Monaco model to the `Y.Text`.
  - `DocumentService.edit` applies its edits to the shared doc. When the file isn't open in this
    session, it joins the file's shared doc if one exists, and otherwise writes through the backend
    as today.
  - `DocumentBackend` stays the store of files that no one shares.
- **Dependencies:** `yjs` and `y-protocols`, in a `pnpm-workspace.yaml` catalog. The Monaco
  binding is our own, not `y-monaco`, which pins Monaco versions (#231,
  `docs/specs/code-editor.md` → Shared documents).

### Modes and who may join

- **ONLINE:** the sessions that `ProjectRegistry.get(session, projectId)` lets in, so the users the
  API let open the gateway project. There is no new API endpoint, and no roles: every member edits.
  A session whose user changes or signs out loses its grants, and it leaves every channel of the
  project.
- **LOCAL (OFFLINE):** a **host** and **guests** (built in #365).
  - The host is a session that opened the **host link**, which the editor prints at start, with a
    secret of its own, or the one that starts a share. While a share is on, any other session is a
    guest. Host status never comes from the peer address:
    through an ssh tunnel or a local proxy, every guest would come from loopback.
  - The host shares projects. A guest reaches only the shared projects. Opening another folder,
    trusting a folder, and git (commit, pull, push, which use the host's credentials) stay with the
    host.
  - Guests connect through the existing guards. While a share is on, the host guard also accepts
    the LAN address, and a guest needs a random token of the share's own. `ALLOW_REMOTE_OFFLINE`
    without `EDITOR_TOKEN` is refused at startup.
  - Stopping the share replaces the guest token and closes the guests' open sockets. The token is
    checked only before the WebSocket upgrade, so the server closes them itself. The host keeps its
    session.
  - As built (#365): the host starts a share from _File › Share this project on the LAN…_ in a
    project's window, after a warning. The server (`LanShare`, `packages/server-core/src/share`)
    then opens a second listener on the computer's first private LAN address (192.168, then 10,
    then 172.16/12; never a public one), on a free port, and the main one stays where it was. Until a share starts, every session has full rights; the session that shares, or that
    opened the host link (`?host=<secret>`, printed at start), is the host, and while the share is
    on every other session is a guest. A second shared project joins the same share; unsharing one
    project is not built. A guest picks a display name (1 to 40 characters) before anything works,
    and `ProjectRegistry.get` lets it reach shared projects only. Opening or locating a folder,
    trusting, creating projects, git writes, reveal, the user plugin folder and share start and
    stop are host-only (`requireHost`). Guest status is decided at the gate, for the request
    (a share that stops while its body comes in leaves it a guest), and sockets opened before
    the share close when it starts, like guests' when it stops. A guest's `projectLocal` settings
    are kept in `DATA_DIR/settings/guests` under its own user: the project's `local.json` is the
    host's, and the server refuses it to guests, whatever path or link leads to it
    (`ProjectFileSystem.forGuests`). This keeps the host's settings out of a guest's way; it is
    no wall in a trusted project, where a guest can run code on the host's computer (Play, a build,
    an install). A guest's id is a hash of a secret its
    browser keeps (the `nf_editor_guest` cookie, 30 days): sessions live in memory, and the guest
    finds its settings again after a restart. Settings no guest used for 30 days go when the
    server starts. The second listener rather than
    a non-loopback `HOST`: the user chose, for #365, a share started from the editor's UI, with
    no restart.
- **Identity.**
  - ONLINE uses the API user (`id`, `name`). In LOCAL, the host is the OS user, and a guest picks a
    display name when it joins, kept in its session; its id comes from its browser's secret.
  - **The server stamps** the author on every relayed change and the user on every presence
    entry. Clients never send them.
  - Presence and Yjs clients are keyed per tab (the Yjs client id), and grouped by user in the
    presence list.

### Relay and storage

- **The server holds each shared doc and stores it.** While a doc is in use, it lives in memory.
  Its Yjs updates are stored in `DATA_DIR`, per project and path, outside the project, so git never
  sees them. They are compacted when the doc is saved.
- **A doc outlives sessions and the project.** It survives a closed project, an idle sweep, a
  restart and a folder trust. The last tab closing with unsaved text leaves it dirty for the next
  person to open the file.
- **A client's unsaved text** (its browser store, which outlives a reload, unlike its Yjs state)
  follows one rule, whether the doc is new or already exists:
  - it is applied as one edit only when the store's base hash is the file's current hash and the
    doc has no unsaved changes;
  - otherwise the client gets the conflict dialog with its text.

  A new doc otherwise starts from the file on disk.

- **Generations.** Each doc has a generation id, which changes only when its stored state is lost
  (`DATA_DIR` wiped). A client that comes back with a doc of another generation never merges it.
  If its base hash is the file's hash and the new doc has no unsaved changes, its text is applied
  as one edit against that base. Otherwise it gets the conflict dialog with its own text: compare,
  keep mine, or take the shared one. Docs of two generations never merge, because that duplicates
  the text.
- **Messages go over the existing WebSocket**, in a new RPC namespace in `packages/protocol`:
  - Yjs sync and update messages per document;
  - awareness messages per project.

  The channels live in the server process, keyed by project id.

- **Reconnect** uses the Yjs sync handshake (state vectors). Edits made while disconnected merge
  when the socket comes back.

### Saves

- **Every save of a shared file is a server save of its doc**, whoever triggers it and whatever
  path triggers it: Save, Save all, a scene step, Play's `saveBeforePlay`, and the autosave of any
  participant who has it on (the project owner's choice, 2026-11-29).
  - It writes everyone's current text, a collaborator's half-typed line included.
  - It clears the dirty state for everyone. A shared file is dirty when its text differs from the
    last version saved or read. With one participant on autosave, the others rarely see it dirty.
  - The server never saves on its own.
- **Actions on save** (format, organize imports) run in the client that saves, as edits on the
  shared doc, before it asks the server to write. Its settings apply. Their result is applied as
  the smallest diff, after checking that the text is still the one they formatted, so concurrent
  typing isn't overwritten.
- **The server writes** with the hash of the last disk version it knows. It records the hash it
  wrote, so the watcher event of its own write is not a disk change. On a mismatch, it applies the
  disk change first (below), then writes. As built (#230), the store records the save, with the hash
  to be written, before the file is written: a server that stops in between finds its own text on
  disk, not a change. The mark goes when the write fails. After a stop, if the file is neither the
  old text nor the saved one, the server takes the save as done when the file is closer to the
  saved text, and keeps that text with the unsaved ones: a wrong guess loses nothing, but can show
  some text twice. When the store fails (a full `DATA_DIR`), the file is still written. If the
  store has not caught up when the doc goes (a stop, or a store that still fails when the last tab
  closes or when a disk change merges), the saved text can also show twice. A save tries 3 times at
  most when the disk keeps changing.

### Conflicts and file lifecycle

- **Concurrent edits** of one file merge through the CRDT, the edits made through
  `DocumentService.edit` included.
- **A file changed on disk while shared** (git pull or checkout, a hand edit, another tool) is a
  three-way merge.
  - The server diffs the last disk text it read or wrote against the new disk text. It applies
    those hunks at the doc state it recorded at that last read or write. As built (#230), that state
    is a second Yjs doc, stored with the shared one: the hunks are an edit of it, and that edit is
    merged into the live doc like any concurrent edit. No relative positions are kept.
  - Everyone's unsaved edits stay. Where they overlap the disk change, both texts stay, as with
    concurrent edits.
  - The sessions that have the file open are told that the disk change was merged. This replaces
    the conflict dialog for shared files; files that no one shares keep it.
- **Deleted** (by anyone, or on disk): the doc closes for everyone. Each session that had the file
  open keeps the text in today's "deleted on disk" conflict, where saving creates the file again.
  - A doc with unsaved changes is kept with the trash entry, so undoing the delete brings back its
    text, not only the disk copy.
  - A delete of a file whose doc has unsaved changes warns first.
  - A file deleted on disk (a git checkout, a hand delete) has no trash entry and gives no warning.
    Its doc's unsaved text is then kept as a recoverable "deleted on disk" entry.
    As built (#231), `collab.files` lists the paths whose doc is open in a session and those with
    unsaved shared text, open or not: the Files panel marks the latter, the file manager asks before
    deleting them, and `DocumentService` edits a file it lists through its doc, then has the server
    save it, as a write through the backend did.
    As built (#230), such entries are listed by `collab.unsavedTexts`, written back by
    `collab.recoverText` (`CONFLICT` when a file is at that path again), and kept for 30 days, the
    trash's time. The text of a save the server only guesses to be done (above) is listed there
    too, with the time of the guess. Its file exists, so `recoverText` gives `CONFLICT` until that
    file is moved away. The file often has the text already: say "may be missing", not "lost".
  - The Files panel marks files with unsaved shared changes.
- **Renamed or moved:** the doc follows the file. Its stored state moves, and open editors are
  retargeted, as the code editor does today.
- **Created:** a new file is not shared until someone opens it. An undo that would delete a file
  another session has open is refused, with a message that names them. This covers undoing _New
  scene_ or a created item.
- **Git** works on the one shared checkout. A commit holds the saved state of every user's files,
  without unsaved shared edits. In LOCAL only the host runs git. In ONLINE there is no git action
  yet: pushing from a hosted editor (phase 14) must follow the same rule.

### Presence

- **Yjs awareness, per project:** user (stamped by the server), color, open file, selection, and
  the entity being edited. It is never stored, and its rate is throttled (set in #233). An entry
  goes when its tab's socket closes.
- **As built (#233).**
  - **Client:** `PresenceService` (`packages/project/src/presence`, imported from the subpath
    `@nanoforge-dev/editor-project/presence-service` so Yjs stays out of the first chunk), state
    schema in `packages/protocol/src/collab/presence.schema.ts`. Sends are throttled to 100 ms,
    leading and trailing (`PRESENCE_THROTTLE_MS`).
  - **Join:** the relay greets each member on join, even alone; a client sends its state only
    after that first event, since a message sent right after subscribing is lost.
  - **Colors:** `PRESENCE_PALETTE`, 8 colors, one per tab; collisions are resolved by client id
    (the higher id moves). Each stands 3:1 on both themes' backgrounds and white text 4.5:1
    (`packages/ui/test/theme`).
  - **Entity:** `{ file, name }`, the file that defines it, not its app.
  - **Markers:** Files rows (tree and grid) and ECS Hierarchy rows show a colored initial with an
    accessible label ("open by ada", "edited by ada", "... in another of your tabs").
  - **Limits:** cursors and selections are sent as line and column, not as Yjs relative
    positions, so they can point elsewhere while edits are on their way (follow-up #420); local
    editors only; the host's own sessions are one user, LAN guests (#365) each have their name.
- **Colors** come from a fixed palette, checked against both themes' editor and panel backgrounds.
- **Accessibility.**
  - A name always goes with a color.
  - The presence list is text with accessible names.
  - Joins and leaves are announced in a polite live region, throttled, never on cursor moves.
  - Remote cursor labels are Monaco content widgets with the name, hidden from assistive tech
    (`aria-hidden`). The presence list gives the same as text (file, line, entity) for each tab.
  - Joins and leaves are announced 3 s after the users change, against what was told last: a
    reload or a reconnection shorter than that says nothing.
  - A disk merge is a notification. Remote typing is not announced.

### Undo and history

As built (#232), with where it differs from the plan.

- **Undo is local only.**
  - Each shared doc has two `Y.UndoManager`s (`packages/code/src/collab/shared-undo.ts`): one tracks
    the typing origin, one the operation origin, and neither sees the other's changes. So Ctrl+Z
    never undoes an operation, nor what others did.
  - Typing replaces Monaco's undo on shared docs. Its steps end where Monaco ends its own
    (`model.pushStackElement`).
  - An operation (`DocumentService.edit`) on a shared doc is one change of its own
    (`SharedDocument.operate`). The plan mapped the stack items of one manager to `HistoryStack`
    steps; as built, the manager's stacks are empty between calls and each step holds its own item,
    since steps of several histories (the file's, _Scenes_) are undone in any order. The item is
    dropped when its step leaves the history.
  - While this tab keeps the doc joined, a step's check looks at its own items: undo and redo revert
    what is left of them, so remote edits, in the same range too, leave it undoable.
  - Old text does not come back next to what replaced it (`left-of-change.ts`, for typing and for
    operations). Where all the text a change had put is gone and something later stands in its place,
    that place stays as it is: `100` set to `200`, which someone replaced with `300`, stays `300`,
    not `100300`. When that leaves nothing to revert, undo changes nothing and the step is kept as
    it was, so a later undo can still revert it.
  - A step whose text this tab itself deleted, by typing or by another operation, takes the
    text-based undo below, which refuses when the lines changed. Undoing what covers it makes it
    revertible again.
  - Yjs 13.6 follows a text brought back by an undo to its first piece only, and leaves the others
    in the file once that text was split. `leftOf` gives it all the pieces.
  - Once the tab has let go of the doc (about 5 s after nothing here uses it), after a reload, or
    when the doc was replaced, a step falls back to the text-based undo (`rebaseEdits`, #366), which
    clears the history when the place of the edit is uncertain.
- **Remote operations go into the history.**
  - The `update` message carries an optional `operation` label (200 characters at most). The server
    relays it with the author it stamped. Undo and redo are told too, as _Undo: …_ and _Redo: …_.
  - A tab records it in the file's history with `HistoryStack.record` and
    `{ kind: 'remote', id, name }`: muted, with the author's name, never undone. Remote typing
    stays out of the history.
  - Only for docs this tab has joined, and only for operations received live: those made while
    either side was disconnected come merged, unlisted. Only document edits are operations: a file
    created, renamed or deleted is not listed.
  - `history.limit` keeps that many local steps and, apart, as many of others, so theirs never push
    a local step out.
- **Undoing a creation is refused while another session has the file open.** Not in the plan:
  `collab.openElsewhere` names the users, `ProjectFs.undoCreate` and `assertNotOpenElsewhere` ask it
  before deleting, and the step stays. "Open" means joined to its shared doc. The sessions are
  compared, not the users or tabs: two tabs of one browser are one session and don't refuse each
  other. The check and the deletion are two calls, so a file opened in between is still deleted.
  A tab that reads an open file in the background joins its doc for about 5 s too: just after a
  creation, the undo may name someone who does not show the file.
- **Known limit:** the server takes 50,000 inserts in one update, so undoing the deletion of a very
  large text made of more pieces is refused, and the text goes to the conflict dialog.

## Security

- **ONLINE:** joining a document or presence channel goes through `ProjectRegistry.get`, so a
  session can't join a project it holds no grant for. Leaving follows the grant.
- **LOCAL:** before a share, every OFFLINE session reaches every project under `FS_ROOT`. Under
  this decision, guests reach only shared projects, and they can't open folders, trust them or run git
  (#365).
  - A guest can still run a shared, trusted project's code (Play, installs) on the host's machine.
    The share flow says so before it shows the link.
  - The link and the token cookie travel in clear on the LAN, so anyone who can listen there can
    act as a guest. This is accepted for now, and the share flow says it.
  - A guest's display name is self-declared, so one guest can pose as another. This is accepted;
    the server still stamps the session, so a guest can't pose as the host.
- **Yjs messages are untrusted input.**
  - There is a size cap per message, a size cap per stored doc, and a rate cap per socket.
  - A message that doesn't decode removes that socket from the channel. As built (#230), any
    refused message (too large, too fast, not a Yjs update, another generation) ends that stream
    with an error, and the client subscribes again. Other streams of the socket stay. The rate cap
    is per connection (the `messageRate` router option), and so are 500 streams and 32 MiB of
    waiting messages.
  - As built (#230), an update holds plain text of the shared text only, on edits the doc has, with
    50,000 inserts at most and 4000 at one spot; an awareness message holds one entry. The server's
    own Yjs client id is refused.
  - When a change can't be stored, the doc is `broken`: everyone gets `UNAVAILABLE` and joins
    again, to the stored doc. A doc that can't be read is set aside and starts a new generation.
  - Known limits: updates are applied on the server's main thread, so the caps fit honest edits and
    do not bound crafted ones. A worker with a time limit would; not built. Yjs promises equal
    copies for the updates it makes itself, not for crafted ones: a client only marks its document
    unsaved when its text differs from the `hash` of `saved`; joining again with a new doc then is
    not built.
    A doc that opens takes the text of the file when its own saved text is in another order.
  - A member can write anything they can already write with `fs.write`, and nothing more.
- **Guards:** the host guard (`ALLOWED_HOSTS`), the origin check and the launch token stay in front
  of the WebSocket.
- **Plugin server entries:** a project plugin's server entry still never runs in a hosted editor.
  The relay adds no path to one.

## Alternatives considered

1. **Server-ordered OT.** It needs no CRDT dependency, but we would write and maintain the
   transforms, and edits made offline merge less well. Not chosen.
2. **One editor per file at a time** (a lock; the others read only and see saves). Simpler, but
   not real-time co-editing, which #98 asks for. Not chosen.
3. **ONLINE only.** It needs no LOCAL identity and no share flow. Not chosen: the project owner
   wants LAN sessions too (2026-11-29).
4. **Guests with the host's rights.** A guest could trust and run any folder under `FS_ROOT`. Not
   chosen (2026-11-29).
5. **Docs in memory only.** A sweep, restart or trust would then lose unsaved shared text, or
   force a merge across generations. Not chosen (2026-11-29).
6. **Clients write the file** through `DocumentBackend.write(expectedHash)`. Clients race on save,
   and the losers get conflicts. Not chosen.
7. **The server saves on its own.** It would change the save UX for everyone. Not chosen.
8. **Global undo** (undo the last change on the file, whoever made it). It surprises users when two
   people type. Not chosen.
9. **No autosave on shared files** (only explicit actions save them). It keeps the dirty marker
   meaningful for everyone. Not chosen: the project owner keeps autosave (2026-11-29).
10. **The host is whoever connects from loopback.** Simpler, but every guest becomes host through
    a tunnel or a local proxy. Not chosen (2026-11-29).

## Consequences

- **One replica.** The channels live in the server process, so all the sessions of a project must
  reach the same server. Scaling out needs routing by project id. The projects folder is on the
  pod's disk anyway.
- **Storage.** `DATA_DIR` grows with the shared docs. Saving compacts them, and deleting a file
  removes its doc, except that unsaved changes are kept (with the trash entry, or as a "deleted on
  disk" entry).
- **Local only for now (#230):** a hosted editor refuses `collab.document`, `collab.awareness`
  and `collab.files` with `FORBIDDEN`, so the client does not subscribe there and keeps opening files
  as before. It turns on
  once updates are applied in a worker with a time limit: today one doc's edits run on the thread
  that serves everyone.
- **Hosted disk:** the hosted editor declares no volume (`nanoforge.yaml`). `DATA_DIR` and the
  projects folder are on the pod's own disk, so a pod rescheduling loses both: the docs change
  generation, and saved work not yet pushed is gone. A volume is phase 14's call.
- **Saves carry everyone's text.** A save, Play, or someone's autosave writes a collaborator's
  unfinished line.
- **Disk changes merge, with a notification.** A git checkout of another branch merges into open
  shared docs. Revisit if users lose work this way.
- **Changed rule:** `AGENTS.md` says an operation "never writes a file behind an open document".
  For a shared file, the open document is the shared doc. #231 updated the rule.
- **Work items** (all built):
  - #230: relay, channels, limits, doc storage and generations, server save, disk merge, and
    delete (trash) and rename handling on the server;
  - #231 must treat each error as the contract says: `UNAVAILABLE` (the doc or project was loaded
    again, or the connection was too slow): subscribe again and sync; `CONFLICT` (another
    generation): the unsaved-text rule; `BAD_REQUEST`, `FORBIDDEN`, `PAYLOAD_TOO_LARGE`,
    `TOO_MANY_REQUESTS` (refused: don't resend the same message, subscribe again). It waits longer
    between tries while `UNAVAILABLE` comes back: a store that keeps failing ends everyone's
    stream at each edit. The handshake sends the refused edit again, so a doc refused twice with
    `PAYLOAD_TOO_LARGE` can't sync: keep its text aside for the user and join with a new doc. #233
    does the same for `collab.awareness`.
  - #231: Monaco binding, `DocumentService.edit` and every save caller on shared docs, the
    unsaved-text rule, actions on save as a minimal diff, delete and rename in the code editor, the
    Files panel mark, and the `AGENTS.md` rule;
  - #232: remote operations in the history, operation undo through Yjs, and refusing an undo that
    deletes a file someone has open;
  - #233: presence and its accessibility;
  - #365: LOCAL host link and guests, the required token, closing guest sockets, display names and
    the share flow.
- **Check under Bun,** not only in the Node unit tests: `yjs` and `lib0` on the server, and the
  WebSocket messages.
