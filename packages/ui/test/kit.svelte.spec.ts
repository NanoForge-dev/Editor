import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { page, userEvent } from 'vitest/browser';

import ColorPicker from '../src/components/color-picker.svelte';
import Dialog from '../src/components/dialog.svelte';
import Input from '../src/components/input.svelte';
import NumberInput from '../src/components/number-input.svelte';
import Select from '../src/components/select.svelte';
import Splitter from '../src/components/splitter.svelte';
import Switch from '../src/components/switch.svelte';
import Tabs from '../src/components/tabs.svelte';
import type { TreeNode } from '../src/components/tree-model';
import ContextMenuHarness from './fixtures/ContextMenuHarness.svelte';
import DialogHarness from './fixtures/DialogHarness.svelte';
import MenuHarness from './fixtures/MenuHarness.svelte';
import TreeHarness from './fixtures/TreeHarness.svelte';

/** The theme tokens aren't loaded here: a rule using an undefined var() would compute to nothing. */
const TOKENS = {
  '--nf-color-focus': 'rgb(0, 0, 255)',
  '--nf-color-danger': 'rgb(255, 0, 0)',
  '--nf-space-2': '8px',
};
beforeAll(() => {
  for (const [name, value] of Object.entries(TOKENS))
    document.documentElement.style.setProperty(name, value);
});
afterAll(() => {
  for (const name of Object.keys(TOKENS)) document.documentElement.style.removeProperty(name);
});

describe('NumberInput', () => {
  it('commits typed values, arrows and scrubbing', async () => {
    const onchange = vi.fn();
    const screen = await render(NumberInput, {
      value: 10,
      onchange,
      label: 'X',
      prefix: 'X',
      step: 1,
    });
    const input = screen.getByRole('textbox', { name: 'X' });
    await input.fill('12,5');
    await userEvent.keyboard('{Enter}');
    expect(onchange).toHaveBeenLastCalledWith(12.5, true);
    await input.click();
    await userEvent.keyboard('{ArrowUp}');
    expect(onchange).toHaveBeenLastCalledWith(11, true);

    await expect.element(input).toHaveValue('11');
    await userEvent.keyboard('{ArrowUp}');
    expect(onchange).toHaveBeenLastCalledWith(12, true);
    await expect.element(input).toHaveValue('12');
    const calls = onchange.mock.calls.length;
    await userEvent.keyboard('{Tab}');
    expect(onchange.mock.calls.length).toBe(calls);

    const handle = screen.container.querySelector<HTMLElement>('.prefix')!;
    const rect = handle.getBoundingClientRect();
    const pointer = (type: string, x: number) =>
      handle.dispatchEvent(
        new PointerEvent(type, {
          clientX: x,
          clientY: rect.top + 2,
          button: 0,
          pointerId: 1,
          bubbles: true,
        }),
      );
    pointer('pointerdown', rect.left);
    pointer('pointermove', rect.left + 10);
    pointer('pointermove', rect.left + 50);
    pointer('pointerup', rect.left + 50);
    expect(onchange).toHaveBeenCalledWith(20, false);
    expect(onchange).toHaveBeenLastCalledWith(20, true);
  });
});

describe('invalid fields', () => {
  /** A sign besides the border colour (WCAG 1.4.1) that forced-colors mode keeps: an inner outline. */
  const thickBorder = (element: Element) => {
    const { outlineStyle, outlineWidth } = getComputedStyle(element);
    return `${outlineStyle} ${outlineWidth}`;
  };

  it('Input marks an invalid value with more than colour, hovered too', async () => {
    const screen = await render(Input, { value: 'x', invalid: true, 'aria-label': 'Name' });
    const input = screen.getByRole('textbox', { name: 'Name' });
    await expect.element(input).toHaveAttribute('aria-invalid', 'true');
    expect(thickBorder(input.element())).toBe('solid 1px');
    await input.hover();
    expect(getComputedStyle(input.element()).borderColor).toBe(TOKENS['--nf-color-danger']);
    await screen.rerender({ invalid: false });
    expect(thickBorder(input.element())).toMatch(/^none/);
  });

  it('NumberInput marks text that is not a number with more than colour', async () => {
    const screen = await render(NumberInput, { value: 1, label: 'X' });
    const input = screen.getByRole('textbox', { name: 'X' });
    const field = screen.container.querySelector('.number')!;
    const marker = () => field.querySelector('.mark svg');
    await input.fill('1');
    expect(thickBorder(field)).toMatch(/^none/);
    expect(marker()).toBeNull();
    const width = () => input.element().getBoundingClientRect().width;
    const before = width();
    await input.fill('abc');
    await expect.element(input).toHaveAttribute('aria-invalid', 'true');
    expect(thickBorder(field)).toBe('solid 1px');
    expect(marker()).not.toBeNull();
    expect(field.querySelector('.mark')!.getAttribute('aria-hidden')).toBe('true');
    expect(width()).toBe(before);
    const icon = marker()!.getBoundingClientRect();
    const box = input.element().getBoundingClientRect();
    const textStart = box.left + parseFloat(getComputedStyle(input.element()).paddingLeft);
    expect(textStart).toBeGreaterThanOrEqual(icon.right);
  });
});

