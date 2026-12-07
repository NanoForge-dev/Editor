import { describe, expect, it, vi } from 'vitest';

import {
  CommandRegistry,
  Container,
  ContextKeyService,
  ExtensionRegistry,
} from '@nanoforge-dev/editor-kernel';

import {
  MENU_ITEMS,
  MenuItemSchema,
} from '../../../src/workbench/extension-point/menu.extension-point';
import { type MenuContext, resolveMenu } from '../../../src/workbench/menu/resolve-menu';

const setup = () => {
  const extensions = new ExtensionRegistry();
  const contextKeys = new ContextKeyService();
  const commands = new CommandRegistry(new Container(), contextKeys);
  const item = (value: Record<string, unknown>) =>
    extensions.contribute(MENU_ITEMS, MenuItemSchema.parse({ menu: 'view', ...value }), {
      owner: 'core',
    });
  item({ command: 'files.toggleHidden', title: 'Show hidden files', checked: 'showHidden' });
  item({ command: 'theme.toggle', title: 'Dark theme', checked: "themeKind == 'dark'", order: 1 });
  item({ command: 'broken.toggle', title: 'Broken', checked: '&&', order: 2 });
  item({ command: 'layout.reset', title: 'Reset layout', order: 3 });
  item({ command: 'files.wrap', title: 'Word wrap', checked: 'config.editor.wordWrap', order: 4 });
  const values: Record<string, unknown> = { 'editor.wordWrap': true };
  const settings = { get: (key: string) => values[key] };
  const logger = { warn: vi.fn() };
  return {
    context: { extensions, commands, contextKeys, settings, logger } as unknown as MenuContext,
    contextKeys,
    logger,
  };
};

const checked = (entries: ReturnType<typeof resolveMenu>) =>
  entries.map((entry) => (entry.kind === 'item' ? [entry.label, entry.checked] : [entry.kind]));

describe('resolveMenu', () => {
  it('evaluates the checked clause of toggle items, settings through config., and leaves other items without one', () => {
    const { context, contextKeys, logger } = setup();
    contextKeys.set('themeKind', 'light');
    expect(checked(resolveMenu(context, 'view'))).toEqual([
      ['Show hidden files', false],
      ['Dark theme', false],
      ['Broken', false],
      ['Reset layout', undefined],
      ['Word wrap', true],
    ]);
    expect(logger.warn).toHaveBeenCalledWith('Menu checked clause "&&" failed', expect.anything());
    contextKeys.set('showHidden', true);
    contextKeys.set('themeKind', 'dark');
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(checked(resolveMenu(context, 'view')).slice(0, 2)).toEqual([
      ['Show hidden files', true],
      ['Dark theme', true],
    ]);
  });
});
