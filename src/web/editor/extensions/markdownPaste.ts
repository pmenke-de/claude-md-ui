import { Node as PmNode, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { parseMarkdown } from '../../../shared/markdown.ts';

const MARKDOWN_HINT = /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~|\|.*\|)|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|`[^`]+`|\[\[[^\]]+\]\]/;
const STRUCTURED_HTML = /<(p|h[1-6]|ul|ol|li|table|blockquote|pre|strong|em|b|i|a|img)\b/i;

/**
 * Pasting plain text parses it as Markdown with the shared parser. Clipboard HTML wins
 * when it carries structure (other rich-text sources, ProseMirror itself); HTML from code
 * editors (only styled spans/divs) is ignored in favour of the Markdown text.
 */
export function createMarkdownPastePlugin(): Plugin {
  return new Plugin({
    key: new PluginKey('markdownPaste'),
    props: {
      handlePaste(view, event) {
        const data = event.clipboardData;
        const text = data?.getData('text/plain');
        if (!text) return false;
        const html = data?.getData('text/html') ?? '';
        if (html && (html.includes('data-pm-slice') || STRUCTURED_HTML.test(html))) return false;
        if (html && !MARKDOWN_HINT.test(text)) return false;
        const { $from } = view.state.selection;
        if ($from.parent.type.spec.code) return false;
        let doc: PmNode;
        try {
          doc = PmNode.fromJSON(view.state.schema, parseMarkdown(text));
        } catch {
          return false;
        }
        if (!doc.childCount) return false;
        const slice =
          doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph'
            ? new Slice(doc.firstChild.content, 0, 0)
            : Slice.maxOpen(doc.content);
        view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
        return true;
      },
    },
  });
}
