<script lang="ts">
  import { type FloatWindow, MIN_FLOAT } from '@nanoforge-dev/editor-layout';

  import Icon from '../../components/icon.svelte';
  import { getWorkbenchContext } from '../workbench-context';
  import DockStack from './DockStack.svelte';

  const { float }: { float: FloatWindow } = $props();
  const { workbench, layout, logger } = getWorkbenchContext();
  const uid = $props.id();
  /** Named after its active tab, as a screen reader lists windows. */
  const label = $derived.by(() => {
    const tab = float.stack.tabs.find((candidate) => candidate.instanceId === float.stack.active);
    if (!tab) return 'Floating panel';
    return `${workbench.descriptor(tab.widgetId)?.title ?? tab.widgetId} (floating)`;
  });

  let preview = $state.raw<{ x: number; y: number; width: number; height: number }>();
  let innerWidth = $state(Infinity);
  let innerHeight = $state(Infinity);
  let element = $state<HTMLElement>();
  /** How much of a window stays on screen however it was moved or the window resized. */
  const KEEP = { x: 80, y: 40 };
  const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  /**
   * Where the window is shown: its saved place, kept within reach (a window moved off the edge,
   * or saved on a larger screen, could otherwise only come back with Reset layout).
   */
  const rect = $derived.by(() => {
    const shown = preview ?? float;
    return {
      ...shown,
      x: clamp(shown.x, KEEP.x - shown.width, innerWidth - KEEP.x),
      y: clamp(shown.y, 0, innerHeight - KEEP.y),
    };
  });

  const save = (final: typeof rect, mode: 'move' | 'resize') =>
    layout
      .apply(
        { type: 'setFloatRect', floatId: float.id, rect: final },
        mode === 'move' ? 'Move window' : 'Resize window',
      )
      .catch((error: unknown) => logger.error('Window change failed', error));

  const track = (event: PointerEvent, mode: 'move' | 'resize') => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const start = {
      x: event.clientX,
      y: event.clientY,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
    const move = (e: PointerEvent) => {
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      preview =
        mode === 'move'
          ? { ...start.rect, x: start.rect.x + dx, y: Math.max(0, start.rect.y + dy) }
          : { ...start.rect, width: start.rect.width + dx, height: start.rect.height + dy };
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      const final = preview && rect;
      preview = undefined;
      if (final) void save(final, mode);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const ARROWS: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  /** A size after a key press: never below `min`, and never grown past `room`. */
  const resized = (size: number, delta: number, room: number, min: number) => {
    if (delta > 0) return Math.max(size, Math.min(size + delta, room));
    return delta < 0 ? Math.max(min, size + delta) : size;
  };
  /**
   * Arrow keys move or resize the window by 10 px (40 with Shift), from where it is shown, so
   * presses past an edge don't build up. Resizing changes only the pressed axis, capped at the screen
   * when it grows. Quick presses in a row (under half a second apart) are one undo step (`float:` key).
   */
  const nudge = (event: KeyboardEvent, mode: 'move' | 'resize') => {
    const arrow = ARROWS[event.key];
    if (!arrow || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const step = event.shiftKey ? 40 : 10;
    const [dx, dy] = [arrow[0] * step, arrow[1] * step];
    const { x, y, width, height } = rect;
    /** The window's layer starts below the top bar: `x` and `y` are within it. */
    const layer = element?.offsetParent?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const next =
      mode === 'move'
        ? { x: x + dx, y: y + dy, width, height }
        : {
            x,
            y,
            width: resized(width, dx, innerWidth - layer.left - x, MIN_FLOAT.width),
            height: resized(height, dy, innerHeight - layer.top - y, MIN_FLOAT.height),
          };
    preview = next;
    void save(rect, mode).then(() => {
      if (preview === next) preview = undefined;
    });
  };
</script>

<svelte:window bind:innerWidth bind:innerHeight />

<div
  bind:this={element}
  class="float"
  role="dialog"
  aria-label={label}
  data-float-id={float.id}
  style:left="{rect.x}px"
  style:top="{rect.y}px"
  style:width="{rect.width}px"
  style:height="{rect.height}px"
  style:z-index={100 + float.z}
  onpointerdowncapture={() => layout.raise(float.id)}
  onfocusin={() => layout.raise(float.id)}
>
  <DockStack stack={float.stack} floatId={float.id}>
    {#snippet leading()}
      <button
        type="button"
        class="grip"
        title="Move window"
        aria-label="Move window"
        aria-describedby="{uid}-keys"
        onpointerdown={(event) => track(event, 'move')}
        onkeydown={(event) => nudge(event, 'move')}
      >
        <Icon name="grip-vertical" size={14} />
      </button>
    {/snippet}
  </DockStack>
  <button
    type="button"
    class="resize"
    title="Resize window"
    aria-label="Resize window"
    aria-describedby="{uid}-keys"
    onpointerdown={(event) => track(event, 'resize')}
    onkeydown={(event) => nudge(event, 'resize')}
  ></button>
  <span id="{uid}-keys" hidden>Use the arrow keys, with Shift for bigger steps.</span>
</div>

<style>
  .float {
    position: absolute;
    overflow: hidden;
    border: 1px solid var(--nf-color-border-strong);
    border-radius: var(--nf-radius-float);
    box-shadow: var(--nf-shadow-float);
  }
  .grip,
  .resize {
    padding: 0;
    border: 0;
  }
  .grip {
    display: grid;
    background: transparent;
    place-items: center;
    width: 22px;
    flex: none;
    color: var(--nf-color-text-faint);
    cursor: move;
    touch-action: none;
  }
  .grip:hover {
    color: var(--nf-color-text);
  }
  .resize {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 14px;
    height: 14px;
    cursor: nwse-resize;
    touch-action: none;
    background: linear-gradient(135deg, transparent 50%, var(--nf-color-border-strong) 50%);
  }
</style>
