# NanoForge Editor v2 — notes for agents

The NanoForge editor, rewritten from scratch. The full plan, with status per phase, is `docs/rewrite-plan.md`. Specs per plugin are in `docs/specs/`, design decisions in `docs/adr/`. Read the plan section of the phase you work on before touching code.

## Working rules

- **Where to work.**
  - The checkout's branch changes with the work (`git branch --show-current`): start a branch of your own for new work rather than committing on the user's.
  - Never commit on the user's own branches or checkouts (`editor`, and `engine`, `loader`, `cli` next to it): use a worktree.
  - Never push or publish. That is the user's call.
- **Phases.**
  - The user advances phases explicitly ("move to phase N"). Don't start the next phase on your own.
  - Plugins (phases 9–11) always start with a **requirements session**: ask the user, write `docs/specs/<plugin>.md`, then build.
  - When a phase item is done, mark it ✅ in `docs/rewrite-plan.md` with a short summary of what was built.
- **Open questions** (see "Open design questions" below):
  - the `nf_modules` dependency model (install, imports, collisions: see ADR 0003's open questions).

  Ask the user before building anything that depends on them.

- **Repository standards follow the engine** (`../engine`, `origin/main`):
  - `package.json` fields in the engine's order (`$schema`, `name`, `version`, `description`, `keywords`, `homepage`, `bugs`, `license`, `contributors`, `files`, `main`, `module`, `types`, `exports`, `type`, `directories`, `repository`, `funding`, `scripts`, `dependencies`, `peerDependencies`, `peerDependenciesMeta`, `devDependencies`, `packageManager`, `engines`, `private`, `publishConfig`, `lint-staged`), dependencies sorted, Node 26 and pnpm 12;
  - every workspace has the engine's `README.md` (badges, About, Links, Contributing, Help), `LICENSE` and `.prettierignore`; published ones (`apps/editor`, `packages/sdk`, `tooling/vite-plugin`) also `CHANGELOG.md`, `cliff.toml` and `.cliff-jumperrc.json`;
  - each workspace has a `<group>:<name>` label (`.github/labels.yml`, `labeler.yml`, `issue-labeler.yml`) and a choice in the issue forms. A new workspace gets all of them;
  - the editor keeps single quotes (its Prettier override of the engine config).
- **Commits.**
  - Conventional commits, with the package or plugin name as scope: `feat(settings-ui): …`, `fix(ui): …`.
  - Commitlint rejects sentence case, and a subject starting with an acronym such as "JSON" counts as sentence case: write "json".
  - No `Co-Authored-By` line.
  - Split work into logical commits: core/SDK changes first, then the plugin.
  - Husky runs Prettier and ESLint on staged files.
- **Shell.**
  - `cp` is aliased interactive: use `command cp -f`.
  - Never `pkill -f` (it matches and kills its own shell): kill by PID.
  - zsh doesn't word-split `$var`: use `${=var}` in loops.
  - The shell cwd resets after each command: `cd` inside each command.
- **Ports.**
  - 5174 is the user's own dev server: don't touch it. Use `EDITOR_API_PORT` for another dev server.
  - The e2e tests use port 4790, and `e2e/online-signed-out.spec.ts` starts a hosted editor of its own on 4791, and `e2e/collaboration.spec.ts` one on 4792: each fails at once when something already answers there.

## Commands

```sh
pnpm install
pnpm turbo build --filter=@nanoforge-dev/editor...   # editor + every package and plugin it bundles
pnpm setup:check   # Node, pnpm, Bun, git, Chrome, a built engine and CLI: what is missing and how to get it
pnpm setup:engine  # clones and builds the engine and CLI CI pins (scripts/pinned-refs.json) into .engine/
pnpm lint          # prettier --check . + workspace standards (scripts/check-workspaces.mjs) + knip + eslint in every package
pnpm typecheck
CHROME=/usr/bin/google-chrome-stable pnpm test       # unit + Vitest browser tests (packages/ui and packages/project use CHROME)
CHROME=/usr/bin/google-chrome-stable pnpm test:coverage   # the same with coverage, failing under coverage-floors.json
node scripts/coverage-floors.mjs [--write]           # coverage per workspace; --write raises the floors
pnpm dev           # editor + built-in plugins in watch mode (hot reload)
pnpm examples [--from <examples checkout>] [--games a,b | --all] [--engine <engine checkout>]
                   # copies example games into .examples/ (ignored by git) and installs each copy's own deps
pnpm example <name>  # opens a copied game in the built editor, port 4800 (FS_ROOT=.examples)

# E2E: against the production build. Build first, and rebuild after every change.
cd apps/editor
CHROME=/usr/bin/google-chrome-stable \
NANOFORGE_ENGINE=../../../engine \
NANOFORGE_CLI=../../../cli \
npx playwright test [spec…] --reporter=line
pnpm e2e:last-failure   # error-context.md of the last failed test, its last frame in test-results/last-failure.jpeg
```

- **Run e2e with `E2E_WORKSPACE=.workspace-agent`** (`.workspace` or `.workspace-<name>`: anything else is refused, since the folder is wiped). The default `e2e/.workspace` is wiped at each run, and the user's dev server (`FS_ROOT=apps/editor`) may have its projects open. Specs take their paths from `e2e/workspace.ts`.
- The e2e run refuses a build older than the code (`e2e/check-build.ts`, names the newer file); `E2E_ALLOW_STALE=1` runs the old build anyway.
- The nightly run (`scripts/nightly.sh`, from the cloud-iac nightly image) installs the Node of `.nvmrc` when the image has another major, runs `test:coverage` in every package (their results added up in the report; no test at all is a failure), builds the editor with the example plugin and theme, then runs `apps/editor/playwright.nightly.config.ts`: Chromium only, the system one from `PLAYWRIGHT_LAUNCH_OPTIONS_EXECUTABLE_PATH`, no engine (the game tests skip).
- `E2E_REQUIRE_ENGINE=1` (CI) fails the run when the `game`, `my-first-game` or `breakout` copy is missing, instead of skipping their tests. Without `NANOFORGE_ENGINE`/`NANOFORGE_CLI`, the e2e prep uses `.engine/` when `pnpm setup:engine` made it, else `../engine`.
- The e2e games are test fixtures, never the engine's examples: `game` is `packages/server-core/test/fixtures/game` (the engine's pong-network example at 3.0.0, frozen, without its unit test) and `breakout` is `plugins/scene/test/fixtures/breakout`. Their `node_modules` are links to those of the engine's own e2e game (`<engine>/e2e/game`, root and `apps/*`), plus the engine libraries they use that it lacks (`network` at the game root, `scene` and `editor-lib` in breakout's client). An engine older than 3.0.0 has no `@nanoforge-dev/input/controller`, which `game` imports.
- **`pnpm examples`** (`scripts/examples.mjs`): the checkout is `--from`, else `NANOFORGE_EXAMPLES`, else `../examples`, asked for in a terminal when none is found. Examples are the folders of its `basics/`, `demos/` and `games/` that hold a `package.json`, except hidden ones (a `.data` game would replace `pnpm example`'s data folder). It copies (never links) the chosen ones into `.examples/<name>`, replacing a previous copy, without `node_modules`, `dist`, `.nanoforge` and symlinks (left out with a warning, never followed), then runs `pnpm install` in the copy. A copy with no `pnpm-workspace.yaml` gets one (`apps/*`, `libs/*`): without it, pnpm 12 installs it as a project of the editor's workspace and writes the editor's `pnpm-lock.yaml` (it ignores `--ignore-workspace`). `--engine`/`NANOFORGE_ENGINE` then links the engine checkout's libraries over the installed ones. Without a terminal, pass `--games` or `--all`.
- `apps/editor/test/examples/editor-native.spec.ts` (in `pnpm test`) runs the ECS and scene analyzers over every game in `.examples/`, and fails on what the editor can't model: analyzer problems, code-only entities, components or systems that resolve to no item, components that can't be edited, files of `components/` or `systems/` that hold no item. It is skipped when `.examples/` holds no game.
- Without `NANOFORGE_ENGINE`, the tests that play the game (runtime, the viewport's "while playing", some code-editor tests) are **skipped**, not failed. Check the skipped count.
- `NANOFORGE_CLI` (a built CLI checkout) is linked into the played game as its own CLI. Without it, the console test skips its source-map check (the game's published CLI writes no source maps).
- Contract tests (`test/contract` in `server-core`) run in `pnpm test` against the stand-ins (the registry's are in the CLI repository, `libs/registry/test/contract`, run by its `pnpm repo:test:unit`), and against a real API with `CONTRACT_*` variables (`docs/api/README.md`). Never run them against a real API yourself.
- `ANALYZE=1 npx vite build` (in `apps/editor`) prints the bundle analysis; `BENCH=1 npx playwright test` runs the startup measurements of `e2e/*.bench.ts` instead of the tests (`docs/performance.md`).
- `E2E_EXTRA_PLUGINS=<built plugin folder>` adds a dev plugin to the e2e editor.
- Unit tests fail on an unexpected `console.error` (`vitest.setup.ts`): a test that expects one spies on it (`vi.spyOn(console, 'error').mockImplementation(() => {})`).
- SDK public API snapshot: after adding SDK exports, run `cd packages/sdk && npx vitest run -u`, and check that the diff shows only what you added.
- E2E specs import `test` and `expect` from `./test` (`e2e/test.ts`), not from `@playwright/test`: its fixture fails a test when a page throws an uncaught error (known noise goes in its `IGNORED` list), and another stops the game a test leaves playing.
- **Never sleep to wait for a save:** `await saved(page)` (`e2e/helpers.ts`) waits for `data-nf-saved` on the page, set while no layout, panel state, settings write or account push is pending (`SettingsService.pending`; a debounce holds a pending save with `settings.hold()`).
- `/kit` (dev server only, 404 in a build) shows every kit component in both themes, and the floating layers' order over a dialog.
- E2E specs open projects with `openProject(page, path)` (`e2e/helpers.ts`): `/load?path=` asks before opening a folder that is not an exact recent path (a relative path always asks), and the helper answers **Trust and open**. A folder that can't be opened (missing, outside the root folder) gets its error without the prompt (`projects.locate`): go to `/load?path=` directly for it, not through `openProject`. Server and runtime unit tests open projects with `openTrustedProject` (`@nanoforge-dev/editor-server-core/testing`): a fresh data folder trusts nothing.
- The editor server answers only to loopback host names and `ALLOWED_HOSTS` (DNS rebinding guard): a dev server reached by another name needs it.
- `EDITOR_TOKEN` (off by default; `random` makes one per start): a local editor then answers only to a browser that opened the link it prints (`?token=`, which sets an HttpOnly cookie). Dev server and e2e run without it.
- LAN share (ADR 0008, #365): `LanShare` (`packages/server-core/src/share`) holds the host secret (`?host=`, printed at start), the guest token and the shared projects. Until a share starts, every session has full rights; the session that shares or opened the host link is the host, and while it is on any other session is a guest. `ProjectRegistry.get` gates guests through `mayEnter` (shared projects only), and a new RPC that opens or locates folders, trusts, runs or writes git, or uses the host's credentials must call `share.requireHost(session, what)`. `EditorServerOptions.listenOnLan(hostname, fromLan)` opens the second listener on the first private LAN address (`lanAddresses`, `apps/editor/server/main.ts`); the listener must hand every request to `fromLan` before the editor's `fetch` (Bun builds `request.url` from the Host header, so the URL can't tell listeners apart), or the host link works on the LAN. From `pnpm dev`, guests get the last built page (`apps/editor/dist/client`: run `pnpm build` first, and again to show them a change), never Vite's: its proxy, its own routes and the files it reads would go round the share's guards. e2e runs the built editor only, so try a share from `pnpm dev` by hand. The address and host link the dev server logs (port 5174) answer that build too: work on Vite's address. `share.track` runs last in `websocket.open`: it may close the socket, and Bun runs `close` synchronously. A guest's `projectLocal` settings go through the RPC store (`setupSettings({ guest })`), never the project's `local.json`, which is the host's: a new path that reads, writes or lists project files for a session takes them from `share.files(session, project)`, never `project.fs` (`fs.forGuests` refuses that file, and moving a folder that holds it). Guests' settings are under `DATA_DIR/settings/guests`, purged at start after 30 days unused; a guest's id is a hash of its `nf_editor_guest` cookie, the same after a restart. An app has one game server for every tab and guest: `startServer`/`stopServer`/`sendServer`, `status.servers` and the `server`/`bridge` runtime events carry the `run` of the tab that started it; a tab ignores the events of any other, and after a reconnection ends its game when its run is gone (`RuntimeService._resync`). Guest status is decided at the gate for the request (`admit(session, request)`: pass the request), and `start` closes the sockets opened before the share, as `stop` closes guests'. Tests: `packages/server-core/test/share`, `apps/editor/e2e/lan-share.spec.ts` (skipped without a LAN address). `ALLOW_REMOTE_OFFLINE` needs `EDITOR_TOKEN`: the server refuses to start without it. A guest's page is plain http on a LAN address, not a secure context: no `crypto.subtle`, `crypto.randomUUID`, `navigator.clipboard`, OPFS nor Web Locks there. Hash with the kernel's `digestHex`, never `crypto.subtle` directly, and guard the others.
- The editor's page has a Content Security Policy (`packages/server-core/src/http/shell-csp.ts`; inline scripts by hash, read from `index.html`). A local editor allows `'unsafe-eval'` (the engine's ECS is Emscripten WebAssembly, whose bindings compile strings); a hosted one does not, so `apps/editor/src/hooks.client.ts` runs zod jitless (its `new Function` probe would be reported as a violation). The e2e fixture fails a test on any CSP violation: a new kind of resource (another origin, a worker type) needs the policy changed with it.
- Hosted sessions: a page sends the user it was opened by (`x-nf-user`, `USER_HEADER`) on its RPC calls over HTTP, and non-public ones get `FORBIDDEN` once someone else is signed in (`session.info` is public; a call without the header is accepted; local editors don't check). Project grants belong to the user who opened the project (a new user or a sign-out drops them); refused tokens are not re-checked for a minute; a request only ever resolves against the tokens it presents (it waits for a pending check of the same tokens, or for another's check to end and then gets its own), and a request without tokens signs the session out even while a check is pending; a request whose check a sign-out, a drop or another check replaced gets a signed-out session of its own (not stored, the shared session untouched, no new API call), so it runs signed out; API calls time out after 15 s; over the session cap, anonymous sessions go first. `/rpc` bodies are capped at 100 MiB, folder zips are streamed (no trash, no `nf_modules`, 1 GiB at most), and trash entries older than 30 days go when a project opens. A hosted editor's git runs with `core.symlinks=false`: what it clones or pulls holds no link (a committed link becomes a plain file; a clone made before keeps its links).
- Hosted project setup (ADR 0009): a gateway project whose clone was never pushed (`projects.setupState`) opens on a setup page instead of the workbench; `projects.initialize` runs `nf new` (blank, or a template of `TEMPLATES_REPO`, default `NanoForge-dev/templates`, offered only when its manifest reads and `nf new --help` names `--template`), commits on `main` as the user and pushes that first commit, never forced: the hosted editor's only git write. A never-pushed clone with commits whose repository got commits meanwhile moves to `FS_ROOT/.nf-kept/` (never deleted) before the repository is cloned again. Custom templates (`org/repo[/template]`) are local only, and their projects open in restricted mode. The setup tests use a git wrapper (`GIT_PATH`, `test/mocks/setup-tools.ts`) that maps the mock's https remote to a local bare one.
- To debug a failed e2e test, `pnpm e2e:last-failure` (or read `test-results/<test>/error-context.md`, and the last frame of `trace.zip`). A minified Monaco stack: rebuild code-editor with `npx vite build --sourcemap --outDir <scratch>` (same file hashes) and map the frames with `@jridgewell/trace-mapping`.
- The CLI repo needs `pnpm --filter @nanoforge-dev/config build` before `pnpm build`, and `pnpm --filter @nanoforge-dev/schematics build` for `nf new` (its root build leaves the schematics out).

## Architecture in one screen

- **Monorepo:** pnpm + turbo. The app is a SvelteKit static SPA plus a Bun server, in Svelte 5 with runes only. Schemas use zod v4.
- `apps/editor`:
  - the shell (routes `/`, `/load?path=|gatewayId=`, `/project/[id]`, `/play`);
  - the server (`scripts/build-server.ts` bundles `dist/`, including `dist/plugins`);
  - the e2e tests.
- **`packages/*`** are source-only (`exports` → `src/index.ts`). Only `sdk` is really built.
  - `kernel`: DI (`createToken`, `Container`), `Disposable`, `Emitter`, `ObservableValue`, extension points, commands, context keys / `when`, plugin and package manifest schemas, resolver, `PluginHost` (`PluginHostToken`; `update()` swaps the plugin set when a project opens or closes).
  - `sdk`: **the only package plugins import**: `@nanoforge-dev/editor-sdk`, plus `@nanoforge-dev/editor-sdk/ui`.
  - `settings`: scopes default < account < machine < project < projectLocal; `AccountSyncStore` (`AccountSyncToken`).
  - `history`: per-context stacks, `goTo`, serialization, IndexedDB persistence of `file:*` contexts.
  - `layout`: a pure layout model and its operations.
  - `ui`: the kit (bits-ui), theme tokens, workbench renderer, extension points.
  - `code`: code worker, `DocumentService`, `JSON_SCHEMAS`.
  - `runtime`: build, client runner, server runner.
  - `protocol`: the engine bridge protocol, and the RPC contracts between the editor and its server.
  - `rpc`, `project`, `server-core` (fs, `.nfignore`, `nf_modules` read-only, plugin sources and package suggestions, git, cli, registry contract).
  - The registry client, folder registry, installer, and the project's packages list and lock are **not** here: they are `@nanoforge-dev/registry`, in the CLI repository (`libs/registry`), the same package `nf install` and `nf publish` use. `code`, `project`, `protocol` and `server-core` depend on it (catalog `libs`); the SDK bundles what it reaches of it. Its HTTP side follows the npm registry's routes (contract in `docs/api/registry.md`). Protocol and code import only its `/types` (zod schemas, no Node code).
- **`plugins/*`** are the built-in plugins, each with a `nanoforge.manifest.json` of `type: "plugin"`:
  - `code-editor` (Monaco)
  - `file-manager`
  - `viewport` (Game and Scene screens)
  - `history-panel`
  - `settings-ui`
  - `ecs` (its extension points: `ecs.sources`, `ecs.fieldEditors`, `ecs.paramPresets`, `ecs.entityActions`, whose `when` sees `ecsEntity` and `ecsComponent:<class>`; a component's layout warnings are diagnostics of source `@nanoforge/ecs`)
  - `console` (Console and Problems panels)
  - `command-palette` (the palette, and the Keyboard shortcuts page of Settings)
  - `inspectors` (Profiler, Network and World panels)
  - `git` (the VCS menu, the Commit and Git panels after IntelliJ's, status bar branch, file status marks)
  - `packages` (the Packages dialog, _File › Packages…_; the plugin marketplace is in `settings-ui`)
  - `scene` (the Scenes and Vars panels, for apps with `@nanoforge-dev/scene`; spec `docs/specs/scene.md`). It plugs into the ECS widgets through `ecs.sources`: they edit the selected scene's `setup` instead of `main`
- **`tooling/`**:
  - `vite-plugin`: builds plugins;
  - `example-plugin`: `@acme/hello`, the dev plugin loaded by the e2e tests;
  - `example-theme`: `@acme/ocean`, a theme plugin with no code (a theme, icons and an icon theme).
- **`plugins/scene/test/fixtures/breakout`**: a client-only test game made of scenes (`@nanoforge-dev/scene`, engine `modules/scene`), frozen: the scene unit goldens and `e2e/scene.spec.ts` pin its text. Its entities and systems all belong to scenes (`GameScene`), so the Scene screen and Hierarchy show none: use Play and the World panel.
- **Example games** live in the examples repository; `pnpm examples` copies them into `.examples/` (see Commands).
- **`examples/counter-plugin`**: a standalone plugin, outside the workspace, as `nf create plugin` writes it (the CLI command is in `../cli`).
- **`docs/docs`**: the user documentation and the plugin authoring guide (Mintlify pages). The release copies it to the `editor` folder of the docs site (`.github/nanoforge.json` → `docs`). `docs/docs/navigation.json` sets the sidebar order: every page must be listed in it, once. Link pages relative to the file (`../editor/play`); the sync makes them absolute.
  Screenshots are in `docs/docs/images`, taken on the engine's pong-network example (`create-project.png` shows the projects website, kept from the previous documentation; `init-project.png` is no longer used). The plugin guide walks through `examples/counter-plugin`.

### Manifests: packages and plugins (ADR 0003)

Everything in our registry has a `nanoforge.manifest.json` and a name `@scope/name`. There are two types, and they never mix: a package never holds a plugin.

- **`type: "package"`** (schema: `PackageManifestSchema` in kernel; full draft in `docs/drafts/item-schema.ts`):
  - installed in `<project>/nf_modules/@scope/name`, read-only;
  - `contents`: what it holds, any folder layout: `{ kind, path, export?, … }`, kinds core (`asset`, `type`…) or plugin-owned (`@nanoforge/ecs:component`). Code files it points to are item sources (components, systems…), documented with TSDoc; `items` (source files) is the older form, still read;
  - `include`: sub-manifests, folders (their manifest) or `.json` files, that **only describe contents** (no name, version, dependencies nor suggested plugins). Walk them with `readPackageContents` (`@nanoforge-dev/registry/types`), never scan folders. Includes stay inside the package (no `..`), 4 levels and 100 sub-manifests max;
  - `suggestedPlugins`: `["@scope/name"]` or `{ "@scope/name": "^1.0.0" }`. When a project opens, the editor names the missing ones in a notification (`plugins.suggestions`);
  - `libDependencies` (engine libs), `dependencies` (other packages), `npmDependencies`.
- **`type: "plugin"`** (schema: `PluginManifestSchema`, JSON schema `packages/kernel/schemas/plugin.schema.json`, regenerate with `pnpm --filter @nanoforge-dev/editor-kernel generate:schema`). Plugin sources, later ones shadowing earlier ones with the same name:

  | Source      | Where                                                                     | Loaded                     |
  | ----------- | ------------------------------------------------------------------------- | -------------------------- |
  | `bundled`   | `apps/editor/dist/plugins/@scope/name` (built-in plugins)                 | always                     |
  | `installed` | `~/.nanoforge/editor/plugins/@scope/name`                                 | in every project           |
  | `project`   | `<project>/.nanoforge/plugins/@scope/name`, URL `/plugins/project/<id>/…` | while that project is open |
  | `dev`       | local folders (`<path>/dist`), hot reloaded                               | always                     |

  A project plugin's server entry only runs in a local editor, never in a hosted one.

- **Items** (components, systems…) never have a lib-specific type. Lib data goes in owner objects keyed by the owner plugin's name: `"@nanoforge/ecs": { "type": "component" }`. Only that plugin parses it. Core formats (manifest, item, element) must stay lib-agnostic.
- **Shared libraries** (ADR 0004): `libs/<name>` workspace members of `type: "lib"` (no manifest, never published) hold components and systems shared by client and server; side is per item. Apps import them by package name (`@pong-network/shared/components/player`) through the root `tsconfig.json` `paths`; installed packages the same way. An app **uses** a library when its `nanoforge.config` `libs` lists it (paths relative to the app, the CLI's field; `AppModel.libraries`). Every change also writes the app's `package.json` dependency; when they disagree `libs` wins and the project shows a warning. A library nobody mentions goes to every app. `libs` are never engine libraries (those come from `package.json`), and is only offered the items of the libraries it uses. The Project screen manages apps and libraries through `packages/project/src/workspace/` (add, rename, remove, "Used by"; one undo step each, history context `project`). In the UI say **Shared library**, **Installed package** and **Engine library**, never a bare "lib".
- **Meta** of items is generated by the editor into `.nanoforge/editor/cache/meta/`, never published, never written next to sources. (Planned for phase 10.3.)
- The CLI (`nf install`, `nf publish`) still uses `scope/name` and the old types: ignore it until the user asks.
- The registry's contract is the API's (`../api/docs/registry.md`, summed up in `docs/api/registry.md`): npm's packument with `dist.tarball`, versions with `contents`/`kinds`/`manifests`, multipart publish.

### Plugin mechanics (ADR 0001)

- **Build.** Plugins are built with `tooling/vite-plugin`: `base: './'`, and shared modules (the Svelte runtime and the SDK) are rewritten to `globalThis.__nanoforge_editor_shared__.require(...)`. Plugins **must be in runes mode**.
- **CSS.** CSS is extracted to `<name>.css` (`build.lib.cssFileName`). Load it in `activate()` with `context.resolveAsset(...)` + `StyleServiceToken.inject(context.name, css)`.
- **Settings keys** from the manifest are prefixed with the plugin name, e.g. `@nanoforge/viewport.maximizeOnPlay`.
- **Adding a built-in plugin:**
  1. copy the layout of an existing plugin (`package.json` with `build`/`dev`/`lint`/`typecheck`, `vite.config.ts`, `svelte.config.js`, `tsconfig.json`, manifest, `README.md`, `LICENSE`, `.prettierignore`);
  2. add it as a devDependency of `apps/editor` (it is then bundled and run as a dev plugin);
  3. its name is accepted as a commit scope automatically.
- **Plugins only import the SDK** (ESLint enforces it). If a plugin needs something from core, export it from the SDK: add a token in the owning package, provide it in `apps/editor/src/lib/editor/create-editor.ts`, re-export it, and update the snapshot.
- **Dialogs from a plugin:** mount a Svelte component with `mount`/`unmount` from a command (see `plugins/settings-ui/src/index.ts`).
- **Published SDK and vite-plugin (M7).**
  - They are versioned on their own and tagged `@nanoforge-dev/<name>@<version>` (the editor keeps bare `<version>` tags). CI runs the shared `NanoForge-dev/actions` v3 workflows, configured by `.github/nanoforge.json`: the `editor` group, and the `packages` group (the SDK and the vite-plugin, one at a time). _Release PR_ takes the group (and the package for `packages`), alpha the package; a `releases/editor@…` branch releases the editor (image and docs), a `releases/packages/…` one that package; betas run per package, each when its own code changed (`release.yml`, not the config's `betaOnMerge`).
  - The SDK bundles every editor package it reaches, and `@nanoforge-dev/registry` (tsdown `alwaysBundle`, subpaths included), so the published SDK does not depend on the registry package. `scripts/build-types.ts` emits the declarations they reach (Svelte components through svelte2tsx; the registry's are copied from its package's `dist`), rewrites their specifiers to relative paths, prunes the rest and type-checks what is left: a clash in emitted declarations, or an import of a package that is not published, fails the build.
  - `./ui` is published as types plus a stub whose exports throw when used (`scripts/build-ui-stub.ts`): plugins built with the vite-plugin take the editor's own module, and their unit tests mock it.
  - The acceptance test: `pnpm pack` both, install the tarballs in a copy of `examples/counter-plugin` outside the workspace, then svelte-check, `vite build`, and a node import of `/`, `/worker` and `/ui`.
- **Code editor side panels:** `codeEditor.open(path, { sidePanel: 'ecs.component' })` opens a file with that panel shown (_Edit layout_).
- **Kit helpers:** `saveAsFile(name, content, type)` hands the browser a file to save (exports of the Console, inspectors and settings).

### Folder trust (local editors)

- A local project's code runs only in a **trusted folder** (`TrustStore`, `DATA_DIR/trusted-folders.json`, by real path; seeded with the recent projects when first created). Trusted: `nanoforge.config.ts` is executed, project plugins load and their server entries run, builds, games, dependency installs, the project's Prettier and its git hooks run.
- An untrusted folder opens in **restricted mode**: the config is read statically (as in a hosted editor), project plugins stay out, Play explains why, git only reads (`GitService`: status, history, branches and stashes listed; the hosted hardening on (without `core.symlinks=false`: the user's own checkout keeps its links), every filter, diff and merge driver off whatever config sets it, so Git LFS files may show as modified, no lazy fetch or transport, submodules skipped; a config it cannot list in full, or a repository or work tree outside the folder (gitfile, `.git` link, `commondir`, object alternates, `core.worktree`, a linked worktree or submodule folder), refuses the command) and refuses every write or remote with `FORBIDDEN`, formatting uses the bundled Prettier. A sticky notification and `project.trust` offer **Trust this folder** (`projects.trust`, then the project reopens).
- Server gates go through `ProjectRegistry.assertTrusted(project, what)`; `OpenProject.trusted` and `ClientProject.trusted` carry the state. A new code path that runs project code needs the gate.
- `/runtime/<project>/…` (the build output) is served to trusted projects only, and only files that really lie inside the project (the output folder may be a link out of it).
- A `nanoforge.config` path (`dir.*`, `entryFile`, `editor.entryFile`, `out.dir`) must stay inside the project: an absolute path or one that leaves it drops that app, with an error diagnostic (the config of an untrusted folder chooses these).
- `plugins.list` never runs anything: the client calls `plugins.runProjectServers` with the project plugins that loaded.
- The editor shell is served with `frame-ancestors 'self'` / `X-Frame-Options: SAMEORIGIN`, so another site cannot frame it and get a click on **Trust and open**.

### Engine bridge (protocol v1)

- **The game registers it** (engine 2.0 and later): `app.use(new EditorLibrary())` from `@nanoforge-dev/editor-lib` (engine `modules/editor`). The engine's pong-network example didn't: the e2e `game` copy links the library from `NANOFORGE_ENGINE` and adds it (`scripts/engine-bridge.mjs`). A game without it plays with no bridge, and the editor offers **Add the editor library** (`addEditorLibrary` in `packages/project/src/workspace/editor-library.ts`).
- **The hello comes in the game's first tick**, after its `main` returned: the runtime waits for it a little (`helloTimeoutMs`, 1.5 s) before calling a game bridgeless, and re-checks on a late hello. The runtime tests' fake game (`server-core/test/fixtures/runtime/bridge-game.js`) greets the same way.
- **The engine sends `ecs-world` only when the world changed**: `RuntimeService.lastWorlds()` keeps the last one per game, for views that start listening while the game is paused.
- **Handshake:** `hello` → `welcome`, with features `frameStats`, `logs` (`{ values: true }` adds the logged values and the call site to `log` events), `networkTrace`, `ecsWorld` and `viewport` (the client's `ViewportState`: how game units map to its container, for drawing over the game).
- **Messages:**
  - commands: `pause`, `resume`, `step`, `stop`, `mute`;
  - event: `state`.
- **Events plugins read** (`RuntimeService.onEvent`), each sent only when its feature is asked for with `useFeatures`: `frame-stats`, `ecs-world`, `ecs-system-stats` (`ecsSystemStats`), `network-trace` and `network-stats` (`networkTrace`, with `maxBytes` for payload bytes), `viewport`. A new feature also goes in `mergeFeatures`, or it is silently dropped. Ask while a view is on screen (`WidgetInstance.visible`: a tab shown once stays mounted while hidden), not from activation: `mergeFeatures` takes the most demanding request.
- The engine's `EditorBridge` (`modules/editor/src/internal/editor-bridge.ts`) buffers the game's console output until `welcome`. The runtime service checks compatibility (legacy, older or newer engine).
- **Logs:** everything shown in the Console goes through `LoggerService`. The source name gives the group: `game:client`, `game:server`, `build:<app>`, `cli:<command>`, a plugin's name, anything else is the editor. Logged values use the `LogValue` tree, made by kernel `serializeLogValue` only: the client runner hands it to the game (`RunOptions.editor.serializeLogValue`), and the engine calls it when a line is logged. The engine has no serializer of its own.
- **Moving entities in the Game screen** (ECS plugin, `GameMoveOverlay.svelte`): the _Move entities_ tool (`ecs.moveInGame`) draws the scene shapes of the client's live entities over the game with the `viewport` mapping, and a drag is a live edit (`live.setField`), like the Scene's. graphics-2d's old drag (`DrawableCircle2D`… emitting `move-component`) was removed from the engine (`11f4c98`, breaking).
- **Collaboration (ADR 0008; relay #230, client binding #231, presence #233, undo #232):**
  - **Local editors only for now:** a hosted one (`ONLINE`) refuses `collab.document`, `collab.awareness` and `collab.files` with `FORBIDDEN` (`CollabService`, `enabled`), until updates are applied in a worker with a time limit. `EditorServerOptions.sharedEditing` switches it on for the hosted tests: keep them, they check the grants. Renames, deletes and restores go through `collab` in both.
  - Code: `packages/server-core/src/collab` (`CollabService` per server, `CollabProject` per open project: channels and saves, `ProjectDocs` in `project-docs.ts`: files and stored docs, `SharedDoc`, `DocStore`, `PresenceChannel`, `update-check.ts`), contract in `packages/protocol/src/collab` (`collab.document`, `collab.awareness`, `collab.files`, `unsavedTexts`, `recoverText`, and `text-hunks.ts`: the line diff the server merges disk changes with and the code editor replaces text with). Streams can now take client messages (`message`, `RpcSubscription.send`, `StreamSink.onMessage`, `maxMessageLength`, `RouterOptions.messageRate`: 600 burst, 200/s, a long message costs more) in `packages/rpc`. Tests use the `CollabTab` helper (a tab speaking `collab.document`), exported by `@nanoforge-dev/editor-server-core/testing`.
  - A doc is a `Y.Text` named `COLLAB_TEXT` in a `Y.Doc`. The server keeps a second doc, `_base`, holding the file as last read or written (`SharedDoc`). A change on disk is diffed (`textHunks`) and made on `_base`, then merged into the live doc like a concurrent edit, so unsaved text stays.
  - Docs are stored in `DATA_DIR/collab/<project>` (`DocStore`, synchronous: an update is stored before it is relayed, and a save is stored, with the hash it is about to write, before the file is written, so a restart finds its own text on disk, not a change). A save that fails must drop that mark (`failed`), or a later load takes an outside change for the save. After a stop, when the file is neither text, `savedAs` guesses by which one is closer; when it guesses that the file got the save, `load` keeps the saved text in `unsavedTexts`. A doc that cannot be read is set aside (`b-<file>`) and gets a new generation; clients never merge two generations (`CONFLICT` with the new one). A disk that fails to load a stored doc leaves it as it is.
  - **Presence (#233, local only):** `PresenceService` in `packages/project/src/presence` (subpath export `@nanoforge-dev/editor-project/presence-service`, loaded on demand; token `PresenceToken`, in the SDK), schema `presence.schema.ts`, palette `packages/ui/src/theme/presence-palette.ts`, UI in `apps/editor/src/lib/presence` (list, live region), remote cursors in `plugins/code-editor/src/presence`, marks in the file-manager and ECS plugins. Rules: one Yjs client per tab, the list groups by user, the server stamps `user`; sends throttled to 100 ms; a client sends only after the relay's first event (it greets even when alone); cursor labels are `aria-hidden`, the list carries the text; announce joins and leaves 3 s after the users change (a shorter drop says nothing), never moves; a new palette color must keep 3:1 on both themes and 4.5:1 for white text. The host's own tabs are one user ("You"); a guest of a LAN share (#365) shows under the name they joined with.
  - Rules: stamp the author on the server (`authorOf`), never take it from a message; file operations on the project (rename, delete, restore, save, load, disk merge) go through `CollabProject._run`, so `fs.implementation.ts` calls `collab`, not `fs`, for rename, delete and restore: a new path that moves or deletes files must do the same, or docs go stale; the server never saves on its own; a save writes with the doc's last known hash.
  - Limits: messages 4 MiB (document) and 64 KiB (awareness), a stored doc 16 MiB (`MAX_DOC_BYTES`; a file over half of it is not shared), the connection's rate, 500 streams per connection (`TOO_MANY_REQUESTS`), and 32 MiB waiting on all its two-way streams. An update may hold only plain text of `COLLAB_TEXT`, on edits the doc has, with 50,000 inserts at most and 4000 at one spot (`update-check.ts`); one that Yjs takes in part anyway puts the doc back to its stored state and ends the sender's stream only. A refused message (too large, too fast, not a Yjs update, another generation) ends that subscription with an error, not the socket: the client subscribes again. When a change can't be stored the doc is `broken`: every member gets `UNAVAILABLE` and joins again, to the stored doc. A save still writes the file when the store fails, and the store catches up with the next change or when the doc goes. Known limit: updates are applied on the server's main thread, so the caps fit honest edits and do not bound crafted ones; a worker with a time limit would. Yjs promises equal copies for the updates it makes itself, not for crafted ones, and a client does not rejoin when its text differs from the `hash` of `saved`: it only shows the file as unsaved.
  - **Client (#231):** `SharedDocuments` (per project, `collab.files` for the shared and unsaved paths) and `SharedDocument` (handshake, resubscribe with growing waits, server saves, dirty by sha1 against the last `welcome`/`saved`/`merged` hash) in `packages/code/src/collab`. They load Yjs, so they come from the `@nanoforge-dev/editor-code/collab` subpath (the main entry exports their types only), imported by `create-editor.ts` only when `session.mode === 'OFFLINE'`: a hosted editor never downloads Yjs. `DocumentService.shared` holds them; the code editor binds each open project file through `SharedEditorDocument` (spec `docs/specs/code-editor.md` → Shared documents). Never replace a shared text whole, nor as one prefix/suffix hunk: two tabs doing it repeat the text, and it moves the cursors and the typing of others inside the hunk; use `textEdits` (the changed lines, from `textHunks` in protocol). A fix two tabs may make at once must only delete (line endings: delete the CRs). Unsaved shared text outlives an e2e test (server `DATA_DIR`) and marks the Files rows (`scratch ●`): a test that leaves a file unsaved saves it at the end, and finds rows by the start of their name.
  - **Undo and history (#232):** `SharedUndo` (`packages/code/src/collab/shared-undo.ts`) has a `Y.UndoManager` for typing and one for operations. Typing is the code editor's `model.undo`; an operation is `SharedDocument.operate(label, run)`, and `DocumentService` keeps the `SharedOperation` in its history step. Rules: change a shared doc for an operation inside `operate` (outside it is typing, undone by Ctrl+Z); dispose an operation no step keeps; give it a label only for the others to list it (`onDidReceiveOperation` → `remoteEdit`, recorded, never undone). While the server is known to be away, `SharedDocuments.join` fails with `UNAVAILABLE` rather than wait (an edit on a file not open here would hang, unseen, and block the history); an edit whose save was already sent when the connection dropped still waits for its return. Once the doc is let go, or this tab overwrote the step's own text (`revertible` false: reverting would leave both texts), the step falls back to `rebaseEdits`. Typing steps end where Monaco calls `model.pushStackElement`. Never hand a stack item to a `Y.UndoManager` as it is: `leftOf` (`left-of-change.ts`) first finds all the pieces of its text, and leaves out the places something else took. The label is a client's text: show it, never trust it. A step that creates files undoes through `ProjectFs.undoCreate` (or `assertNotOpenElsewhere`, `collab.openElsewhere`), never `fs.delete`; in a composite, check before any other step is undone (`newScene`), and pass `dispose` on. A throwing undo fires `HistoryService.onDidFail`, which the app turns into a notification: don't report it twice.
  - Pitfalls: a message sent before the server's `welcome` is lost, and a protocol starts again from each `welcome`; awareness entries go when their stream ends, so a client sets its local state again after a reconnection; `awareness` takes one Yjs client id per connection and one entry per message; a stream with a `message` is never coalesced, and a client too slow is cut off with `UNAVAILABLE`, whichever of its streams adds past the limit; a session that loses its projects (`SessionStore.onDidRevoke`) is removed from every channel. The e2e (`apps/editor/e2e/collaboration.spec.ts`) runs the built server under Bun on port 4792; the unit tests in `packages/server-core/test/collab` run on Node.
- **Engine, loader and CLI:** the editor bridge (engine #445), the scene module (engine #447), the loader's editor IPC (loader #113) and `nf editor [path] --port` / `nf create plugin` (CLI #241, #242) are merged in their `main`. Use built checkouts of `../engine` and `../cli`.

## Conventions that matter

- **Source layout (ADR 0006, after the engine and the CLI):**
  - `src/` holds `index.ts` and kebab-case feature folders, each with its own `index.ts` in packages (none in plugins);
  - files are named after their main export, with kind suffixes (`.type.ts`, `.enum.ts`, `.exception.ts`, `.const.ts`), and `<variant>.<kind>.ts` for implementations (`memory.scope-store.ts`);
  - tests go in `test/` mirroring `src/`, as `*.spec.ts`, with shared helpers in `test/fixtures/`;
  - Svelte files are kebab-case when an `index.ts` re-exports them, PascalCase otherwise;
  - split a file past about 300 lines (a Svelte file's `<style>` not counted); state a split component held stays owned above any `{#if}` its parts sit under;
  - dialogs are opened by an `open-<name>-dialog.ts` next to them; a code worker entry is `src/worker/index.ts`.

- **Comments:** no `//` or `<!-- -->` comments in the code (ESLint `nanoforge/no-line-comments`), only `/** */` doc comments and tool directives (`eslint-disable`, `svelte-ignore`, `@ts-expect-error`, `prettier-ignore`). An empty `catch {}` is allowed (ESLint `allowEmptyCatch`).
- **UI text:** sentence case, plain verbs, and a button says what it does. Accessible names are how the e2e tests find things (`getByRole`), so give every control a label.
- **Svelte 5:**
  - Props read once (dialogs mounted once) need `// svelte-ignore state_referenced_locally`.
  - Wrap reads inside effects that also write state in `untrack` (to avoid "effect update depth exceeded").
  - Plain values that change outside Svelte are made reactive with a `revision` counter bumped by subscriptions, read with `void revision` in `$derived.by`.
  - Lint wants `SvelteSet`/`SvelteMap` for mutable collections. For a throwaway copy, disable `svelte/prefer-svelte-reactivity` on that line.
- **Docks (IntelliJ tool windows):** six slots (`bottom` is the bottom row's left part, `bottomRight` its right part). Their panels are icons in the left and right stripes (`ToolStripe.svelte`), and a docked stack shows only the active panel's header. Clicking the icon of a shown panel **hides its slot**: in e2e, use `showPanel`/`panelTab` (`e2e/helpers.ts`), never a bare click on a panel's tab. Floats keep a tab strip. A dock's icon shows before its plugin activates: built-in widget icons live in the kit (`icons.ts`).
- **Kit z-order:** dock 10 < float 100 < tour 1500 < dialog 2000 < menu 2500 < toast 3000. Menus, selects and tooltips must open above dialogs.
- **Menus:** an entry with `checked` set (true or false) is a toggle: a `menuitemcheckbox` with `aria-checked` and a check icon when on (`MenuEntries.svelte`, also used by `context-menu.svelte`). With `radio: true` it is one choice of several (`menuitemradio`: setting scopes, game resolutions). In e2e, find them by those roles, not `menuitem`. A manifest menu item's `checked` clause can read a setting with `config.<setting key>`, so its state shows before the plugin activates; the command still needs an `onCommand:` activation to work then.
- **Actions and shortcuts:**
  - An _action_ is a command with its arguments (`actionId`). The palette and the keymap page list `listActions`: titled commands, plus menu entries that give arguments.
  - A command that needs arguments sets `palette: false` (in `commands.register` or in the manifest), or it shows in the palette and does nothing.
  - A modifier twice is a double tap (`Shift Shift`, the IntelliJ preset's palette): a modifier pressed and released alone twice within 500 ms. A single tap never starts a chord.
  - A browser tab never gets Ctrl+T, Ctrl+N, Ctrl+Shift+N, Ctrl+W, Ctrl+F4 or Ctrl+F5 (and Linux browsers keep Alt+1…9): don't bind them, even in a preset.
  - Write default shortcuts with `Mod` (Ctrl, or Cmd on macOS). The keymap is layered: `KEYBINDINGS`, the preset, the account's `keymap.overrides`, this machine's. Edit lists with `setShortcut`, never by hand.
  - The kit's `Select` trigger is a `button` named by its label (not a `combobox`): `getByRole('button', { name: 'Preset' })`.

## Pitfalls already paid for

- **Monaco:**
  - Reuse existing models (`modelFor`), or you get "Cannot add model".
  - Use TS `moduleResolution` Bundler (100) so `@nanoforge-dev/*` types resolve.
  - Only `editor.focus()` when focus is free (body or inside the editor group), or a tab restored after a reload closes the menu the user just opened.
- **Splitters / pointer drags:** call `preventDefault()` on pointerdown. Otherwise Chrome fires `pointercancel` after the first move whenever the page has a selection.
- **Git:**
  - Every git command runs with `GIT_CEILING_DIRECTORIES` set to the parent of the project folder, and a project is a repository only if it has its own `.git`. The e2e project lives inside this repository: without that, a test would stage or commit the editor's own files.
  - The e2e git test creates its repository, a bare remote and a second clone under `e2e/.workspace`, and removes them before and after.
  - No default shortcut for an action that publishes (`Push`): shortcuts are caught before Monaco, and `Ctrl+Shift+K` is its "delete line".
  - A renamed file is two paths (`path` and `from`): commit and roll back both, or half of the rename stays staged.
  - Don't bind a single-stroke default that starts a chord (`Mod+K`): it hides `Mod+K S` and every user chord starting with it. `Commit…` has no default shortcut for that reason.
  - The editor writes `.nanoforge/editor/.gitignore` in a project: it shows as an untracked file. Assert on a specific file, not on a count of changes.
  - In a repository, tree rows of the Files panel end with a mark (`scratch •`): `expandFolders` (exact names) does not find them.
- **Stores updated in place and Svelte:** a `$derived` that returns the same object or array does not update what reads it. A store that plain code mutates (the inspectors' recorder) must hand views new arrays or a copy per revision.
- **A test that fails while the game plays** leaves the game server running, and the next test's server then exits at once. Stop the game in an `afterEach` (see `e2e/inspectors.spec.ts`), and read the first failure, not the cascade.
- **Overlays you mount yourself** (the palette): move the focus out of the overlay before removing it from the page. Removing the focused element leaves Chrome sending no key events to the page until the next click.
- **Dialogs:** the kit dialog is a flex column with `max-height: 70vh`, and its body scrolls. Size big dialog content to `calc(70vh - 120px)`.
- **Account scope in tests:**
  - Account settings are kept by the editor server across e2e tests (the data dir outlives browser contexts), and are pushed with a 500 ms debounce. A test that ends right after writing loses the push, and the next test sees stale values.
  - In tests, write to _This machine_ (per browser context), or restore the value and wait for "Account synced".
  - The Project scope writes `e2e/.workspace/pong/.nanoforge/editor/settings.json`: clean it up.
- **E2E state leaks:**
  - Tests share `e2e/.workspace` (a pong copy prepared by `e2e/prepare-workspace.mjs`) and the saved layout. Start with `resetLayout(page)`, and use `expandFolders` (both in `e2e/helpers.ts`).
  - If a test passes alone but fails in the full run, bisect by running pairs of specs.
  - A test that writes `.nanoforge/plugins` or `nf_modules` in the pong copy must remove them (`afterEach`, see `e2e/project-plugins.spec.ts`).
  - The e2e server reads its registry from `<workspace>/.registry` (`REGISTRY_DIR`, written by `prepare-workspace.mjs`). A test that publishes a version there, installs a user plugin (`.data/plugins`) or a package (`nanoforge.packages*.json`, `tsconfig.json` paths) puts everything back (see `e2e/marketplace.spec.ts`).
  - `nanoforge.manifest.json` is a build input of turbo (it was not until 2026-10-01: a manifest-only change kept the old bundle).
  - After changing a plugin manifest, rebuild it. `tooling/example-plugin` is not in the editor build filter: `e2e/prepare-workspace.mjs` builds it (and the example theme) at the start of each e2e run.
- **Server streams and the idle sweep:** when a subscription answers `error`, `RpcClient` deletes it for good (no retry, silent without `onError`). A stream keyed by a project (`fs.changes`, `projects.model`) errors with `NOT_FOUND` once the server's idle sweep closed the project, so give it an `onError` that, on `NOT_FOUND`, reopens the project (`ClientProject._reopen`: `recent` then `open`) and subscribes again (`ProjectFs.reattach`). It gives up and fires `ClientProject.onDidLose` on a definite answer: no recent entry, another id or trust, `NOT_FOUND`/`FORBIDDEN`/`UNAUTHORIZED` from a request of the reopen, or the project lost again while catching up or within 30 s of the last reopen. Any other failure (offline, timeout) leaves it to try again on the next loss. Nothing listens to `onDidLose` yet, so the tab stays as it was (the project page should show its "not open anymore" screen). A copy the server opened for a reopen given up stays open until the session's tabs are gone and the sweep runs: the projects contract has no close.
- **Installing folders and the file watcher:** a folder that appears through a rename is missed by the server's watcher (its content never reaches the client's file list, so the catalog does not see a new package). `installItem` writes files in place, the manifest last.
- **API features:** nothing of the NanoForge API beyond sign-in and projects is called unless listed in `API_FEATURES` (`settings`, `registry`). The real API (`../api`, read-only for us) has a registry (`../api/docs/registry.md`, the source of truth: align `docs/api/registry.md` with it, and `libs/registry` in the CLI repository) and no settings yet.
- **Account plugin list:** `plugins.account` is an account setting, and a local editor's account document lives on its own machine (no sign-in): the list does not travel between machines yet. Don't describe it as cross-machine.
- **Account plugin list in e2e:** installing a plugin _for me_ writes `plugins.account` in the account settings, which outlive tests. A test that installs one uninstalls it through the page (see `e2e/marketplace.spec.ts`), or the next tests get a sticky "not installed here" notification.
- **The compiler stays in the worker** (ESLint enforces it): main-thread code must not import `@nanoforge-dev/editor-code/engine` or the main entry of `@nanoforge-dev/editor-meta` for values (use `@nanoforge-dev/editor-meta/pure`). One such import puts ts-morph and TypeScript (7 MB) in the page chunk; `ANALYZE=1` shows the chain.
- **Scenes:**
  - The ECS finds a component by its class name: a component named like a class the bundle already has (graphics-2d's `Sprite`) is renamed by the bundler (`Sprite2`) and no longer matches its `name` field. Scene ids come from `SceneLibrary`'s `scenes` keys for the same reason.
  - A scene's `static parent` is read when its module is evaluated: the parent's module must not import its children (breakout's `run.ts` imports no scene).
  - Edits to a file open in the code editor change the open document, saved later: a multi-file operation saves what it changed (`DocumentService.save`), and never writes a file behind an open document (the document then can't be saved). For a shared file (ADR 0008, local editors) the open document is the shared doc: `DocumentService` edits it even when this tab has the file closed, and saves through the server.
  - E2E: `scene.spec.ts` runs on a breakout copy (`e2e/<workspace>/breakout`), made only when `NANOFORGE_ENGINE` has a built `modules/scene`. It snapshots and restores the client's sources.
- **Docs follow the code:** `docs/docs` (user docs, plugin guide) cite labels, shortcuts and APIs. After changing one, grep the docs for it.
- **Diagnostics of several apps:** each app with its own `node_modules` gets its engine types (asked per app, not once per package) and its own TypeScript program for diagnostics (`CodeEngine._checked`). One program for client and server made the client's type augmentations (`ctx.network`) apply to the server: false errors in Problems. Analyzers and transformers still use the single `project`.
- **Manual passes find what e2e does not** (2026-10-02, by driving Chrome through screenshots): binary files opened as text, a tab lost on rename, tabs cut off in a dock, `nf new` waiting on a prompt. Their regressions are in `e2e/manual-pass.spec.ts`.
  - `nf new` asks for everything it is not given, and the server has no terminal: pass every option (`--package-manager`, `--strict`…).
  - The focus context keys are set in a microtask after `focusin`/`focusout`, never during it: focus moves while Svelte renders, and subscribers that set component state would throw `state_unsafe_mutation`.
  - In `matchesGlob`, `**/` is folders only. As `.*` it made the dotfile pattern match every file with an extension.
  - A game server's stderr is a warning unless it reads like an error; blank output lines are dropped.
- **Inspector on documented components:** the ⓘ tooltips need a bits-ui `Tooltip.Provider`; the kit's `Tooltip` brings its own, because plugin widgets are mounted outside of any provider. The scene places an entity by a component named like a position, not by the first one with `x` and `y` (a `Velocity` has them too).
- **Formatting:** each workspace runs its own Prettier (`lint`, `format`, its `lint-staged`) with its own `.prettierignore`; the root one skips `apps/`, `packages/`, `plugins/` and `tooling/`. A folder Prettier must not touch (test fixtures: golden tests compare their text) goes in that workspace's `.prettierignore`.
- **Doc comments:** TypeScript counts a comment right after `(` or `,` as that token's trailing comment. Read param docs with `leadingDocComments` (editor-meta), not ts-morph's `getLeadingCommentRanges`.
- **Worker mirror:** it follows document changes asynchronously. `CodeService.analyze`/`transform` mirror the file's current text first; code that talks to the engine directly must too.
- **Theme in e2e:** `appearance.theme` defaults to `system` (light or dark as the system is), so `playwright.config.ts` sets `colorScheme: 'dark'`: the suite runs on the dark theme. A test of the light one emulates it (`page.emulateMedia`).
- **`when` clauses:** the left of `in` is a key, never a string (`'Position' in list` does not parse): give a key per member instead (`ecsComponent:Position`, like `engineLib:<name>`). Lists of contributions evaluate each `when` in a `try`, so one bad clause hides its entry, not the menu.
- **Saved layout and widget state in e2e:** they outlive a test (server-side, saved after 500 ms). A test that changes tabs or expands folders resets them at the end and waits before the page closes (see `e2e/ecs.spec.ts`).
- **Plugin activation order changes timing:** adding an `onStartup` plugin delays the others, which exposed focus races. Test the full suite after adding one.
- **Workspace changes (Project screen):**
  - The project is discovered again as soon as a `nanoforge.config.ts` or a `package.json` name changes, before the rest of an operation is written. Write what makes the change visible **last** (the workspace `packages`, the library's own name), and in e2e poll the files that follow a card.
  - A screen with no focusable content loses the undo target when its background is clicked: the Project screen's root has `tabindex="-1"`.
  - The e2e `pong` project has no `node_modules` (type errors, failing builds): never assert "No problems" there. `game` is the playable copy.
- **Runtime:**
  - Legacy engines without the bridge need the runner to send `{type:'started'}` after `main()`.
  - In Bun, use the global `process` for IPC (a namespace import breaks it).
  - The server worker exits on `disconnect`.
- **CLI:** `nf` delegates to the CLI installed in the project (`<cwd>/node_modules/@nanoforge-dev/cli/dist`), so `NF_CLI_PATH` does not change which build code runs for such a project.
- **Console filters and `e2e`:** the Console's group, source and level filters are widget state (saved server-side). A test that changes them puts them back and waits 900 ms.
- **User data in the browser:** undo histories (`nanoforge-history`) and unsaved edits (`nanoforge-code-editor`) have keys that start with `BrowserDataPrefixToken`: one per user of a hosted editor, empty on a local one (its keys must not change: they hold unsaved work). It is read once, when the page loads: asked again later, an expired session would answer nobody. A page reloads when it finds someone else signed in. When a user is signed in, `keepBrowserDataOf` (`packages/project/src/cache/browser-data.ts`) removes every other key of those databases: add a database of user data to its list.
- **Browser file cache (M8):** contents are kept by sha1 (`FileEntry.hash`, computed by the server's `FileHashes`, keyed by path, size, mtime, ctime and inode) in OPFS `nanoforge-editor/v2/<user>/blobs/`, and the cached tree is the path → hash index (`ProjectCaches`, `packages/project/src/cache`). Every OPFS read checks the bytes against their hash; a write is cached only when its hash is the server's. All IndexedDB stores of the cache open through `cache-db.ts` (one version). Several reads go through `fs.readMany` (`notModified` for current copies). Browser tests: `packages/project` `*.browser.spec.ts` (Chromium, Firefox; `BROWSERS=…,webkit`), e2e `cache.spec.ts` on Chromium and Firefox. RPC calls are HTTP POSTs (`/rpc/<contract>.<method>`): watch `request`, not WebSocket frames.
- **File manager:**
  - Fast repeated commands race: they run through a serialized queue.
  - After a drag and drop, focus goes back to the tree (`refocus`), so Ctrl+Z reaches the Files history rather than the layout.
  - `FILE_TEMPLATES` entries are offered where their `when` holds: it sees `fileFolder` and `appType` (`client`, `server`, `lib`, empty outside apps; `appAt` finds the app of a path). The ECS plugin's _Component_ and _System_ need an app.
- **Asset params:** an `@asset .png` param picks among the app's assets, written as the game loads them: the CLI copies the assets folder to the build's root, so `<assets>/textures/hero.png` is `/textures/hero.png`.

## Status (2026-12-29)

| Phase | Status                                                                                                                                                                                                                                                  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0–7   | Done                                                                                                                                                                                                                                                    |
| 8     | Done. The ECS/graphics-2d engine hooks (8.2/8.4) moved to phase 10. 8.7 became "open a project directly": `nf editor <path>` and `/load`                                                                                                                |
| 9     | Done: all five built-in plugins. Then: `@scope/name`, `plugin`/`package` split, project plugins, suggested plugins; last full e2e run 35/35                                                                                                             |
| 10    | Done: meta extractor and catalog, ECS plugin (hierarchy, inspector, param layout, Component panel, browser, systems, shared libraries, live mode, 2D scene, dragging inside the Game screen); last full e2e run 44/44                                   |
| 11    | Done: console + problems, command palette + keyboard shortcuts, inspectors, git (after IntelliJ's windows, VCS menu), marketplace (plugins in Settings, Packages dialog, on a folder registry), scene (Scenes and Vars panels); last full e2e run 73/73 |
| 12    | Done: `docs/api/` hand-off (registry after npm's routes, settings sync, account plugin list as a settings key), contract tests (stand-ins and `CONTRACT_*` targets), `API_FEATURES` flags; last full e2e run 60/60                                      |
| 13    | Done: plugin guide and `nf create plugin`, user docs, performance pass (compiler out of the page bundle), a v2 changelog (written, then removed). Released: editor 1.2.0, `editor-sdk` 1.0.0, `editor-vite-plugin` 1.0.0                                |
| 14    | Planned: hosted editor parity (sandboxed runtime, dependencies, networked games, push from a hosted editor beyond the first commit of project setup, ADR 0009). Until then the runtime stays off in ONLINE                                              |

### Open design questions (ask the user)

1. **Items (decided, ADR 0003).** See "Manifests: packages and plugins" above. Still open there: engine libs shipping items, inspector value hints, headless meta generation (imports, collisions, the packages list and sub-packages were settled by ADR 0004 and 0005).
2. **`nf_modules` / install (decided, ADR 0005).** The editor server installs packages read-only into `nf_modules/@scope/name`, side by side, one version each, from `nanoforge.packages.json` and its lock; plugins go to `~/.nanoforge/editor/plugins` or `<project>/.nanoforge/plugins`. To change a package, the user copies it into their own components.
   - The editor treats `nf_modules` as read-only (server, file manager, code editor): installing is the only way to change it. The rule follows links: a link to `nf_modules` (or to `.git`) cannot be written, renamed or deleted through the file API either.
   - Discovery goes through a catalog with providers (project packages and apps, `nf_modules`), never folder scans.
   - Still open: the real registry (contract handed off in `docs/api/registry.md`; the editor runs on a folder with `REGISTRY_DIR`, and calls the API's only with `API_FEATURES=registry`), whether engine libs stay on npm. The registry package moved to the CLI repository (`libs/registry`): the editor, `nf install` and `nf publish` use the same one.
