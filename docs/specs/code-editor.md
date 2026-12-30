# Code editor plugin (`@nanoforge/code-editor`)

Requirements session: 2026-09-26. Built-in plugin in `plugins/code-editor`, the first of phase 9.

## Goal

Edit a game's code in the editor like in an IDE: Monaco on a `Script` main screen, with the project's types, the engine's types and the diagnostics of the code worker.

## Decisions

| Topic       | Decision                                                                                                                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Editor core | **Monaco** (lazy-loaded with the plugin). Its TypeScript worker is fed the project files and the `.d.ts` of imported packages.                                                                                                                     |
| Files       | **All text files.** TS/JS get full language support; JSON, Markdown, CSS, YAML, `.env` and other text get syntax highlighting. Binary files go to other document editors.                                                                          |
| Layout      | **Tabs and split view**: up to two editor groups side by side on the `Script` screen, each with its own tabs.                                                                                                                                      |
| Saving      | **Explicit save** (`Ctrl+S`, save all), with dirty markers on tabs. Unsaved changes survive a reload: they are kept locally until saved or reverted, per user in a hosted editor.                                                                  |
| Formatting  | **The project's Prettier**, with its config and plugins, run by the local editor server. Hosted editors never run project code: they use a bundled Prettier and the JSON/YAML config only (`.prettierrc`, `.prettierrc.json`, `.prettierrc.yaml`). |
| Navigation  | **Go to definition** across project files and into `@nanoforge-dev/*` declarations, which open read-only.                                                                                                                                          |
| Conflicts   | A file that changes on disk while it has unsaved edits shows a **"Changed on disk" banner** with _Compare_ (side-by-side diff), _Keep mine_ and _Load disk version_. Files without unsaved edits reload silently.                                  |

## Settings (IntelliJ-like)

| Key                                                                | Default             | Scopes           | Meaning                                                                                                     |
| ------------------------------------------------------------------ | ------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `codeEditor.autoSave.afterDelay`                                   | `false`             | all              | Save when no key was pressed for `autoSave.delayMs`.                                                        |
| `codeEditor.autoSave.delayMs`                                      | `1000`              | all              | Delay of the above.                                                                                         |
| `codeEditor.autoSave.onFocusLoss`                                  | `false`             | all              | Save when the editor loses focus, on tab switch or when the window is left (IntelliJ "frame deactivation"). |
| `codeEditor.onSave.format`                                         | `false`             | all              | Reformat with Prettier on save ("Actions on Save").                                                         |
| `codeEditor.onSave.organizeImports`                                | `false`             | all              | Organize imports of TS/JS files on save.                                                                    |
| `runtime.saveBeforePlay`                                           | `true`              | all              | Play saves every open document first.                                                                       |
| `codeEditor.fontSize`, `codeEditor.minimap`, `codeEditor.wordWrap` | 13, `true`, `false` | account, machine | Display.                                                                                                    |

Autosave and the actions on save apply to every save path (explicit, delayed, focus loss, before Play).

## Extension points

