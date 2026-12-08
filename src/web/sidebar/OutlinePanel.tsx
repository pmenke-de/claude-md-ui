import { useEffect, useState } from 'react';
import { type HeadingInfo, headings } from '../../shared/anchors.ts';
import { useEditorContext } from '../editor/EditorContext.tsx';
import { docUrl, navigate } from '../lib/router.ts';

/** Gliederung: headings of the open document; click scrolls, the heading in view is highlighted. */
export function OutlinePanel() {
  const { editor, doc, scrollContainer } = useEditorContext();
  const [items, setItems] = useState<HeadingInfo[]>([]);
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    if (!editor) {
      setItems([]);
      return;
    }
    let timer: number | null = null;
    const update = () => setItems(headings(editor.state.doc));
    const schedule = () => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        update();
      }, 150);
    };
    update();
    editor.on('update', schedule);
    return () => {
      editor.off('update', schedule);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [editor]);

  useEffect(() => {
    if (!editor || !scrollContainer) return;
    let frame = 0;
    const compute = () => {
      frame = 0;
      const box = scrollContainer.getBoundingClientRect();
      const atBottom = scrollContainer.scrollTop + scrollContainer.clientHeight >= scrollContainer.scrollHeight - 4;
      // Normally the last heading above a line below the toolbar; at the very bottom the last visible one.
      const limit = atBottom ? box.bottom - 40 : box.top + 140;
      let current: string | null = null;
      for (const item of items) {
        const element = editor.view.nodeDOM(item.pos);
        if (!(element instanceof HTMLElement)) continue;
        if (element.getBoundingClientRect().top <= limit) current = item.slug;
        else break;
      }
      setActive(current ?? items[0]?.slug ?? null);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(compute);
    };
    compute();
    scrollContainer.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scrollContainer.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [editor, scrollContainer, items]);

  if (!doc) return <p className="panel-empty">Kein Dokument geöffnet.</p>;
  if (!items.length) return <p className="panel-empty">Dieses Dokument hat keine Überschriften.</p>;
  const minLevel = Math.min(...items.map((item) => item.level));
  return (
    <nav className="outline" aria-label="Gliederung">
      <ul>
        {items.map((item) => (
          <li key={item.slug} style={{ paddingLeft: `${(item.level - minLevel) * 0.9}rem` }}>
            <a
              href={docUrl(doc.path, item.slug)}
              className={item.slug === active ? 'is-active' : undefined}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey) return;
                event.preventDefault();
                navigate(docUrl(doc.path, item.slug), { replace: true });
              }}
            >
              {item.text || '(leer)'}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
