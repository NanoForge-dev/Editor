<script lang="ts">
  import { ContextMenu as BitsContextMenu } from 'bits-ui';
  import type { Snippet } from 'svelte';

  import MenuEntries from './MenuEntries.svelte';
  import type { MenuEntry } from './menu-entry.type';

  interface Props {
    /** Computed when the menu opens (entries can depend on the clicked element). */
    items: () => readonly MenuEntry[];
    children: Snippet;
  }

  const { items, children }: Props = $props();
  let entries = $state<readonly MenuEntry[]>([]);
</script>

<BitsContextMenu.Root onOpenChange={(open) => open && (entries = items())}>
  <BitsContextMenu.Trigger class="nf-context-area">
    {@render children()}
  </BitsContextMenu.Trigger>
  <BitsContextMenu.Portal>
    <BitsContextMenu.Content class="nf-popover nf-menu">
      <MenuEntries items={entries} />
    </BitsContextMenu.Content>
  </BitsContextMenu.Portal>
</BitsContextMenu.Root>