const bigTree = (): TreeNode[] =>
  Array.from({ length: 50 }, (_, i) => ({
    id: `group-${i}`,
    label: `Group ${i}`,
    children: Array.from({ length: 100 }, (_, j) => ({
      id: `n-${i}-${j}`,
      label: `Entity ${i}.${j}`,
    })),
  }));

describe('Tree', () => {
  it('reads what the sign of a row means instead of the sign, and a plain detail as it is', async () => {
    const nodes = [
      { id: 'a', label: 'a.ts', detail: '●', detailTitle: 'Unsaved shared changes' },
      { id: 'b', label: 'b.ts', detail: 'hidden' },
    ];
    const screen = await render(TreeHarness, { nodes });
    await expect
      .element(screen.getByRole('treeitem', { name: 'a.ts Unsaved shared changes', exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole('treeitem', { name: 'b.ts hidden', exact: true }))
      .toBeVisible();
  });

  it('reads the words of a mark with its row, and shows its letter', async () => {
    const screen = await render(TreeHarness, {
      nodes: [
        {
          id: 'main.ts',
          label: 'main.ts',
          marks: [{ text: 'A', color: '#1d73c9', label: 'Open by ada' }],
        },
      ],
    });
    await expect
      .element(screen.getByRole('treeitem', { name: 'main.ts Open by ada' }))
      .toBeInTheDocument();
    await expect.element(screen.getByText('A', { exact: true })).toBeVisible();
  });

  it('only renders visible rows of large trees', async () => {
    const screen = await render(TreeHarness, { nodes: bigTree() });
    /** Focuses the first row. */
    (screen.getByRole('tree').element() as HTMLElement).focus();
    /** Expand it. */
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(screen.getByTestId('expanded')).toHaveTextContent('group-0');
    const rows = screen.container.querySelectorAll('[role="treeitem"]');
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.length).toBeLessThan(40);
  });

  it('navigates, selects ranges and renames with the keyboard', async () => {
    const onrename = vi.fn();
    const onactivate = vi.fn();
    const nodes: TreeNode[] = [
      { id: 'a', label: 'Player', children: [{ id: 'a1', label: 'Sprite' }] },
      { id: 'b', label: 'Ball' },
      { id: 'c', label: 'Wall' },
    ];
    const screen = await render(TreeHarness, { nodes, onrename, onactivate });
    await screen.getByText('Ball').click();
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
    await expect.element(screen.getByTestId('selected')).toHaveTextContent('b,c');
    await userEvent.keyboard('{ArrowUp}{ArrowUp}{ArrowRight}{ArrowDown}');
    await expect.element(screen.getByTestId('selected')).toHaveTextContent('a1');
    await userEvent.keyboard('{Enter}');
    expect(onactivate).toHaveBeenCalledWith('a1');
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: 'New name' });
    await input.fill('Hero sprite');
    await userEvent.keyboard('{Enter}');
    expect(onrename).toHaveBeenCalledWith('a1', 'Hero sprite');
  });
});

