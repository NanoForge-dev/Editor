<script lang="ts">
  import { DropdownMenu } from 'bits-ui';

  import Icon from './icon.svelte';
  import MenuEntries from './MenuEntries.svelte';
  import type { MenuEntry } from './menu-entry.type';

  const { items }: { items: readonly MenuEntry[] } = $props();
</script>

{#snippet body(entry: MenuEntry & { kind: 'item' }, icon: string | undefined)}
  <span class="nf-menu-check" aria-hidden={entry.checked === undefined ? undefined : 'true'}>
    {#if icon}<Icon name={icon} size={14} />{/if}
  </span>
  <span class="nf-menu-label">{entry.label}</span>
  {#if entry.shortcut}<kbd class="nf-menu-shortcut">{entry.shortcut}</kbd>{/if}
{/snippet}

{#each items as entry, index (index)}
  {#if entry.kind === 'separator'}
    <DropdownMenu.Separator class="nf-menu-separator" />
  {:else if entry.kind === 'submenu'}
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger class="nf-menu-item" disabled={entry.disabled ?? false}>
        <span class="nf-menu-check"></span>
        <span class="nf-menu-label">{entry.label}</span>
        <Icon name="chevron-right" size={14} />
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="nf-popover nf-menu" sideOffset={2}>
        <MenuEntries items={entry.items} />
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>
  {:else if entry.checked !== undefined && entry.radio}
    <DropdownMenu.Item
      class="nf-menu-item"
      disabled={entry.disabled ?? false}
      onSelect={entry.onSelect}
    >
      {#snippet child({ props })}
        <div {...props} role="menuitemradio" aria-checked={entry.checked}>
          {@render body(entry, entry.checked ? 'check' : undefined)}
        </div>
      {/snippet}
    </DropdownMenu.Item>
  {:else if entry.checked !== undefined}
    <DropdownMenu.CheckboxItem
      class="nf-menu-item"
      checked={entry.checked}
      disabled={entry.disabled ?? false}
      onSelect={entry.onSelect}
    >
      {@render body(entry, entry.checked ? 'check' : undefined)}
    </DropdownMenu.CheckboxItem>
  {:else}
    <DropdownMenu.Item
      class="nf-menu-item"
      disabled={entry.disabled ?? false}
      onSelect={entry.onSelect}
    >
      {@render body(entry, entry.icon)}
    </DropdownMenu.Item>
  {/if}
{/each}
