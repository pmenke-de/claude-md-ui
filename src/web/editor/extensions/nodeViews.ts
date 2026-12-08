import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView, NodeView, NodeViewConstructor } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';
import type { RawBlockKind, RawInlineKind } from '../../../shared/extensions.ts';
import type { LinkEnv } from '../../links/env.ts';
import { dirname, joinPath, parseWikiLink } from '../../links/paths.ts';
import { encodePath } from '../../lib/router.ts';

export const CODE_LANGUAGES = createLowlight(common).listLanguages().sort();

const RAW_BLOCK_LABEL: Record<RawBlockKind, string> = {
  frontmatter: 'Front Matter',
  html: 'HTML',
  footnote: 'Fußnote',
  definition: 'Linkdefinition',
  other: 'Markdown',
};

const RAW_INLINE_LABEL: Record<RawInlineKind, string> = {
  html: 'HTML',
  wikilink: 'Wiki-Link',
  callout: 'Callout',
  footnote: 'Fußnote',
  reference: 'Referenz',
  other: 'Markdown',
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

type GetPos = () => number | undefined;

class CodeBlockView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private select: HTMLSelectElement;
  private header: HTMLElement;
  private node: PmNode;

  constructor(node: PmNode, view: EditorView, getPos: GetPos) {
    this.node = node;
    this.dom = element('div', 'code-block');
    this.header = element('div', 'code-block-header');
    this.header.contentEditable = 'false';
    this.select = element('select', 'code-block-language');
    this.select.title = 'Sprache für die Hervorhebung';
    this.select.setAttribute('aria-label', 'Sprache des Codeblocks');
    this.fillOptions();
    this.select.addEventListener('change', () => {
      const pos = getPos();
      if (pos === undefined) return;
      const language = this.select.value || null;
      view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, language }));
      view.focus();
    });
    this.header.append(this.select);
    const pre = element('pre');
    this.contentDOM = element('code');
    pre.append(this.contentDOM);
    this.dom.append(this.header, pre);
    this.sync();
  }

  private fillOptions() {
    const current = (this.node.attrs.language as string | null) ?? '';
    const languages = current && !CODE_LANGUAGES.includes(current) ? [current, ...CODE_LANGUAGES] : CODE_LANGUAGES;
    this.select.replaceChildren(element('option', undefined, 'Text'), ...languages.map((name) => {
      const option = element('option', undefined, name);
      option.value = name;
      return option;
    }));
    (this.select.firstChild as HTMLOptionElement).value = '';
  }

  private sync() {
    const language = (this.node.attrs.language as string | null) ?? '';
    if (![...this.select.options].some((option) => option.value === language)) this.fillOptions();
    this.select.value = language;
    this.contentDOM.className = language ? `language-${language}` : '';
  }

  update(node: PmNode) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    return true;
  }

  stopEvent(event: Event) {
    return this.header.contains(event.target as Node);
  }

  ignoreMutation(mutation: MutationRecord | { type: 'selection'; target: Node }) {
    return !this.contentDOM.contains(mutation.target);
  }
}

class RawBlockView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private label: HTMLElement;
  private node: PmNode;

  constructor(node: PmNode) {
    this.node = node;
    this.dom = element('div', 'raw-block');
    this.label = element('div', 'raw-block-label');
    this.label.contentEditable = 'false';
    const pre = element('pre');
    this.contentDOM = element('code');
    pre.append(this.contentDOM);
    this.dom.append(this.label, pre);
    this.sync();
  }

  private sync() {
    const kind = this.node.attrs.kind as RawBlockKind;
    this.dom.dataset.kind = kind;
    this.label.textContent = RAW_BLOCK_LABEL[kind] ?? kind;
    this.label.title = 'Wird unverändert als Markdown gespeichert';
  }

  update(node: PmNode) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    return true;
  }

  ignoreMutation(mutation: MutationRecord | { type: 'selection'; target: Node }) {
    return !this.contentDOM.contains(mutation.target);
  }
}

function rawInlineView(node: PmNode): NodeView {
  const source = String(node.attrs.source ?? '');
  const kind = node.attrs.kind as RawInlineKind;
  const dom = element('span', 'raw-chip');
  dom.dataset.kind = kind;
  dom.dataset.source = source;
  dom.setAttribute('data-raw-inline', kind);
  dom.title = `${RAW_INLINE_LABEL[kind] ?? kind}: ${source}`;
  if (kind === 'wikilink') {
    const link = parseWikiLink(source);
    dom.textContent = link ? link.alias || (link.heading ? `${link.target}#${link.heading}` : link.target) : source;
    if (link?.embed) dom.classList.add('is-embed');
  } else if (kind === 'footnote') {
    dom.textContent = source.replace(/^\[\^|\]$/g, '');
  } else if (kind === 'callout') {
    dom.textContent = source.replace(/^\[!|\][+-]?$/g, '');
  } else {
    dom.textContent = source;
  }
  return { dom: linkWrapper(node, dom), ignoreMutation: () => true };
}

/** An atom inside a Markdown link (attribute `linkHref`) is rendered inside an `<a>`, so link following and hover cards apply. */
function linkWrapper(node: PmNode, dom: HTMLElement): HTMLElement {
  const href = node.attrs.linkHref;
  if (typeof href !== 'string') return dom;
  const anchor = element('a');
  anchor.setAttribute('href', href);
  if (typeof node.attrs.linkTitle === 'string') anchor.title = node.attrs.linkTitle;
  // The atom is not editable content, so the browser would follow the link on a plain click;
  // in the editor a plain click selects the atom, Cmd/Ctrl+click follows (link plugin).
  anchor.addEventListener('click', (event) => event.preventDefault());
  anchor.append(dom);
  return anchor;
}

export function resolveImageSrc(src: string, docPath: string): string {
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('/')) return src;
  const resolved = joinPath(dirname(docPath), decodeURIComponentSafe(src.split(/[?#]/)[0]));
  return resolved === null ? src : '/files/' + encodePath(resolved);
}

function decodeURIComponentSafe(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function imageView(node: PmNode, env: LinkEnv): NodeView {
  const dom = element('img');
  const apply = (current: PmNode) => {
    const src = String(current.attrs.src ?? '');
    dom.src = resolveImageSrc(src, env.currentPath);
    dom.alt = String(current.attrs.alt ?? '');
    if (current.attrs.title) dom.title = String(current.attrs.title);
    else dom.removeAttribute('title');
  };
  apply(node);
  return {
    dom: linkWrapper(node, dom),
    update(next) {
      if (next.type !== node.type) return false;
      if (next.attrs.linkHref !== node.attrs.linkHref || next.attrs.linkTitle !== node.attrs.linkTitle) return false;
      node = next;
      apply(next);
      return true;
    },
  };
}

/** DOM node views for nodes whose schema comes from `src/shared/extensions.ts`. */
export function createNodeViews(env: LinkEnv): Record<string, NodeViewConstructor> {
  return {
    codeBlock: (node, view, getPos) => new CodeBlockView(node, view, getPos),
    rawBlock: (node) => new RawBlockView(node),
    rawInline: (node) => rawInlineView(node),
    image: (node) => imageView(node, env),
  };
}
