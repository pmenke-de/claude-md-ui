import { type Editor, Extension, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';
import { headings } from '../../../shared/anchors.ts';
import { loadHeadingIndex } from '../../links/docCache.ts';
import type { LinkEnv } from '../../links/env.ts';
import { hrefFor } from '../../links/paths.ts';
import { type LinkCandidate, searchLinkTargets } from '../../links/targets.ts';

/** Inserts `label` as a normal Markdown link to `href` at `range`; typing continues unlinked. */
export function insertLink(editor: Editor, range: Range, label: string, href: string) {
  editor
    .chain()
    .focus()
    .insertContentAt(range, { type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] })
    .unsetMark('link')
    .run();
}

export async function linkCandidates(editor: Editor, env: LinkEnv, query: string, limit = 12): Promise<LinkCandidate[]> {
  const index = new Map(await loadHeadingIndex(env.docs));
  index.set(env.currentDocId, headings(editor.state.doc));
  return searchLinkTargets(query, env.docs, index, env.currentDocId, limit);
}

class SuggestionPopup {
  readonly element: HTMLElement;
  private items: LinkCandidate[] = [];
  private index = 0;
  private props: SuggestionProps<LinkCandidate>;

  constructor(props: SuggestionProps<LinkCandidate>) {
    this.props = props;
    this.element = document.createElement('div');
    this.element.className = 'suggest-popup';
    this.element.setAttribute('role', 'listbox');
    this.element.addEventListener('mousedown', (event) => event.preventDefault());
    this.update(props);
  }

  update(props: SuggestionProps<LinkCandidate>) {
    this.props = props;
    this.items = props.items;
    this.index = 0;
    this.render();
  }

  private render() {
    const { element } = this;
    element.replaceChildren();
    const header = document.createElement('div');
    header.className = 'suggest-header';
    header.textContent = this.props.query ? `Link auf „${this.props.query}“` : 'Link auf Dokument oder Überschrift';
    element.append(header);
    if (!this.items.length) {
      const empty = document.createElement('div');
      empty.className = 'suggest-empty';
      empty.textContent = 'Keine Treffer';
      element.append(empty);
      return;
    }
    this.items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = index === this.index ? 'suggest-item is-selected' : 'suggest-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === this.index));
      const title = document.createElement('span');
      title.className = 'suggest-title';
      title.textContent = item.heading ? `${'#'.repeat(item.heading.level)} ${item.heading.text}` : item.label;
      const path = document.createElement('span');
      path.className = 'suggest-path';
      path.textContent = item.doc.path;
      row.append(title, path);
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
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!this.items.length) return true;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      this.index = (this.index + delta + this.items.length) % this.items.length;
      this.render();
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (!this.items.length) return false;
      this.select(this.index);
      return true;
    }
    return false;
  }
}

/** `[[` autocompletion: inserts a normal relative Markdown link, not a wiki link. */
export function createWikiSuggestion(env: LinkEnv) {
  return Extension.create({
    name: 'linkSuggestion',
    addProseMirrorPlugins() {
      const editor = this.editor;
      const pluginKey = new PluginKey('linkSuggestion');
      return [
        Suggestion<LinkCandidate, LinkCandidate>({
          editor,
          pluginKey,
          char: '[[',
          allowSpaces: true,
          allowedPrefixes: null,
          decorationClass: 'suggest-query',
          allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
          items: ({ query }) => linkCandidates(editor, env, query.replace(/\]+$/, '')),
          command: ({ editor: current, range, props }) => {
            const href = hrefFor(env.currentPath, props.doc.path, props.heading?.slug ?? null);
            insertLink(current, range, props.label, href);
          },
          render: () => {
            let popup: SuggestionPopup | null = null;
            let unmount: (() => void) | null = null;
            return {
              onStart: (props) => {
                popup = new SuggestionPopup(props);
                const mount = (props as SuggestionProps<LinkCandidate> & { mount?: (element: HTMLElement) => () => void }).mount;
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