describe('controls', () => {
  it('Switch toggles', async () => {
    const onchange = vi.fn();
    const screen = await render(Switch, { label: 'Snap', onchange });
    await screen.getByRole('switch', { name: 'Snap' }).click();
    expect(onchange).toHaveBeenCalledWith(true);
  });

  it('Tabs move with arrow keys', async () => {
    const onchange = vi.fn();
    const screen = await render(Tabs, {
      label: 'Mode',
      active: 'game',
      onchange,
      items: [
        { id: 'game', label: 'Game' },
        { id: 'scene', label: 'Scene' },
      ],
    });
    await screen.getByRole('tab', { name: 'Game' }).click();
    await userEvent.keyboard('{ArrowRight}');
    expect(onchange).toHaveBeenLastCalledWith('scene');
  });

  it('Splitter resizes with the keyboard, as one step once the keys rest', async () => {
    const onresize = vi.fn();
    const screen = await render(Splitter, {
      orientation: 'vertical',
      label: 'Resize left panel',
      onresize,
    });
    const handle = screen.getByRole('separator').element() as HTMLElement;
    handle.focus();
    await userEvent.keyboard('{ArrowRight}{Shift>}{ArrowLeft}{/Shift}');
    expect(onresize.mock.calls).toEqual([
      [10, false],
      [-30, false],
    ]);
    handle.blur();
    expect(onresize).toHaveBeenLastCalledWith(-30, true);
    expect(onresize.mock.calls.filter(([, final]) => final)).toHaveLength(1);
  });

  it('Splitter keys do not build up past the limit the resize applies', async () => {
    const onresize = vi.fn((delta: number) => Math.max(-10, delta));
    const screen = await render(Splitter, { orientation: 'vertical', label: 'Resize', onresize });
    const handle = screen.getByRole('separator').element() as HTMLElement;
    handle.focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowRight}');
    expect(onresize.mock.calls.map(([delta]) => delta)).toEqual([-10, -20, -20, 0]);
  });

  it('Splitter ends a preview that the limit kept from moving', async () => {
    const onresize = vi.fn<(delta: number, final: boolean) => number>(() => 0);
    const screen = await render(Splitter, { orientation: 'vertical', label: 'Resize', onresize });
    const handle = screen.getByRole('separator').element() as HTMLElement;
    handle.focus();
    await userEvent.keyboard('{ArrowLeft}');
    handle.blur();
    expect(onresize.mock.calls.filter(([, final]) => final)).toEqual([[0, true]]);
  });

  it('Splitter saves pending key presses when it goes away', async () => {
    const onresize = vi.fn();
    const screen = await render(Splitter, { orientation: 'vertical', label: 'Resize', onresize });
    (screen.getByRole('separator').element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    await screen.unmount();
    expect(onresize).toHaveBeenLastCalledWith(10, true);
  });

  it('ColorPicker normalizes hex input', async () => {
    const onchange = vi.fn();
    const screen = await render(ColorPicker, { value: '#000000', label: 'Tint', onchange });
    await screen.getByRole('textbox', { name: 'Tint', exact: true }).fill('#F80');
    await userEvent.keyboard('{Enter}');
    expect(onchange).toHaveBeenLastCalledWith('#ff8800', true);
  });

  it('ColorPicker shows keyboard focus on the swatch', async () => {
    const screen = await render(ColorPicker, { value: '#000000', label: 'Tint' });
    const swatch = screen.container.querySelector<HTMLElement>('.swatch')!;
    await userEvent.keyboard('{Tab}');
    await expect.element(screen.getByLabelText('Tint picker')).toHaveFocus();
    const { outlineStyle, outlineWidth } = getComputedStyle(swatch);
    expect(`${outlineStyle} ${outlineWidth}`).toBe('solid 2px');
  });

  it('Select picks an option', async () => {
    const onchange = vi.fn();
    const screen = await render(Select, {
      label: 'Shape',
      value: 'circle',
      onchange,
      items: [
        { value: 'circle', label: 'Circle' },
        { value: 'rect', label: 'Rectangle' },
      ],
    });
    await screen.getByLabelText('Shape').click();
    await page.getByRole('option', { name: 'Rectangle' }).click();
    expect(onchange).toHaveBeenCalledWith('rect');
  });
});

