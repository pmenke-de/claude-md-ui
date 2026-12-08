import type { Editor } from '@tiptap/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { type HeadingInfo, headings } from '../../shared/anchors.ts';
import { loadHeadingIndex } from '../links/docCache.ts';
import type { LinkEnv } from '../links/env.ts';
import { hrefFor } from '../links/paths.ts';
import { searchLinkTargets } from '../links/targets.ts';
import { clearAtomFormat, currentLinkHref, isInlineAtom, linkRangeAt, selectedAtom } from './atomFormatting.ts';
import { insertLink } from './extensions/wikiSuggestion.ts';

const LOOKS_LIKE_URL = /^([a-z][a-z0-9+.-]*:|\/\/|\.{1,2}\/|#)|\.md(#|$)|^[\w.-]+\.[a-z]{2,}(\/|$)/i;

interface Option {
  key: string;
  title: string;
  detail: string;
  href: string;
  label: string;
}

/** Link dialog (toolbar / Mod-k): search documents and headings, or enter a URL. */
export function LinkDialog({ editor, env, onClose }: { editor: Editor; env: LinkEnv; onClose: () => void }) {
  const existing = currentLinkHref(editor);
  const [query, setQuery] = useState(existing);
  const [index, setIndex] = useState(0);
  const [headingIndex, setHeadingIndex] = useState<Map<number, HeadingInfo[]>>(() => new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const selection = useRef(editor.state.selection);
  const atomSelected = useRef(selectedAtom(editor.state) !== null).current;

  useEffect(() => {
    inputRef.current?.select();
    let cancelled = false;
    void loadHeadingIndex(env.docs).then((result) => {
      if (!cancelled) setHeadingIndex(result);
    });
    return () => {
      cancelled = true;
    };
  }, [env.docs]);

  const options = useMemo<Option[]>(() => {
    const index = new Map(headingIndex);
    index.set(env.currentDocId, headings(editor.state.doc));
    const out: Option[] = [];
    const trimmed = query.trim();
    if (trimmed && LOOKS_LIKE_URL.test(trimmed)) {
      out.push({ key: 'url', title: trimmed, detail: 'Adresse übernehmen', href: trimmed, label: trimmed });
    }
    for (const candidate of searchLinkTargets(trimmed === existing ? '' : trimmed, env.docs, index, env.currentDocId, 40)) {
      out.push({
        key: candidate.key,
        title: candidate.heading ? `${'#'.repeat(candidate.heading.level)} ${candidate.heading.text}` : candidate.label,
        detail: candidate.doc.path,
        href: hrefFor(env.currentPath, candidate.doc.path, candidate.heading?.slug ?? null),
        label: candidate.label,
      });
    }
    return out;
  }, [query, existing, headingIndex, env, editor]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  /** A selected image or raw inline: its link lives in the `linkHref`/`linkTitle` attributes. */
  const setAtomLink = (href: string | null) => {
    if (!atomSelected) return false;
    const pos = selection.current.from;
    const node = editor.state.doc.nodeAt(pos);
    if (!node || !isInlineAtom(node)) return false;
    const attrs = { ...node.attrs, linkHref: href, linkTitle: href === null ? null : (node.attrs.linkTitle ?? null) };
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.setNodeMarkup(pos, undefined, attrs);
        return true;
      })
      .run();
    return true;
  };

  const apply = (option: Option) => {
    const { from, to, empty } = selection.current;
    if (setAtomLink(option.href)) return onClose();
    const chain = editor.chain().focus().setTextSelection({ from, to });
    if (empty) {
      const range = existing ? linkRangeAt(editor.state, from, existing) : null;
      if (range) chain.setTextSelection(range).setLink({ href: option.href }).run();
      else {
        chain.run();
        insertLink(editor, { from, to }, option.label, option.href);
      }
    } else {
      chain.extendMarkRange('link').setLink({ href: option.href }).run();
    }
    onClose();
  };

  const removeLink = () => {
    const { from, to, empty } = selection.current;
    if (setAtomLink(null)) return onClose();
    const range = empty && existing ? linkRangeAt(editor.state, from, existing) : null;
    editor
      .chain()
      .focus()
      .setTextSelection(range ?? { from, to })
      .extendMarkRange('link')
      .unsetLink()
      .command(({ tr }) => {
        clearAtomFormat(tr, tr.selection.from, tr.selection.to, 'link');
        return true;
      })
      .run();
    onClose();
  };

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
          editor.commands.focus();
        }
      }}
    >
      <div className="dialog link-dialog" role="dialog" aria-modal="true" aria-label="Link einfügen">
        <input
          ref={inputRef}
          className="dialog-input"
          placeholder="Dokument oder Überschrift suchen, oder URL eingeben"
          aria-label="Linkziel"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') setIndex((value) => Math.min(value + 1, options.length - 1));
            else if (event.key === 'ArrowUp') setIndex((value) => Math.max(value - 1, 0));
            else if (event.key === 'Enter') {
              if (options[index]) apply(options[index]);
            } else if (event.key === 'Escape') {
              onClose();
              editor.commands.focus();
            } else return;
            event.preventDefault();
          }}
        />
        <ul className="dialog-list" role="listbox" ref={listRef}>
          {options.map((option, position) => (
            <li
              key={option.key}
              role="option"
              aria-selected={position === index}
              className={position === index ? 'is-selected' : undefined}
              onMouseEnter={() => setIndex(position)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => apply(option)}
            >
              <span className="dialog-item-title">{option.title}</span>
              <span className="dialog-item-detail">{option.detail}</span>
            </li>
          ))}
          {!options.length && <li className="dialog-empty">Keine Treffer</li>}
        </ul>
        <div className="dialog-footer">
          <span className="muted">↑↓ wählen · ↵ übernehmen · Esc schließen</span>
          {existing && (
            <button type="button" className="link-button is-danger" onClick={removeLink}>
              Link entfernen
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
