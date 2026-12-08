<script lang="ts">
  import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
  import type { MethodInput } from '@nanoforge-dev/editor-rpc';
  import { Button, Checkbox, Dialog, Input, Select, Tabs } from '@nanoforge-dev/editor-ui';

  import { getEditor } from '$lib/editor/editor-context';

  import BlankProjectFields from './BlankProjectFields.svelte';

  type CreateInput = MethodInput<typeof ProjectsContract, 'create'>;

  interface Props {
    open: boolean;
    /** What runs while the project is made; the dialog can't close meanwhile. */
    busy?: string;
    error?: string;
    oncreate: (input: CreateInput) => void;
    onclose: () => void;
  }

  let { open = $bindable(), busy, error, oncreate, onclose }: Props = $props();

  const projectsApi = getEditor().rpc.api(ProjectsContract);
  /** A value no template name can take (names have no slash). */
  const CUSTOM = 'custom/';
  const PART = /^(?!\.{1,2}$)[\w.-]+$/;

  let tab = $state<'blank' | 'template'>('blank');
  let draft = $state({
    name: '',
    language: 'ts' as 'ts' | 'js',
    server: true,
    strict: true,
    install: true,
    packageManager: 'npm' as 'npm' | 'pnpm' | 'yarn' | 'bun',
  });
  /** The default templates; null when none can be offered, undefined until known. */
  let templates = $state<{ name: string }[] | null>();
  /** The template picked; empty: the first default one, else a custom one. */
  let choice = $state('');
  let custom = $state('');
  const selected = $derived(choice || (templates?.[0]?.name ?? CUSTOM));

  $effect(() => {
    if (!open || templates !== undefined) return;
    projectsApi
      .templates(null)
      .then((list) => (templates = list?.templates.length ? list.templates : null))
      .catch(() => (templates = null));
  });

  const nameError = $derived(
    draft.name && !/^[a-z0-9][a-z0-9-]*$/.test(draft.name)
      ? 'Use lowercase letters, digits and dashes'
      : undefined,
  );
  const customParts = $derived(custom.trim().split('/'));
  const customError = $derived(
    custom.trim() &&
      !(
        customParts.length >= 2 &&
        customParts.length <= 3 &&
        customParts.every((part) => PART.test(part))
      )
      ? 'Write org/repo or org/repo/template'
      : undefined,
  );
  const template = $derived(
    tab === 'blank' ? undefined : selected === CUSTOM ? custom.trim() || undefined : selected,
  );
  /** A custom template's dependencies are installed once the project is trusted. */
  const isCustom = $derived(tab === 'template' && selected === CUSTOM);
  const ready = $derived(
    !!draft.name && !nameError && (tab === 'blank' || (!!template && !customError)),
  );

  const submit = () => {
    if (!ready || busy) return;
    const { language, server, strict, ...common } = draft;
    oncreate(
      tab === 'blank'
        ? { ...common, language, server, strict }
        : { ...common, template, ...(isCustom && { install: false }) },
    );
  };
</script>

<Dialog
  bind:open
  beforeclose={() => !busy}
  {onclose}
  title="New project"
  description="Creates a NanoForge game workspace with nf new."
>
  <form
    class="create"
    onsubmit={(event) => {
      event.preventDefault();
      submit();
    }}
  >
    <label>
      <span>Name</span>
      <Input
        bind:value={draft.name}
        placeholder="my-game"
        invalid={!!nameError}
        aria-describedby={nameError ? 'new-project-name-error' : undefined}
      />
    </label>
    {#if nameError}<p class="error" id="new-project-name-error" role="alert">{nameError}</p>{/if}
    <Tabs
      label="Start from"
      items={[
        { id: 'blank', label: 'Blank' },
        { id: 'template', label: 'Template' },
      ]}
      active={tab}
      onchange={(id) => (tab = id as typeof tab)}
    />
    <div class="panel" role="tabpanel" aria-label={tab === 'blank' ? 'Blank' : 'Template'}>
      {#if tab === 'blank'}
        <BlankProjectFields
          bind:language={draft.language}
          bind:server={draft.server}
          bind:strict={draft.strict}
        />
      {:else}
        {#if templates === undefined}
          <p class="status" role="status">Loading the templates…</p>
        {:else if templates}
          <label>
            <span>Template</span>
            <Select
              label="Template"
              value={selected}
              items={[
                ...templates.map(({ name }) => ({ value: name, label: name })),
                { value: CUSTOM, label: 'Custom template' },
              ]}
              onchange={(value) => (choice = value)}
            />
          </label>
        {/if}
        {#if selected === CUSTOM}
          <label>
            <span>Custom template</span>
            <Input
              bind:value={custom}
              placeholder="org/repo or org/repo/template"
              invalid={!!customError}
              aria-describedby="custom-template-note{customError ? ' custom-template-error' : ''}"
            />
          </label>
          {#if customError}
            <p class="error" id="custom-template-error" role="alert">{customError}</p>
          {/if}
          <p class="note" id="custom-template-note">
            A template's code runs on this computer, and the project opens in restricted mode:
            install its dependencies once you trust it.
          </p>
        {/if}
      {/if}
    </div>
    <label>
      <span>Package manager</span>
      <Select
        label="Package manager"
        value={draft.packageManager}
        items={[
          { value: 'npm', label: 'npm' },
          { value: 'pnpm', label: 'pnpm' },
          { value: 'yarn', label: 'yarn' },
          { value: 'bun', label: 'bun' },
        ]}
        onchange={(value) => (draft.packageManager = value)}
      />
    </label>
    {#if !isCustom}<Checkbox label="Install dependencies" bind:checked={draft.install} />{/if}
    <p class="status" role="status">{busy ? `${busy}…` : ''}</p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="buttons">
      <Button
        onclick={() => {
          if (busy) return;
          open = false;
          onclose();
        }}>Cancel</Button
      >
      <Button variant="primary" type="submit" disabled={!ready}>Create project</Button>
    </div>
  </form>
</Dialog>

<style>
  .create,
  .panel {
    display: grid;
    gap: var(--nf-space-3);
  }
  .create label {
    display: grid;
    gap: var(--nf-space-1);
    color: var(--nf-color-text-muted);
  }
  .status,
  .note {
    margin: 0;
    color: var(--nf-color-text-muted);
  }
  .note {
    font-size: var(--nf-font-size-sm);
  }
  .error {
    margin: var(--nf-space-2) 0 0;
    color: var(--nf-color-danger);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--nf-space-2);
  }
</style>
