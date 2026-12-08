import { type AnyExtension, getSchema, mergeAttributes, Node } from '@tiptap/core';
import Code from '@tiptap/extension-code';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import Image from '@tiptap/extension-image';
import type { LinkOptions } from '@tiptap/extension-link';
import { BulletList, OrderedList, TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import type { Schema } from '@tiptap/pm/model';
import StarterKit, { type StarterKitOptions } from '@tiptap/starter-kit';
import { common, createLowlight } from 'lowlight';

/** Name of the Y.XmlFragment that holds the document (Tiptap Collaboration `field`). */
export const Y_FRAGMENT_NAME = 'default';

export type RawBlockKind = 'frontmatter' | 'html' | 'footnote' | 'definition' | 'other';
export type RawInlineKind = 'html' | 'wikilink' | 'callout' | 'footnote' | 'reference' | 'other';

/** Marks an inline atom can stand in, in the order they are listed in its `formatting` attribute. */
export const ATOM_FORMATTING = ['bold', 'italic', 'strike'] as const;

/**
 * Marks around an inline atom (image, raw inline) are kept as attributes, because the Yjs
 * binding stores marks only on text: `linkHref`/`linkTitle` for an enclosing link,
 * `formatting` (space-separated names from {@link ATOM_FORMATTING}) for emphasis.
 */
const atomMarkAttributes = {
  linkHref: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-link-href'),
    renderHTML: (attributes: Record<string, unknown>) =>
      typeof attributes.linkHref === 'string' ? { 'data-link-href': attributes.linkHref } : {},
  },
  linkTitle: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-link-title'),
    renderHTML: (attributes: Record<string, unknown>) =>
      typeof attributes.linkTitle === 'string' ? { 'data-link-title': attributes.linkTitle } : {},
  },
  formatting: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-formatting'),
    renderHTML: (attributes: Record<string, unknown>) =>
      typeof attributes.formatting === 'string' ? { 'data-formatting': attributes.formatting } : {},
  },
};

/**
 * Block-level Markdown the editor does not model. The text content is the Markdown source
 * of the block and is serialised verbatim.
 */
export const RawBlock = Node.create({
  name: 'rawBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  addAttributes() {
    return {
      kind: {
        default: 'other',
        parseHTML: (element) => element.getAttribute('data-raw-block') ?? 'other',
        renderHTML: (attributes) => ({ 'data-raw-block': attributes.kind }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'pre[data-raw-block]', preserveWhitespace: 'full', priority: 60 }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['pre', mergeAttributes(HTMLAttributes, { class: 'raw-block' }), ['code', 0]];
  },
});

/**
 * Inline Markdown the editor does not model (inline HTML, wiki links, footnote references,
 * reference links, callout markers). `source` is serialised verbatim.
 */
export const RawInline = Node.create({
  name: 'rawInline',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      source: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-source') ?? element.textContent ?? '',
        renderHTML: (attributes) => ({ 'data-source': attributes.source }),
      },
      kind: {
        default: 'other',
        parseHTML: (element) => element.getAttribute('data-raw-inline') ?? 'other',
        renderHTML: (attributes) => ({ 'data-raw-inline': attributes.kind }),
      },
      ...atomMarkAttributes,
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-raw-inline]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { class: 'raw-inline' }), node.attrs.source];
  },
  renderText({ node }) {
    return node.attrs.source;
  },
});

const spreadAttribute = {
  spread: {
    default: false,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-spread') === 'true',
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.spread ? { 'data-spread': 'true' } : {},
  },
};

const alignAttribute = {
  align: {
    default: null,
    parseHTML: (element: HTMLElement) => element.style.textAlign || null,
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.align ? { style: `text-align: ${String(attributes.align)}` } : {},
  },
};

export interface CreateExtensionsOptions {
  /**
   * Behaviour options for StarterKit (e.g. `{ undoRedo: false }` together with
   * Collaboration). Do not disable nodes or marks here: the schema must stay identical
   * between server and browser.
   */
  starterKit?: Partial<StarterKitOptions>;
  /** Behaviour options for the link mark (openOnClick, autolink, …). */
  link?: Partial<LinkOptions>;
}

/**
 * The single list of Tiptap extensions that defines the document schema. Headless-safe;
 * the web app adds node views and UI-only extensions on top.
 */
export function createExtensions(options: CreateExtensionsOptions = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      ...options.starterKit,
      code: false,
      codeBlock: false,
      underline: false,
      bulletList: false,
      orderedList: false,
      link: { openOnClick: false, autolink: true, ...options.link },
    }),
    Code.extend({ excludes: 'code' }),
    CodeBlockLowlight.extend({
      addAttributes() {
        return {
          ...this.parent?.(),
          meta: { default: null, rendered: false },
        };
      },
    }).configure({ lowlight: createLowlight(common) }),
    // Markdown lists may mix plain and task items; only all-task lists become a taskList.
    BulletList.extend({
      content: '(listItem | taskItem)+',
      addAttributes() {
        return { ...this.parent?.(), ...spreadAttribute };
      },
    }),
    OrderedList.extend({
      content: '(listItem | taskItem)+',
      addAttributes() {
        return { ...this.parent?.(), ...spreadAttribute };
      },
    }),
    TaskList.extend({
      addAttributes() {
        return { ...this.parent?.(), ...spreadAttribute };
      },
    }),
    TaskItem.configure({ nested: true }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader.extend({
      addAttributes() {
        return { ...this.parent?.(), ...alignAttribute };
      },
    }),
    TableCell.extend({
      addAttributes() {
        return { ...this.parent?.(), ...alignAttribute };
      },
    }),
    Image.extend({
      addAttributes() {
        return { ...this.parent?.(), ...atomMarkAttributes };
      },
    }).configure({ inline: true }),
    RawBlock,
    RawInline,
  ];
}

let cachedSchema: Schema | null = null;

/** ProseMirror schema built from {@link createExtensions}; cached. */
export function getEditorSchema(): Schema {
  cachedSchema ??= getSchema(createExtensions());
  return cachedSchema;
}