describe('overlays', () => {
  it('Menu runs the selected item', async () => {
    const onSelect = vi.fn();
    const screen = await render(MenuHarness, {
      items: [
        { kind: 'item', id: 'save', label: 'Save', shortcut: 'Ctrl+S', onSelect },
        { kind: 'separator' },
        { kind: 'item', id: 'quit', label: 'Quit', disabled: true, onSelect: vi.fn() },
      ],
    });
    await screen.getByRole('button', { name: 'File' }).click();
    await page.getByRole('menuitem', { name: /Save/ }).click();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('Menu announces the on or off state of toggle items', async () => {
    const onSelect = vi.fn();
    const screen = await render(MenuHarness, {
      items: [
        { kind: 'item', id: 'hidden', label: 'Hidden files', checked: true, onSelect },
        { kind: 'item', id: 'wrap', label: 'Word wrap', checked: false, onSelect: vi.fn() },
        { kind: 'item', id: 'save', label: 'Save', onSelect: vi.fn() },
      ],
    });
    await screen.getByRole('button', { name: 'File' }).click();
    const hidden = page.getByRole('menuitemcheckbox', { name: 'Hidden files' });
    await expect.element(hidden).toHaveAttribute('aria-checked', 'true');
    await expect
      .element(page.getByRole('menuitemcheckbox', { name: 'Word wrap' }))
      .toHaveAttribute('aria-checked', 'false');
    await expect.element(page.getByRole('menuitem', { name: 'Save' })).toBeVisible();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(hidden).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('Menu announces the choice of radio items', async () => {
    const onSelect = vi.fn();
    const screen = await render(MenuHarness, {
      items: [
        { kind: 'item', id: 'a', label: 'Account', checked: true, radio: true, onSelect: vi.fn() },
        { kind: 'item', id: 'm', label: 'This machine', checked: false, radio: true, onSelect },
      ],
    });
    await screen.getByRole('button', { name: 'File' }).click();
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Account' }))
      .toHaveAttribute('aria-checked', 'true');
    const machine = page.getByRole('menuitemradio', { name: 'This machine' });
    await expect.element(machine).toHaveAttribute('aria-checked', 'false');
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expect.element(machine).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(onSelect).toHaveBeenCalledOnce();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  });

  it('ContextMenu announces toggle and radio items, in submenus too', async () => {
    const onSelect = vi.fn();
    const screen = await render(ContextMenuHarness, {
      items: [
        { kind: 'item', id: 'wrap', label: 'Word wrap', checked: true, onSelect },
        {
          kind: 'submenu',
          label: 'Sort',
          items: [
            { kind: 'item', id: 'name', label: 'By name', checked: true, radio: true, onSelect },
            { kind: 'item', id: 'size', label: 'By size', checked: false, radio: true, onSelect },
          ],
        },
      ],
    });
    await screen.getByText('Right-click here').click({ button: 'right' });
    await expect
      .element(page.getByRole('menuitemcheckbox', { name: 'Word wrap' }))
      .toHaveAttribute('aria-checked', 'true');
    await page.getByRole('menuitem', { name: 'Sort' }).click();
    await expect
      .element(page.getByRole('menuitemradio', { name: 'By size' }))
      .toHaveAttribute('aria-checked', 'false');
    await page.getByRole('menuitemradio', { name: 'By name' }).click();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('Dialog closes with Escape', async () => {
    const onclose = vi.fn();
    await render(Dialog, {
      open: true,
      title: 'New scene',
      description: 'Name the scene.',
      onclose,
    });
    await expect.element(page.getByRole('dialog', { name: 'New scene' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    expect(onclose).toHaveBeenCalledOnce();
  });

  it('Dialog focuses its initial focus target instead of Close', async () => {
    await render(DialogHarness, { focusInput: true });
    await expect.element(page.getByRole('textbox', { name: 'Name' })).toHaveFocus();
  });

  it('Dialog focuses its first tabbable element without a target', async () => {
    await render(DialogHarness);
    await expect.element(page.getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('Dialog adds no banner or contentinfo landmark', async () => {
    await render(DialogHarness);
    await expect.element(page.getByRole('dialog', { name: 'New file' })).toBeVisible();
    expect(page.getByRole('banner').elements()).toHaveLength(0);
    expect(page.getByRole('contentinfo').elements()).toHaveLength(0);
  });
});
