<script lang="ts">
  import { untrack } from 'svelte';

  import TopBar from '../../src/workbench/parts/TopBar.svelte';
  import type { WorkbenchContext } from '../../src/workbench/workbench-context';
  import { setWorkbenchContext } from '../../src/workbench/workbench-context';

  const { workbench }: { workbench: WorkbenchContext } = $props();
  /** A context is set once, at mount. */
  setWorkbenchContext(untrack(() => workbench));
</script>

<TopBar layout={{ screens: [], activeScreen: undefined } as never} />
