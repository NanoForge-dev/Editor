<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { nanoforgeDark, nanoforgeLight, themeDeclarations } from '@nanoforge-dev/editor-ui';

  import Loading from '$lib/editor/Loading.svelte';

  /**
   * Unknown addresses (and load errors) show here, outside the editor layout: in the look of the
   * startup and `/load` errors, with a way back to the project list.
   */
  const missing = $derived(page.status === 404);

  /**
   * No editor runs here, so no theme service: the page takes the system's light or dark theme
   * (the default `appearance.theme`), as `/kit` does.
   */
  $effect(() => {
    const root = document.documentElement;
    const light = matchMedia('(prefers-color-scheme: light)').matches;
    root.setAttribute('style', themeDeclarations(light ? nanoforgeLight : nanoforgeDark));
    return () => root.removeAttribute('style');
  });
</script>

<svelte:head>
  <title>{missing ? 'Page not found' : 'Error'} — NanoForge</title>
</svelte:head>

<Loading
  error={{
    title: missing ? "This page doesn't exist" : 'Something went wrong',
    hint: missing
      ? 'Check the address, or go back to the project list.'
      : 'Go back to the project list and try again.',
    detail: missing ? undefined : page.error?.message,
    actions: [{ label: 'Back to projects', primary: true, run: () => goto('/') }],
  }}
/>
