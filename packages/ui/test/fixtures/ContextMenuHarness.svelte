<script lang="ts">
  import ContextMenu from '../../src/components/context-menu.svelte';
  import type { MenuEntry } from '../../src/components/menu-entry.type';

  const { items }: { items: MenuEntry[] } = $props();
</script>

<ContextMenu items={() => items}>
  <p>Right-click here</p>
</ContextMenu>
