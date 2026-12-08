import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { headings } from '../../../shared/anchors.ts';
import { followTarget, type LinkEnv, targetOfElement, wikiTarget } from '../../links/env.ts';
import { resolveHref } from '../../links/paths.ts';
import { isInlineAtom } from '../atomFormatting.ts';

export const linkStatusKey = new PluginKey<DecorationSet>('linkStatus');

/** Meta for a transaction that only asks the link status plugin to recompute (tree changed). */
export const REFRESH_LINKS = 'refreshLinks';

function linkDecorations(doc: PmNode, env: LinkEnv): DecorationSet {
  const slugs = new Set(headings(doc).map((heading) => heading.slug));
  const decorations: Decoration[] = [];
  const status = (href: string): Record<string, string> => {
    const target = resolveHref(href, env);
    if (target.kind === 'external') return { class: 'link-external' };
    if (target.kind === 'broken') return { class: 'link-broken', title: `Ziel nicht gefunden: ${target.path}` };
    if (target.kind === 'anchor' && !slugs.has(target.slug.toLowerCase()) && !slugs.has(target.slug)) {
      return { class: 'link-broken', title: `Überschrift nicht gefunden: #${target.slug}` };
    }
    return { class: 'link-internal' };
  };
  doc.descendants((node, pos) => {
    if (node.isText) {
      const link = node.marks.find((mark) => mark.type.name === 'link');
      if (!link) return false;
      decorations.push(Decoration.inline(pos, pos + node.nodeSize, status(String(link.attrs.href ?? ''))));
      return false;
    }
    // A linked image or raw inline: the node view renders the <a>, the decoration classes it.
    if (isInlineAtom(node) && typeof node.attrs.linkHref === 'string') {
      decorations.push(Decoration.node(pos, pos + node.nodeSize, status(node.attrs.linkHref)));
      if (node.type.name === 'image') return false;
    }
    if (node.type.name === 'rawInline' && node.attrs.kind === 'wikilink') {
      const target = wikiTarget(String(node.attrs.source ?? ''), env);
      if (!target || target.kind === 'broken') decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: 'is-broken' }));
      return false;
    }
    return true;
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * Link behaviour inside the editable document: Cmd/Ctrl+click follows a link (plain click
 * only places the cursor), links are classified as internal/external/broken via decorations.
 */
export function createLinkPlugins(env: LinkEnv): Plugin[] {
  const status = new Plugin<DecorationSet>({
    key: linkStatusKey,
    state: {
      init: (_, state) => linkDecorations(state.doc, env),
      apply: (tr, value, _old, state) => (tr.docChanged || tr.getMeta(REFRESH_LINKS) ? linkDecorations(state.doc, env) : value),
    },
    props: {
      decorations: (state) => linkStatusKey.getState(state),
    },
  });

  const setModifier = (view: { dom: HTMLElement }, on: boolean) => view.dom.classList.toggle('is-mod-pressed', on);
  const follow = new Plugin({
    key: new PluginKey('linkFollow'),
    props: {
      handleDOMEvents: {
        // On mousedown, before ProseMirror turns the modified click into a selection change.
        mousedown(view, event) {
          if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
          const element = event.target instanceof Element ? event.target : null;
          if (!element || !view.dom.contains(element)) return false;
          const target = targetOfElement(element, env);
          if (!target) return false;
          event.preventDefault();
          followTarget(target, env);
          return true;
        },
        keydown(view, event) {
          if (event.key === 'Meta' || event.key === 'Control') setModifier(view, true);
          return false;
        },
        keyup(view, event) {
          if (event.key === 'Meta' || event.key === 'Control') setModifier(view, false);
          return false;
        },
        mousemove(view, event) {
          setModifier(view, event.metaKey || event.ctrlKey);
          return false;
        },
        blur(view) {
          setModifier(view, false);
          return false;
        },
      },
    },
  });
  return [status, follow];
}