- `codeEditor.sidePanels` (added in phase 10, for the ECS plugin's _Component_ panel): `{ id, title, icon, when, component }`. A collapsible panel beside the editor group, toggled from the editor's toolbar, shown when `when` matches the active file (context key `codeEditor.activeFile`).

## Commands and shortcuts

- `codeEditor.open(path, { line?, column?, group? })`: opens a file in a tab. This is also the command of the plugin's `documentEditors` contribution, so `documents.open` in the core (double click in Files) reaches it.
- `codeEditor.save` (`Mod+S`), `codeEditor.saveAll` (`Mod+K S`; `Mod+Alt+S` opens Settings, like IntelliJ), `codeEditor.revert`.
- `codeEditor.format` (`Shift+Alt+F`), `codeEditor.organizeImports` (`Shift+Alt+O`).
- `codeEditor.splitRight` (`Mod+\`), `codeEditor.closeTab` (`Alt+W`: browsers keep `Ctrl+W` for themselves; middle click also closes a tab).
- Undo and redo stay Monaco's own while the editor is focused (phase 4 decision), except on a shared file, where they undo this tab's typing only (see Shared documents). Edits made by other plugins through `DocumentService` go to the open Monaco model.

## Integration with the core

- Each Monaco model is registered as an `OpenDocument` in `DocumentService`: dirty state, save (optimistic concurrency with the file hash), revert.
- Diagnostics: TS diagnostics come from the code worker (`DiagnosticsService`) and are shown as Monaco markers. Monaco's own TypeScript diagnostics are turned off (the code worker's include syntax errors), so there is a single TypeScript checking the project. Monaco's TypeScript still provides completions, hovers, go to definition and rename, from the project files and the imported packages' declarations (`exports` resolved like the game's build).
- Core additions:
  - `documents.open(path)` command, which picks the best `documentEditors` entry and runs its `command`;
  - a `documentEditors` manifest contribution (declared statically, so opening a file activates the plugin);
  - `DocumentService.saveAll`;
  - a `code.format` RPC.
- Files panel: double click opens the file through `documents.open`, replacing the temporary `code.check`.

## Shared documents (ADR 0008, #231)

In a local editor (`session.mode === 'OFFLINE'`), a project file opens as a `SharedEditorDocument` (`src/document/shared-editor-document.ts`) bound to its shared doc (`SharedDocuments` and `SharedDocument` in `packages/code/src/collab`). A file the server refuses to share (binary, too large, a hosted editor) opens as an `EditorDocument`, as before.

- **Binding (our own, not `y-monaco`):** local model changes go to the doc as edits (`SharedDocument.change`); remote ones come into the model too, with each editor's selections moved by `offsetAfter` (an insert at the cursor leaves it in place). A model whose length differs from the doc's after a remote change takes the doc's text again. Monaco keeps one line ending per model: a doc with mixed ones takes LF by deleting its CRs (two tabs deleting the same CRs is harmless, where inserts would be there twice), and edits from `DocumentService` take the doc's line ending.
- **Undo (#232):** the model's `undo` and `redo` are the doc's (`src/document/shared-undo.ts`), so Ctrl+Z reverts only what was typed in this tab: not what others did, nor an operation (`DocumentService.edit`, format and organize imports included), which is undone from the file's history. An undo is applied to the model and moves the focused editor's cursor to it. When the file is deleted on disk, Monaco's own undo comes back, down to the text of that moment. The typing history goes with the doc, about 5 s after nothing in the tab uses it.
- **Replacing text** (format, revert, the browser store, a resync): as the changed lines (`textEdits`, from `textHunks`), never one hunk from the first change to the last, which would replace what others type between them.
- **Saves:** every save asks the server (`save` on `collab.document`), after the actions on save. While the doc is not connected a save fails with a message, before those actions; an automatic one waits for the connection instead. Format and organize imports pass `basedOn` (the `fingerprint` of the text they read), so an edit typed meanwhile makes them fail instead of overwriting it. Dirty is the doc's: its text's sha1 against the hash of the last `welcome`, `saved` or `merged`.
- **Closing:** no "Save changes?" for a shared file (its text stays with the doc, and Discard would revert everyone's edits). `revert` edits the changed lines to the disk text.
- **Browser store:** written only while the doc is not connected (at the drop if this tab typed, then at each pause), as the text and a copy of the Yjs doc (`SharedDocument.copy`), and deleted by the tab that wrote or took it once a connection has stayed up for 3 s: the server may refuse an update after the `sync`. There is one entry per file for all the tabs of the browser, changed in one transaction (`_store`): what another tab typed is merged in when it is based on the same file and doc, dropped when the doc has it already, else it becomes one more text to choose from. At open, once the store is read, nothing is done when the doc already has it (`SharedDocument.combine`). Else it is merged (same generation, `SharedDocument.merge`, which repeats nothing) or its text applied as the changed lines when its base hash is the doc's current one and the doc is clean (others may have typed during the read), else it is a `shared` conflict (**Keep mine** / **Take the shared one**), kept in the store until chosen. A doc of another generation, or edits refused twice, set the old text aside the same way; until the new doc is there (its first `sync`) the old one stays the text shown, edited and kept. Several texts can wait for a choice (`asides` in the entry, beside the text typed offline): the banner asks for one at a time, and saving fails until the last is chosen. A tab asks only about the texts it found at open or set aside itself, an answer removes the text from the store (a tab still asking about it may put it back: asking twice loses nothing), and a question ends by itself once the doc has the text (`AsideText.copy`).
- **Disk:** a merged change is a notification (`host.merged`); a deleted file detaches the document (a dirty one keeps its text with the "deleted on disk" conflict). Detached, saving writes the file with the hash this tab last wrote or accepted (`null` at first): a file back on disk since the delete gives the disk conflict (**Compare**, **Keep mine**, **Load disk version**), and a file someone else wrote since makes the save fail, so it never overwrites a change unseen. The tab does not join the new shared doc of a file back on disk: reopen it. A rename (`moved` on `collab.document`, or the changes on disk, whichever comes first) follows the file once: the doc moved with it, and the new document merges the old one's copy (`takeOver`), so text the server never got comes along; when it can't be merged it is a `shared` conflict, after those not resolved yet, which come along too.
- **Presence (#233):** the other tabs' cursors and selections are drawn with name labels (`src/presence/remote-cursors.ts`, ADR 0008 → Presence).
- **Operations:** `DocumentService.edit` and `applyEdits` on a file not open here go through its shared doc when `collab.files` lists it (open in a session, or unsaved), then ask the server to save, as a backend write did. `getText` reads that doc too. Each `edit` is one operation: the other tabs that have the file open list it in its history with its label (`applyEdits` has none, so it is not listed). While the server is away, `edit`, `applyEdits` and `getText` on such a file fail with `UNAVAILABLE` (`SharedDocuments.join`) instead of waiting for it.
- Known limits: operations of others are listed only when received live (those made while disconnected come merged); the client does not check its text against the hash of `saved` for divergence it did not cause.

## Out of scope (later)

- Debugger and breakpoints (needs the runtime inspector work, phase 11).
- Git gutter and blame (git plugin, 11.4).
- Refactorings beyond rename and organize imports; snippets.

## Done when

- Browser tests:
  - open a file;
  - edit, see the dirty marker, save (the file changes on disk);
  - reload with unsaved edits and get them back;
  - go to definition into `@nanoforge-dev/core`;
  - see a TS error as a marker.
- Format uses the project's Prettier config in pong-network.
- A disk change during an unsaved edit shows the banner, and _Compare_ opens a diff.
- Autosave and actions-on-save settings work as described.
