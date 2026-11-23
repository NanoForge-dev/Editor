/** Entries of dropdown and context menus. */
export type MenuEntry =
  | {
      readonly kind: 'item';
      readonly id: string;
      readonly label: string;
      readonly shortcut?: string;
      readonly icon?: string;
      readonly disabled?: boolean;
      /** Set on a toggle: a `menuitemcheckbox` with a check icon when true. */
      readonly checked?: boolean;
      /** With `checked`: one choice among its neighbours (`menuitemradio`), not a toggle. */
      readonly radio?: boolean;
      readonly onSelect: () => void;
    }
  | { readonly kind: 'separator' }
  | {
      readonly kind: 'submenu';
      readonly label: string;
      readonly items: readonly MenuEntry[];
      readonly disabled?: boolean;
    };
