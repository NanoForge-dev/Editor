<script lang="ts">
  import { Menubar } from 'bits-ui';

  import MenuEntries from '../../components/MenuEntries.svelte';
  import type { MenuEntry } from '../../components/menu-entry.type';
  import { getWorkbenchContext } from '../workbench-context';
  import { resolveMenu } from '../menu/resolve-menu';

  interface Props {
    id: string;
    title: string;
    /** The bar's one Tab stop; the bar owns it, so it survives menus that come and go. */
    tabStop: boolean;
    /** Its menu opened: it becomes the Tab stop. */
    onactivate: () => void;
  }

  const { id, title, tabStop, onactivate }: Props = $props();
  const context = getWorkbenchContext();
  let open = $state(false);
  let items = $state<MenuEntry[]>([]);
  /** Opened by hover while another menu was open: the click that follows keeps it open. */
  let openedOnEnter = false;
  /** Where a click or focus outside the bar went: the menu gives the focus there on close. */
  let outside: Element | null = null;

  /**
   * shortcut: the handlers below wrap bits-ui 2.19.5 internals (held there by Editor #285): the
   * trigger's onpointerenter/onpointerdown props, the open on enter being synchronous, and Menubar
   * content that does not spare its own trigger. Recheck them on a bits-ui bump.
   */
  type Handler<E extends Event> = (event: E) => void;

  const leftBar = (target: Element) => {
    outside = target.closest('[role="menubar"]') ? null : target;
  };
  /** The menu traps the focus, so the field clicked outside lost it: give it back. */
  const FOCUSABLE = 'input, textarea, select, button, a[href], [tabindex], [contenteditable]';

  $effect(() => {
    if (open) items = resolveMenu(context, id);
  });
</script>

<Menubar.Menu
  onOpenChange={(value) => {
    open = value;
    if (!value) openedOnEnter = false;
    if (value) {
      outside = null;
      onactivate();
    }
  }}
>
  <Menubar.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        class="menu-button"
        tabindex={tabStop ? 0 : -1}
        data-menu={id}
        onpointerenter={(event) => {
          const wasOpen = open;
          (props.onpointerenter as Handler<PointerEvent>)(event);
          openedOnEnter = !wasOpen && open;
        }}
        onpointerdown={(event) => {
          if (openedOnEnter && event.button === 0) {
            openedOnEnter = false;
            return;
          }
          (props.onpointerdown as Handler<PointerEvent>)(event);
        }}>{title}</button
      >
    {/snippet}
  </Menubar.Trigger>
  <Menubar.Portal>
    <Menubar.Content
      class="nf-popover nf-menu"
      align="start"
      sideOffset={2}
      onInteractOutside={(event) => {
        const target = event.target as Element;
        /** bits-ui spares only a dropdown's own trigger: a click on this title is not outside. */
        if (target.closest(`[data-menu="${CSS.escape(id)}"]`)) event.preventDefault();
        else leftBar(target);
      }}
      onFocusOutside={(event) => leftBar(event.target as Element)}
      onCloseAutoFocus={(event) => {
        if (!outside) return;
        event.preventDefault();
        outside.closest<HTMLElement>(FOCUSABLE)?.focus();
        outside = null;
      }}
    >
      <MenuEntries {items} />
    </Menubar.Content>
  </Menubar.Portal>
</Menubar.Menu>

<style>
  .menu-button {
    height: 24px;
    padding: 0 var(--nf-space-2);
    border: 0;
    border-radius: var(--nf-radius-control);
    background: transparent;
    color: var(--nf-color-text-muted);
    cursor: default;
  }
  .menu-button:hover,
  .menu-button[data-state='open'] {
    background: var(--nf-color-hover);
    color: var(--nf-color-text);
  }
</style>
