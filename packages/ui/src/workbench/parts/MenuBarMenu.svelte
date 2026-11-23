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
  let trigger = $state<HTMLElement | null>(null);
  let content = $state<HTMLElement | null>(null);
  /** Clicked outside the bar while the menu was open. */
  let outside: Element | null = null;
  /** Focused outside the bar while the menu was open (Monaco focuses a sibling of the click). */
  let focusTarget: HTMLElement | null = null;

  /**
   * shortcut: the handlers below wrap bits-ui 2.19.5 internals (held there by Editor #285): the
   * trigger's onpointerenter/onpointerdown props, the open on enter being synchronous, and Menubar
   * content that does not spare its own trigger. Recheck them on a bits-ui bump.
   */
  type Handler<E extends Event> = (event: E) => void;

  const inBar = (target: Element) =>
    Boolean(trigger?.closest('[role="menubar"]')?.contains(target));
  const forget = () => {
    outside = null;
    focusTarget = null;
  };
  /** The menu traps the focus, so what was clicked outside lost it: give it back. */
  const CLICK_FOCUSABLE = [
    'input:not(:disabled)',
    'textarea:not(:disabled)',
    'select:not(:disabled)',
    'button:not(:disabled)',
    'a[href]',
    '[tabindex]',
    '[contenteditable]:not([contenteditable="false"])',
  ].join(', ');

  $effect(() => {
    if (open) items = resolveMenu(context, id);
  });

  $effect(() => {
    if (!open) return;
    const onfocusin = (event: FocusEvent) => {
      const [target] = event.composedPath();
      if (target instanceof HTMLElement && !content?.contains(target) && !inBar(target))
        focusTarget = target;
    };
    document.addEventListener('focusin', onfocusin, true);
    return () => document.removeEventListener('focusin', onfocusin, true);
  });
</script>

<Menubar.Menu
  onOpenChange={(value) => {
    open = value;
    if (!value) openedOnEnter = false;
    if (value) {
      forget();
      onactivate();
    }
  }}
>
  <Menubar.Trigger bind:ref={trigger}>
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
      bind:ref={content}
      class="nf-popover nf-menu"
      align="start"
      sideOffset={2}
      onInteractOutside={(event) => {
        const target = event.target as Element;
        /** bits-ui spares only a dropdown's own trigger: a click on this title is not outside. */
        if (target.closest(`[data-menu="${CSS.escape(id)}"]`)) event.preventDefault();
        else outside = inBar(target) ? null : target;
      }}
      onEscapeKeydown={forget}
      onCloseAutoFocus={(event) => {
        const target = focusTarget ?? outside?.closest<HTMLElement>(CLICK_FOCUSABLE);
        forget();
        if (!target) return;
        event.preventDefault();
        target.focus();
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
