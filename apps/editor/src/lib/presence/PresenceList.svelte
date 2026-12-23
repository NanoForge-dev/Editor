<script lang="ts">
  import type { Container } from '@nanoforge-dev/editor-kernel';
  import { PresenceToken, type PresenceUser } from '@nanoforge-dev/editor-project';
  import { PRESENCE_TEXT, presenceColor } from '@nanoforge-dev/editor-ui';

  import { announcePresence, describeTab } from './announce-presence';

  /** An announcement stays this long: the same sentence later is then told again. */
  const MESSAGE_MS = 5000;

  const { services }: { services: Container } = $props();
  // svelte-ignore state_referenced_locally
  const presence = services.observe(PresenceToken);
  let users = $state<readonly PresenceUser[]>([]);
  let own = $state(0);
  let message = $state('');

  $effect(() => {
    const current = $presence;
    if (!current) return;
    let clear: ReturnType<typeof setTimeout> | undefined;
    const stopUsers = current.users.subscribe((value) => (users = value));
    const stopClient = current.client.subscribe((value) => (own = value));
    const announcer = announcePresence(current.users, (text) => {
      message = text;
      clearTimeout(clear);
      clear = setTimeout(() => (message = ''), MESSAGE_MS);
    });
    return () => {
      clearTimeout(clear);
      announcer.dispose();
      stopUsers();
      stopClient();
      users = [];
      message = '';
    };
  });

  /** Alone on the project in this one tab: nothing to show. */
  const shown = $derived(users.reduce((count, { tabs }) => count + tabs.length, 0) > 1);

  const nameOf = (entry: PresenceUser) => (entry.you ? 'You' : entry.user.name);
  const tabsOf = (entry: PresenceUser) =>
    entry.tabs.map((tab) => (tab.client === own ? 'this tab' : describeTab(tab))).join('; ');
</script>

<div class="nf-visually-hidden" role="status">{message}</div>
{#if shown}
  <ul class="people" aria-label="People on this project">
    {#each users as entry (entry.user.id)}
      {@const name = nameOf(entry)}
      <li class="person" title="{name}: {tabsOf(entry)}">
        {#each entry.tabs as tab (tab.client)}
          <span
            class="tab"
            style:background={presenceColor(tab.color)}
            style:color={PRESENCE_TEXT}
            aria-hidden="true">{name.charAt(0).toUpperCase()}</span
          >
        {/each}
        <span class="name">{name}</span>
        <span class="nf-visually-hidden">: {tabsOf(entry)}</span>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .people {
    display: flex;
    gap: var(--nf-space-2);
    max-width: 40vw;
    margin: 0;
    padding: 0;
    overflow-x: auto;
    list-style: none;
    scrollbar-width: none;
  }
  .person {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
    max-width: 16ch;
  }
  .tab {
    flex: none;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    font-size: 10px;
    font-weight: 600;
    line-height: 16px;
    text-align: center;
  }
  .name {
    margin-left: 2px;
    overflow: hidden;
    color: var(--nf-color-text-muted);
    font-size: var(--nf-font-size-sm);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
