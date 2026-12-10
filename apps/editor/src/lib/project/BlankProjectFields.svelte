<script lang="ts">
  import { Select, Switch } from '@nanoforge-dev/editor-ui';

  /** The `nf new` questions of a blank project. */
  interface Props {
    language: 'ts' | 'js';
    server: boolean;
    strict: boolean;
  }

  let { language = $bindable(), server = $bindable(), strict = $bindable() }: Props = $props();
</script>

<label class="field">
  <span>Language</span>
  <Select
    label="Language"
    value={language}
    items={[
      { value: 'ts', label: 'TypeScript' },
      { value: 'js', label: 'JavaScript' },
    ]}
    onchange={(value) => (language = value)}
  />
</label>
<div class="inline">
  <Switch label="Multiplayer (adds a server app)" bind:checked={server} />
  <span>Multiplayer (adds a server app)</span>
</div>
<div class="inline">
  <Switch label="Strict TypeScript" bind:checked={strict} />
  <span>Strict TypeScript</span>
</div>

<style>
  .field {
    display: grid;
    gap: var(--nf-space-1);
    color: var(--nf-color-text-muted);
  }
  .inline {
    display: flex;
    align-items: center;
    gap: var(--nf-space-2);
  }
</style>
