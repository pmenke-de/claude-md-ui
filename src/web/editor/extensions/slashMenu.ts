import { type Editor, Extension, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';
import type { LinkEnv } from '../../links/env.ts';
import { filterSlashCommands, type SlashCommand } from '../slashCommands.ts';

/** Runs a slash command after the `/query` text at `range` has been removed. */
function runCommand(editor: Editor, range: Range, command: SlashCommand, env: LinkEnv): void {
  const chain = editor.chain().focus().deleteRange(range);
  switch (command.id) {
    case 'h1':
    case 'h2':
    case 'h3':
      chain.setNode('heading', { level: Number(command.id.slice(1)) }).run();
      return;
    case 'bulletList':
      chain.toggleBulletList().run();
      return;
    case 'orderedList':
      chain.toggleOrderedList().run();
      return;
    case 'taskList':
      chain.toggleTaskList().run();
      return;
    case 'blockquote':
      chain.toggleBlockquote().run();
      return;
    case 'codeBlock':
      chain.setCodeBlock().run();
      return;
    case 'table':
      chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
      return;
    case 'rule':
      chain.setHorizontalRule().run();
      return;
    case 'docLink':
      chain.run();
      env.openLinkDialog();
      return;
    case 'askClaude': {
      chain.run();
      // In a block with text the question is anchored to that text, else it is about the whole document.
      const { $from } = editor.state.selection;
      const block = $from.parent;
      if (block.isTextblock && block.textContent.trim()) env.askClaude({ from: $from.start(), to: $from.end() });
      else env.askClaude(null);
      return;
    }
  }
}

class SlashPopup {
  readonly element: HTMLElement;
  private items: SlashCommand[] = [];
  private index = 0;
  private props: SuggestionProps<SlashCommand>;

  constructor(props: SuggestionProps<SlashCommand>) {
    this.props = props;
    this.element = document.createElement('div');
    this.element.className = 'suggest-popup slash-popup';
    this.element.setAttribute('role', 'listbox');
    this.element.setAttribute('aria-label', 'Befehle');
    this.element.dataset.testid = 'slash-menu';
    this.element.addEventListener('mousedown', (event) => event.preventDefault());
    this.update(props);
  }

  update(props: SuggestionProps<SlashCommand>) {
    this.props = props;
    this.items = props.items;
    this.index = 0;
    this.render();
  }

  private render() {
    const { element } = this;
    element.replaceChildren();
    // Nothing matches: the typed text is just text; the menu gets out of the way.
    element.hidden = !this.items.length;
    this.items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = index === this.index ? 'suggest-item slash-item is-selected' : 'suggest-item slash-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === this.index));
      const title = document.createElement('span');
      title.className = 'suggest-title';
      title.textContent = item.title;
      const hint = document.createElement('span');
      hint.className = 'slash-hint';
      hint.textContent = item.hint;
      row.append(title, hint);
      row.addEventListener('mouseenter', () => {
        if (this.index === index) return;
        this.index = index;
        this.render();
      });
      row.addEventListener('click', () => this.select(index));
      element.append(row);
    });
    element.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  }

  select(index: number) {
    const item = this.items[index];
    if (item) this.props.command(item);
  }

  onKeyDown(event: KeyboardEvent): boolean {
    if (!this.items.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      this.index = (this.index + delta + this.items.length) % this.items.length;
      this.render();
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      this.select(this.index);
      return true;
    }
    return false;
  }
}

/** `/` at the start of a block or after white space: a small menu of block commands. */
export function createSlashMenu(env: LinkEnv) {
  return Extension.create({
    name: 'slashMenu',
    addProseMirrorPlugins() {
      const editor = this.editor;
      const pluginKey = new PluginKey('slashMenu');
      return [
        Suggestion<SlashCommand, SlashCommand>({
          editor,
          pluginKey,
          char: '/',
          allowSpaces: false,
          allowedPrefixes: [' ', ' '],
          decorationClass: 'suggest-query',
          allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
          items: ({ query }) => filterSlashCommands(query),
          command: ({ editor: current, range, props }) => runCommand(current, range, props, env),
          render: () => {
            let popup: SlashPopup | null = null;
            let unmount: (() => void) | null = null;
            return {
              onStart: (props) => {
                popup = new SlashPopup(props);
                const mount = (props as SuggestionProps<SlashCommand> & { mount?: (element: HTMLElement) => () => void }).mount;
                if (mount) unmount = mount(popup.element);
                else {
                  document.body.append(popup.element);
                  const rect = props.clientRect?.();
                  if (rect) Object.assign(popup.element.style, { position: 'fixed', left: `${rect.left}px`, top: `${rect.bottom + 4}px` });
                  unmount = () => popup?.element.remove();
                }
              },
              onUpdate: (props) => popup?.update(props),
              onKeyDown: ({ event }) => {
                if (event.key === 'Escape') {
                  exitSuggestion(editor.view, pluginKey);
                  return true;
                }
                return popup?.onKeyDown(event) ?? false;
              },
              onExit: () => {
                unmount?.();
                unmount = null;
                popup = null;
              },
            };
          },
        }),
      ];
    },
  });
}
