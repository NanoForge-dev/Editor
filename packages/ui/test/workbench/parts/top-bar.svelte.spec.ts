import { createRawSnippet } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { page, userEvent } from 'vitest/browser';

import { ContextKeyService, ExtensionRegistry } from '@nanoforge-dev/editor-kernel';

import { MENU_BAR } from '../../../src/workbench/extension-point/menu.extension-point';
import type { WorkbenchContext } from '../../../src/workbench/workbench-context';
import TopBarHarness from '../../fixtures/TopBarHarness.svelte';

describe('TopBar', () => {
  it('keeps one Tab stop in the menu bar when the menu holding it goes away', async () => {
    const extensions = new ExtensionRegistry();
    const workbench = {
      extensions,
      contextKeys: new ContextKeyService(),
      keybindings: { keyFor: () => undefined },
      workbench: { descriptor: () => undefined },
    } as unknown as WorkbenchContext;
    extensions.contribute(MENU_BAR, { id: 'file', title: 'File', order: 0 }, { owner: 'core' });
    const vcs = extensions.contribute(
      MENU_BAR,
      { id: 'vcs', title: 'VCS', order: 4 },
      { owner: 'core' },
    );
    await render(TopBarHarness, { workbench });
    const file = page.getByRole('menuitem', { name: 'File' });
    await expect.element(file).toHaveAttribute('tabindex', '0');

    (file.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(page.getByRole('menuitem', { name: 'VCS' })).toHaveFocus();
    await expect.element(file).toHaveAttribute('tabindex', '-1');

    vcs.dispose();
    await expect.element(page.getByRole('menuitem', { name: 'VCS' })).not.toBeInTheDocument();
    await expect.element(file).toHaveAttribute('tabindex', '0');
  });

  it('shows who else is on the project next to the run tools, not among them', async () => {
    const workbench = {
      extensions: new ExtensionRegistry(),
      contextKeys: new ContextKeyService(),
      keybindings: { keyFor: () => undefined },
      workbench: { descriptor: () => undefined },
    } as unknown as WorkbenchContext;
    const presence = createRawSnippet(() => ({
      render: () => '<ul aria-label="People on this project"><li>ada</li></ul>',
    }));
    await render(TopBarHarness, { workbench, presence });
    const list = page.getByRole('list', { name: 'People on this project' });
    await expect.element(list).toBeVisible();
    expect(page.getByRole('toolbar', { name: 'Run' }).element().contains(list.element())).toBe(
      false,
    );
  });
});
