<script lang="ts">
  import { errorCodeOf } from '@nanoforge-dev/editor-kernel';
  import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
  import { Button, Select, Tabs } from '@nanoforge-dev/editor-ui';

  import { getEditor } from '$lib/editor/editor-context';
  import { errorMessage } from '$lib/editor/error-description';

  import BlankProjectFields from './BlankProjectFields.svelte';

  /**
   * The setup page of a hosted project whose repository was never pushed: a blank project or a
   * default template, made by the editor server and pushed as the repository's first commit.
   */
  interface Props {
    id: string;
    name: string;
    /** Its files are made and committed: only their push is left. */
    pushOnly: boolean;
    /** The project is set up: open it. */
    ondone: () => void;
  }

  const { id, name, pushOnly, ondone }: Props = $props();
  const projectsApi = getEditor().rpc.api(ProjectsContract);

  let tab = $state<'blank' | 'template'>('blank');
  let blank = $state({ language: 'ts' as 'ts' | 'js', server: true, strict: true });
  /** The default templates; null when none can be offered (the Template tab is hidden). */
  let templates = $state<{ name: string }[] | null>(null);
  let template = $state('');
  let busy = $state(false);
  let error = $state<string>();

  $effect(() => {
    projectsApi
      .templates(null)
      .then((list) => {
        templates = list?.templates.length ? list.templates : null;
        template = templates?.[0]?.name ?? '';
      })
      .catch(() => (templates = null));
  });

  const create = async () => {
    if (busy) return;
    busy = true;
    error = undefined;
    try {
      await projectsApi.initialize(
        tab === 'template' && templates
          ? { id, kind: 'template', template }
          : { id, kind: 'blank', ...blank },
      );
      ondone();
    } catch (reason) {
      /** Set up meanwhile (another tab, or commits pushed elsewhere): open what it holds. */
      if (errorCodeOf(reason) === 'CONFLICT') ondone();
      else error = errorMessage(reason);
    } finally {
      busy = false;
    }
  };
</script>

<main class="setup" aria-labelledby="setup-title">
  <p class="brand">NanoForge</p>
  <h1 id="setup-title" tabindex="-1" {@attach (title) => title.focus()}>Set up {name}</h1>
  {#if pushOnly}
    <p class="muted">
      The project is ready; only sending it to GitHub is left. Its first commit could not be pushed
      to the repository last time.
    </p>
  {:else}
    <p class="muted">
      The project's repository is empty. Choose how to start: the editor makes the files and pushes
      them to the repository as its first commit.
    </p>
  {/if}
  <form
    class="form"
    onsubmit={(event) => {
      event.preventDefault();
      void create();
    }}
  >
    {#if templates && !pushOnly}
      <Tabs
        label="Start from"
        items={[
          { id: 'blank', label: 'Blank project' },
          { id: 'template', label: 'Template' },
        ]}
        active={tab}
        onchange={(next) => (tab = next as typeof tab)}
      />
    {/if}
    <div
      hidden={pushOnly}
      class="panel"
      role={templates ? 'tabpanel' : undefined}
      aria-label={templates ? (tab === 'blank' ? 'Blank project' : 'Template') : undefined}
    >
      {#if tab === 'template' && templates}
        <label class="field">
          <span>Template</span>
          <Select
            label="Template"
            value={template}
            items={templates.map((item) => ({ value: item.name, label: item.name }))}
            onchange={(value) => (template = value)}
          />
        </label>
      {:else}
        <BlankProjectFields
          bind:language={blank.language}
          bind:server={blank.server}
          bind:strict={blank.strict}
        />
      {/if}
    </div>
    <p class="muted" role="status">
      {busy
        ? pushOnly
          ? 'Pushing the first commit…'
          : 'Making the project and pushing its first commit…'
        : ''}
    </p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="buttons">
      <Button variant="primary" type="submit" aria-disabled={busy}
        >{pushOnly ? 'Push to GitHub' : 'Create project'}</Button
      >
    </div>
  </form>
</main>

<style>
  .setup {
    display: grid;
    align-content: center;
    gap: var(--nf-space-3);
    width: min(480px, calc(100vw - 32px));
    min-height: 100vh;
    margin: 0 auto;
  }
  .brand {
    margin: 0;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  h1 {
    margin: var(--nf-space-2) 0 0;
    font-size: var(--nf-font-size-lg);
    font-weight: 600;
  }
  .form,
  .panel {
    display: grid;
    gap: var(--nf-space-3);
  }
  .field {
    display: grid;
    gap: var(--nf-space-1);
    color: var(--nf-color-text-muted);
  }
  .muted {
    margin: 0;
    color: var(--nf-color-text-muted);
  }
  .error {
    margin: 0;
    color: var(--nf-color-danger);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
  }
</style>
