import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { useEditorState } from '@tiptap/react';
import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../shell/icons.tsx';

/**
 * Small panel below a selected image: edit the alt text, remove the image from the document
 * (the file stays in `assets/`).
 */
export function ImagePopover({ editor, scrollContainer }: { editor: Editor; scrollContainer: HTMLElement | null }) {
  const selected = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const selection = e.state.selection;
      if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return null;
      return { pos: selection.from, alt: String(selection.node.attrs.alt ?? ''), src: String(selection.node.attrs.src ?? '') };
    },
    equalityFn: (a, b) => a?.pos === b?.pos && a?.alt === b?.alt && a?.src === b?.src,
  });
  const [rect, setRect] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!selected) {
      setRect(null);
      return;
    }
    const place = () => {
      const dom = editor.view.nodeDOM(selected.pos);
      const element = dom instanceof HTMLElement ? (dom.querySelector('img') ?? dom) : null;
      if (!element) return setRect(null);
      const box = element.getBoundingClientRect();
      setRect({ top: box.bottom + 8, left: Math.max(8, Math.min(box.left, window.innerWidth - 340)) });
    };
    place();
    scrollContainer?.addEventListener('scroll', place, { passive: true });
    window.addEventListener('resize', place);
    return () => {
      scrollContainer?.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [editor, selected, scrollContainer]);

  if (!selected || !rect || !editor.isEditable) return null;
  const setAlt = (alt: string) => {
    const node = editor.state.doc.nodeAt(selected.pos);
    if (node?.type.name !== 'image') return;
    editor.view.dispatch(editor.state.tr.setNodeAttribute(selected.pos, 'alt', alt));
  };
  return createPortal(
    <div className="image-popover" style={{ top: rect.top, left: rect.left }} role="dialog" aria-label="Bild" data-testid="image-popover">
      <label className="image-popover-field">
        <span>Alternativtext</span>
        <input
          type="text"
          value={selected.alt}
          placeholder="Beschreibung des Bildes"
          onChange={(event) => setAlt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.preventDefault();
              editor.commands.focus();
            }
          }}
        />
      </label>
      <button
        type="button"
        className="button image-popover-remove"
        title="Entfernt das Bild aus dem Dokument; die Datei bleibt erhalten"
        onClick={() => editor.chain().focus().deleteRange({ from: selected.pos, to: selected.pos + 1 }).run()}
      >
        <Icon name="trash" size={14} /> Bild entfernen
      </button>
    </div>,
    document.body,
  );
}
