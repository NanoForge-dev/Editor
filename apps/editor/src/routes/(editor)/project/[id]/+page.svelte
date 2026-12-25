<script lang="ts">
  import { goto, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { onDestroy, untrack } from 'svelte';
  import { CoreServices, type Disposable, errorCodeOf } from '@nanoforge-dev/editor-kernel';
  import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
  import {
    LayoutControllerToken,
    Workbench,
    type WorkbenchContext,
    WorkbenchServiceToken,
    setupWorkbench,
  } from '@nanoforge-dev/editor-ui';

  import Loading from '$lib/editor/Loading.svelte';
  import { getEditor } from '$lib/editor/editor-context';
  import {
    type ErrorAction,
    type ErrorDescription,
    errorMessage,
  } from '$lib/editor/error-description';
  import PresenceList from '$lib/presence/PresenceList.svelte';
  import ProjectSetup from '$lib/project/ProjectSetup.svelte';
  import GuestJoin from '$lib/share/GuestJoin.svelte';

  const editor = getEditor();
  /**
   * Leaving the project screen (the brand link, Back, another page) closes the project: its
   * plugins, its runtime and its game stop with it.
   */
  onDestroy(() => editor.projects.close());
  let workbench = $state<WorkbenchContext & Disposable>();
  let error = $state<ErrorDescription>();
  /** A hosted project whose repository was never pushed: its setup page. */
  let setup = $state<{ name: string; pushOnly: boolean }>();

  let stage = $state({
    step: 'Opening project',
    description: 'Connecting to the project on the editor server.',
    progress: 0.1,
  });
  /** A guest of a shared editor that has not picked its name yet: it can't load the project. */
  const joining = editor.session.guest && !editor.session.user;
  /** Bumped to retry opening the project. */
  let attempt = $state(0);

  const back: ErrorAction = { label: 'Back to projects', run: () => goto('/') };
  const retry: ErrorAction = {
    label: 'Try again',
    run: () => {
      error = undefined;
      attempt++;
    },
  };

  /** Why the project could not open, and what the user can do about it. */
  const describe = async (reason: unknown, id: string): Promise<ErrorDescription> => {
    const detail = errorMessage(reason);
    switch (errorCodeOf(reason)) {
      case 'NOT_FOUND': {
        const recent = await editor.projects.recent().catch(() => []);
        const known = recent.find((project) => project.id === id);
        return known
          ? {
              title: `${known.name} is not open anymore`,
              hint: 'The editor server was probably restarted. Open the project again to continue.',
              detail,
              actions: [
                {
                  label: `Reopen ${known.name}`,
                  primary: true,
                  /** Through /load: it explains a folder that moved, and asks before trusting. */
                  run: () =>
                    goto(
                      `/load?${new URLSearchParams('path' in known.ref ? { path: known.ref.path } : { gatewayId: known.ref.gatewayId })}`,
                    ),
                },
                back,
              ],
            }
          : {
              title: 'This project is not open',
              hint: 'Open it from the project list.',
              detail,
              actions: [{ ...back, primary: true }],
            };
      }
      case 'UNAUTHORIZED':
        return {
          /** "Expired" only for a user who was signed in: a visitor never was (as on /load). */
          ...(editor.session.user
            ? {
                title: 'Your session expired',
                hint: 'Sign in again on NanoForge, then come back to this page.',
              }
            : {
                title: 'Sign in to open this project',
                hint: 'Sign in on NanoForge, then come back to this page.',
              }),
          detail,
          actions: [
            ...(editor.session.loginUrl
              ? [
                  {
                    label: 'Sign in',
                    primary: true,
                    run: () => void (location.href = editor.session.loginUrl!),
                  },
                ]
              : []),
            retry,
          ],
        };
      case 'UNAVAILABLE':
        return {
          title: "Can't reach the editor server",
          hint: 'Check that the editor server is still running, then try again.',
          detail,
          actions: [{ ...retry, primary: true }, back],
        };
      default:
        return {
          title: 'The project could not be opened',
          hint: 'Try again, or go back to the project list.',
          detail,
          actions: [{ ...retry, primary: true }, back],
        };
    }
  };

  /**
   * `?tour=<id>` (the tutorial): starts that tour once the workbench is up, then forgets it. It
   * runs with the workbench it belongs to, whose disposal stops the tour: a separate effect would
   * start it before the previous project's workbench is disposed, which would stop it again.
   */
  const startTour = (created: WorkbenchContext) => {
    const tour = untrack(() => page.url.searchParams.get('tour'));
    if (!tour) return;
    const url = new URL(page.url);
    url.searchParams.delete('tour');
    replaceState(url, page.state);
    created.tours.start(tour);
  };

  $effect(() => {
    const id = page.params.id!;
    void attempt;
    let disposed = false;
    let created: (WorkbenchContext & Disposable) | undefined;
    let provided: Disposable[] = [];

    const start = async () => {
      if (joining) return;
      /** Asked with the load, not before it: a local editor asks nothing. */
      const [state, project] = await Promise.all([
        editor.session.mode === 'ONLINE'
          ? editor.rpc.api(ProjectsContract).setupState({ id })
          : undefined,
        editor.projects.load(id, (current) => {
          stage =
            current === 'model'
              ? {
                  step: 'Reading the project',
                  description: 'Loading the nanoforge.config files and finding the apps.',
                  progress: 0.25,
                }
              : {
                  step: 'Loading files',
                  description: 'Listing the project files and updating the local cache.',
                  progress: 0.55,
                };
        }),
      ]);
      if (state?.needed) {
        if (!disposed) setup = { name: project.model.get().location, pushOnly: state.pushOnly };
        return;
      }
      stage = {
        step: 'Restoring your layout',
        description: "Reading this project's editor settings and panel layout.",
        progress: 0.85,
      };
      await new Promise<void>((resolve) => {
        const unsubscribe = editor.projectSettings.subscribe((attached) => {
          if (attached !== id) return;
          queueMicrotask(() => unsubscribe());
          resolve();
        });
      });
      const recent = await editor.projects.recent().catch(() => []);
      if (disposed) return;
      created = setupWorkbench({
        shell: editor.shell,
        services: editor.services,
        extensions: editor.services.get(CoreServices.Extensions),
        commands: editor.services.get(CoreServices.Commands),
        contextKeys: editor.services.get(CoreServices.ContextKeys),
        settings: editor.settings,
        history: editor.history,
        logger: editor.services.get(CoreServices.Logger).getLogger('workbench'),
        activate: (event) => editor.plugins.activateByEvent(event),
        knownUser: recent.some((project) => project.id !== id),
      });
      provided = [
        editor.services.provide(LayoutControllerToken, created.layout),
        editor.services.provide(WorkbenchServiceToken, created.workbench),
      ];
      workbench = created;
      startTour(created);
    };
    start().catch(async (reason: unknown) => {
      const description = await describe(reason, id);
      if (!disposed) error = description;
    });
    return () => {
      disposed = true;
      created?.tours.stop();
      for (const registration of provided) registration.dispose();
      created?.dispose();
      workbench = undefined;
      setup = undefined;
    };
  });
</script>

{#if workbench}
  <Workbench context={workbench}>
    {#snippet brand()}
      <a
        class="brand"
        href="/"
        onclick={(event) => {
          event.preventDefault();
          void goto('/');
        }}>NanoForge</a
      >
    {/snippet}
    {#snippet presence()}
      <PresenceList services={editor.services} />
    {/snippet}
  </Workbench>
{:else if error}
  <Loading {error} />
{:else if joining}
  <GuestJoin />
{:else if setup}
  <ProjectSetup
    id={page.params.id!}
    name={setup.name}
    pushOnly={setup.pushOnly}
    ondone={() => {
      /** Loaded again: the copy loaded with the setup page has none of the new files. */
      editor.projects.close();
      attempt++;
    }}
  />
{:else}
  <Loading step={stage.step} description={stage.description} progress={stage.progress} />
{/if}

<style>
  .brand {
    margin-right: var(--nf-space-2);
    color: var(--nf-color-text);
    font-weight: 600;
    text-decoration: none;
  }
</style>
