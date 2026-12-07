<script lang="ts">
  import { ContextMenu as BitsContextMenu } from 'bits-ui';
  import type { Snippet } from 'svelte';

  import MenuEntries from './MenuEntries.svelte';
  import type { MenuEntry } from './menu-entry.type';

  interface Props {
    /** Computed when the menu opens (entries can depend on the clicked element). */
    items: () => readonly MenuEntry[];
    /** The content, wrapped in a trigger element. */
    children?: Snippet;
    /**
     * Renders the trigger itself, spreading the given props on it, instead of wrapping `children`:
     * for an element that must stay a direct child of its parent (a tab in its tab list).
     */
    child?: Snippet<[{ props: Record<string, unknown> }]>;
  }

  const { items, children, child }: Props = $props();
  let entries = $state<readonly MenuEntry[]>([]);
</script>

<BitsContextMenu.Root onOpenChange={(open) => open && (entries = items())}>
  <BitsContextMenu.Trigger class={child ? undefined : 'nf-context-area'} {child}>
    {@render children?.()}
  </BitsContextMenu.Trigger>
  <BitsContextMenu.Portal>
    <BitsContextMenu.Content class="nf-popover nf-menu">
      <MenuEntries items={entries} />
    </BitsContextMenu.Content>
  </BitsContextMenu.Portal>
</BitsContextMenu.Root>
