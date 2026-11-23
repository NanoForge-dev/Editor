import {
  COMMAND_METADATA,
  type CommandRegistry,
  type ContextKeyService,
  type ExtensionRegistry,
  type Logger,
  parseWhen,
} from '@nanoforge-dev/editor-kernel';
import type { SettingsService } from '@nanoforge-dev/editor-settings';

import type { MenuEntry } from '../../components/menu-entry.type';
import { MENU_ITEMS, type MenuItem } from '../extension-point/menu.extension-point';
import type { KeybindingService } from '../keybinding/keybinding-service';
import { formatKeybinding } from '../keybinding/keystroke';

export interface MenuContext {
  readonly extensions: ExtensionRegistry;
  readonly commands: CommandRegistry;
  readonly contextKeys: ContextKeyService;
  readonly keybindings?: KeybindingService;
  readonly logger?: Logger;
  /** Read by `config.<setting key>` in a `checked` clause. */
  readonly settings?: SettingsService;
}

/** Title of a command: its runtime registration, else its manifest metadata, else its id. */
export const commandTitle = (context: MenuContext, command: string): string =>
  context.commands.get(command)?.title ??
  context.extensions.getValues(COMMAND_METADATA).find((metadata) => metadata.id === command)
    ?.title ??
  command;

const SETTING_KEY = 'config.';
/** Clauses already warned about: a bad one warns once, not on every menu opening. */
const warned = new Set<string>();

/**
 * A toggle's state. `config.<setting key>` reads the setting, so the state shows before its
 * plugin activates. A clause that fails leaves the entry unchecked, not the menu broken.
 */
const isChecked = (context: MenuContext, when: string): boolean => {
  try {
    return parseWhen(when).evaluate((key) =>
      key.startsWith(SETTING_KEY) && context.settings
        ? context.settings.get(key.slice(SETTING_KEY.length))
        : context.contextKeys.get(key),
    );
  } catch (error) {
    if (!warned.has(when)) context.logger?.warn(`Menu checked clause "${when}" failed`, error);
    warned.add(when);
    return false;
  }
};

/**
 * Menu entries of a menu id: contributed items passing their `when`, grouped (separators
 * between groups) and sorted by order. An item with `checked` is a toggle, checked while it holds.
 */
export const resolveMenu = (context: MenuContext, menu: string, depth = 0): MenuEntry[] => {
  if (depth > 5) return [];
  const items = context.extensions
    .getValues(MENU_ITEMS)
    .filter((item) => item.menu === menu && context.contextKeys.evaluate(item.when));
  const groups = new Map<string, MenuItem[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const entries: MenuEntry[] = [];
  const sortedGroups = [...groups.entries()].sort(([a], [b]) =>
    a === 'main' ? -1 : b === 'main' ? 1 : a.localeCompare(b),
  );
  for (const [, group] of sortedGroups) {
    if (entries.length) entries.push({ kind: 'separator' });
    for (const item of group.sort((a, b) => a.order - b.order)) {
      if (item.submenu) {
        entries.push({
          kind: 'submenu',
          label: item.title ?? item.submenu,
          items: resolveMenu(context, item.submenu, depth + 1),
        });
        continue;
      }
      if (!item.command) continue;
      const command = item.command;
      const key = context.keybindings?.keyFor(command, item.args);
      entries.push({
        kind: 'item',
        id: `${menu}:${command}:${entries.length}`,
        label: item.title ?? commandTitle(context, command),
        ...(item.icon && { icon: item.icon }),
        ...(key && { shortcut: formatKeybinding(key) }),
        ...(item.checked !== undefined && { checked: isChecked(context, item.checked) }),
        disabled: context.commands.has(command) && !context.commands.isEnabled(command),
        onSelect: () => {
          context.commands
            .execute(command, ...item.args)
            .catch((error: unknown) =>
              context.logger?.error(`Menu command ${command} failed`, error),
            );
        },
      });
    }
  }
  return entries;
};
