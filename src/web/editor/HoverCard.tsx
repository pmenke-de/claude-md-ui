import type { Editor } from '@tiptap/core';
import { DOMSerializer, Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { getEditorSchema } from '../../shared/extensions.ts';
import { loadParsedDoc } from '../links/docCache.ts';
import { followTarget, type LinkEnv, targetOfElement } from '../links/env.ts';
import type { LinkTarget } from '../links/paths.ts';
import { cutSection, type Section } from '../links/section.ts';
import { encodePath } from '../lib/router.ts';
import { goToDefinition } from '../refs/navigate.ts';
import { buildDefinitionPreview, type DefinitionPreview } from '../refs/preview.ts';
import { markDomRefs } from '../refs/render.tsx';
import { followRefTarget, REF_SELECTOR, type RefHoverTarget, refTargetOfElement } from '../refs/resolve.ts';
import { refStore } from '../refs/store.ts';
import { Icon } from '../shell/icons.tsx';
import { resolveImageSrc } from './extensions/nodeViews.ts';
import { MOD } from './Toolbar.tsx';

const SHOW_DELAY = 450;
const HIDE_DELAY = 220;
const LINK_SELECTOR = 'a[href], [data-raw-inline="wikilink"]';
/** Cards inside cards: an identifier in a preview is hoverable this many levels deep. */
const MAX_DEPTH = 2;

export type HoverTarget = RefHoverTarget;

interface CardState {
  anchor: DOMRect;
  target: HoverTarget;
}

export interface HoverHostProps {
  /** Element (or the whole document) whose descendants are watched. */
  root: HTMLElement | Document | null;
  selector: string;
  resolve: (element: Element) => HoverTarget | null;
  follow: (target: HoverTarget) => void;
  /** Elements below `root` that another host handles. */
  ignore?: (element: Element) => boolean;
  /** Path of the document the root shows (for `#anchor` links and live previews). */
  currentPath?: string;
  /** The open editor's document, used for previews of `currentPath`. */
  liveDoc?: () => PmNode | null;
  /** Read-only content: a plain click on a mark follows it. */
  clickFollows?: boolean;
  /** Whether the hint mentions Cmd/Ctrl+click (editable text). */
  modClick?: boolean;
  depth?: number;
}

/** Read-only preview content; identifiers in it are marked and hoverable (nested card). */
function PreviewBody({ build, docPath, depth }: { build: () => Node; docPath: string; depth: number }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    element.replaceChildren(build());
    for (const image of element.querySelectorAll('img')) image.src = resolveImageSrc(image.getAttribute('src') ?? '', docPath);
    for (const input of element.querySelectorAll('input')) input.disabled = true;
    markDomRefs(element, docPath);
  }, [element, build, docPath]);
  return (
    <>
      <div className="hover-card-body doc-content is-preview" ref={setElement} />
      {depth < MAX_DEPTH && element && (
        <HoverCardHost root={element} selector={REF_SELECTOR} resolve={refTargetOfElement} follow={followRefTarget} clickFollows depth={depth + 1} />
      )}
    </>
  );
}

function SectionPreview({ section, docPath, depth }: { section: Section; docPath: string; depth: number }) {
  const build = useMemo(() => () => DOMSerializer.fromSchema(getEditorSchema()).serializeFragment(Fragment.fromArray(section.blocks)), [section]);
  return <PreviewBody build={build} docPath={docPath} depth={depth} />;
}

interface LinkCardProps {
  target: LinkTarget;
  href: string;
  currentPath: string;
  liveDoc?: () => PmNode | null;
  modClick: boolean;
  depth: number;
}

function LinkCardContent({ target, href, currentPath, liveDoc, modClick, depth }: LinkCardProps) {
  const [section, setSection] = useState<Section | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    setSection(null);
    setError(false);
    const live = liveDoc?.() ?? null;
    if (target.kind === 'anchor') {
      if (live) setSection(cutSection(live, target.slug));
      else setError(true);
      return;
    }
    if (target.kind !== 'doc') return;
    if (live && target.doc.path === currentPath) {
      setSection(cutSection(live, target.slug));
      return;
    }
    let cancelled = false;
    loadParsedDoc(target.doc).then(
      (parsed) => {
        if (!cancelled) setSection(cutSection(parsed.doc, target.slug));
      },
      () => {
        if (!cancelled) setError(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [target, currentPath, liveDoc]);

  if (target.kind === 'external') {
    let host = target.url;
    try {
      host = new URL(target.url).host || target.url;
    } catch {
      // Not a parseable URL (e.g. mailto:); show it as is.
    }
    return (
      <>
        <div className="hover-card-title">
          <Icon name="external" size={13} /> {host}
        </div>
        <div className="hover-card-url">{target.url}</div>
        <div className="hover-card-hint">Klicken öffnet einen neuen Tab</div>
      </>
    );
  }
  if (target.kind === 'broken') {
    return (
      <>
        <div className="hover-card-title is-broken">Ziel nicht gefunden</div>
        <div className="hover-card-url">{target.reason === 'outside' ? `${href} zeigt aus dem Dokumentenordner hinaus` : target.path}</div>
      </>
    );
  }
  if (target.kind === 'file') {
    const isImage = /\.(png|jpe?g|gif|svg|webp|avif)$/i.test(target.path);
    return (
      <>
        <div className="hover-card-title">
          <Icon name="file" size={13} /> {target.path}
        </div>
        {isImage && <img className="hover-card-image" src={'/files/' + encodePath(target.path)} alt="" />}
        <div className="hover-card-hint">Klicken öffnet die Datei</div>
      </>
    );
  }
  const docTitle = target.kind === 'doc' ? target.doc.title || target.doc.path : 'Dieses Dokument';
  const path = target.kind === 'doc' ? target.doc.path : null;
  return (
    <>
      <div className="hover-card-title">
        <Icon name="file" size={13} /> {docTitle}
        {section?.heading && <span className="hover-card-heading"> › {section.heading.text}</span>}
      </div>
      {path && <div className="hover-card-path">{path}</div>}
      {section?.missing && target.slug && <div className="hover-card-warning">Überschrift „{target.slug}“ nicht gefunden – zeige den Anfang.</div>}
      {error && <div className="hover-card-warning">Vorschau konnte nicht geladen werden.</div>}
      {!section && !error && <div className="hover-card-loading">Lade Vorschau …</div>}
      {section && <SectionPreview section={section} docPath={path ?? currentPath} depth={depth} />}
      {section?.truncated && <div className="hover-card-more">…</div>}
      <div className="hover-card-hint">Klicken{modClick ? ` oder ${MOD}-Klick auf den Link` : ''} öffnet</div>
    </>
  );
}

const KIND_LABEL = { heading: 'Abschnitt', row: 'Tabellenzeile', item: 'Listenpunkt', paragraph: 'Absatz' } as const;

function RefCardContent({ id, basePath, modClick, depth, onClose }: { id: string; basePath: string; modClick: boolean; depth: number; onClose: () => void }) {
  useSyncExternalStore(refStore.subscribe, refStore.getDefsVersion);
  const definitions = refStore.definitions(id, basePath);
  const preferred = definitions[0] ?? null;
  const [preview, setPreview] = useState<DefinitionPreview | 'loading' | 'error' | 'missing'>('loading');
  const key = preferred ? `${preferred.docId}:${preferred.definition.kind}:${preferred.definition.pos}` : '';

  useEffect(() => {
    if (!preferred) {
      setPreview('missing');
      return;
    }
    setPreview('loading');
    const build = (doc: PmNode) => buildDefinitionPreview(doc, preferred.definition, preferred.path) ?? 'missing';
    const live = refStore.liveDoc(preferred.docId);
    if (live) {
      setPreview(build(live));
      return;
    }
    const info = refStore.doc(preferred.docId);
    if (!info) {
      setPreview('error');
      return;
    }
    let cancelled = false;
    loadParsedDoc(info).then(
      (parsed) => {
        if (!cancelled) setPreview(build(parsed.doc));
      },
      () => {
        if (!cancelled) setPreview('error');
      },
    );
    return () => {
      cancelled = true;
    };
    // `key` identifies the preferred definition.
  }, [key]);

  const build = useMemo(() => (typeof preview === 'object' ? () => preview.element : null), [preview]);

  if (!preferred) return <div className="hover-card-title is-broken">{id} ist nicht (mehr) definiert</div>;
  const { definition } = preferred;
  const doc = refStore.doc(preferred.docId);
  const otherDoc = preferred.path !== basePath;
  return (
    <>
      <div className="hover-card-title ref-card-title">
        <span className="ref-card-id">{id}</span>
        <span className="ref-card-name">{definition.title || KIND_LABEL[definition.kind]}</span>
      </div>
      <div className="hover-card-path">
        {KIND_LABEL[definition.kind]}
        {otherDoc && (
          <>
            {' in '}
            <span className="ref-card-doc">{doc?.title || preferred.path}</span>
            {doc?.title && <span> · {preferred.path}</span>}
          </>
        )}
      </div>
      {preview === 'loading' && <div className="hover-card-loading">Lade Vorschau …</div>}
      {preview === 'error' && <div className="hover-card-warning">Vorschau konnte nicht geladen werden.</div>}
      {preview === 'missing' && <div className="hover-card-warning">Die Definition wurde gerade geändert.</div>}
      {build && <PreviewBody build={build} docPath={preferred.path} depth={depth} />}
      {typeof preview === 'object' && preview.truncated && <div className="hover-card-more">… weiter im Dokument</div>}
      {definitions.length > 1 && (
        <div className="ref-card-alternatives">
          Auch definiert:
          {definitions.slice(1).map((alternative) => (
            <button
              key={`${alternative.docId}:${alternative.definition.pos}`}
              type="button"
              className="ref-card-alternative"
              onClick={(event) => {
                event.stopPropagation();
                goToDefinition(alternative);
                onClose();
              }}
            >
              {alternative.path === basePath ? 'hier' : alternative.path} ({KIND_LABEL[alternative.definition.kind]})
            </button>
          ))}
        </div>
      )}
      <div className="hover-card-hint">Klicken{modClick ? ` oder ${MOD}-Klick im Text` : ''} springt zur Definition</div>
    </>
  );
}

/**
 * Preview card for links and identifier references under the mouse pointer (after a short
 * delay). Stays open while the pointer is on the card; Escape closes it. Cards render into
 * `document.body` through a portal; React treats the portal as part of its parent for
 * enter/leave, so a card opened from inside another card keeps the parent open.
 */
export function HoverCardHost({ root, selector, resolve, follow, ignore, currentPath = '', liveDoc, clickFollows = false, modClick = false, depth = 0 }: HoverHostProps) {
  const [card, setCard] = useState<CardState | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const showTimer = useRef<number | null>(null);
  const hideTimer = useRef<number | null>(null);
  const currentElement = useRef<Element | null>(null);
  const latest = useRef({ selector, resolve, follow, ignore });
  useEffect(() => {
    latest.current = { selector, resolve, follow, ignore };
  });

  useEffect(() => {
    if (!root) return;
    const clear = (timer: { current: number | null }) => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
    const markOf = (event: Event): Element | null => {
      const target = event.target instanceof Element ? event.target : null;
      const element = target?.closest(latest.current.selector) ?? null;
      if (!element || !root.contains(element)) return null;
      if (latest.current.ignore?.(element)) return null;
      return element;
    };
    const close = () => {
      clear(showTimer);
      currentElement.current = null;
      setCard(null);
    };
    const onOver = (event: Event) => {
      const element = markOf(event);
      if (!element) return;
      clear(hideTimer);
      if (element === currentElement.current) return;
      clear(showTimer);
      currentElement.current = element;
      showTimer.current = window.setTimeout(() => {
        const target = latest.current.resolve(element);
        if (!target || !element.isConnected) return;
        setCard({ anchor: element.getBoundingClientRect(), target });
      }, SHOW_DELAY);
    };
    const onOut = (event: Event) => {
      const element = markOf(event);
      if (!element) return;
      const next = (event as MouseEvent).relatedTarget as Node | null;
      if (next && (element.contains(next) || cardRef.current?.contains(next))) return;
      clear(showTimer);
      hideTimer.current = window.setTimeout(() => {
        currentElement.current = null;
        setCard(null);
      }, HIDE_DELAY);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || (event.target instanceof Node && root.contains(event.target))) close();
    };
    const onClick = (event: MouseEvent) => {
      const element = markOf(event);
      if (!element || event.button !== 0 || event.shiftKey || event.altKey) return;
      const target = latest.current.resolve(element);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      latest.current.follow(target);
    };
    root.addEventListener('mouseover', onOver);
    root.addEventListener('mouseout', onOut);
    if (clickFollows) root.addEventListener('click', onClick as EventListener, true);
    window.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('mouseover', onOver);
      root.removeEventListener('mouseout', onOut);
      root.removeEventListener('click', onClick as EventListener, true);
      window.removeEventListener('keydown', onKey);
      clear(showTimer);
      clear(hideTimer);
    };
  }, [root, clickFollows]);

  useLayoutEffect(() => {
    const element = cardRef.current;
    if (!card || !element) {
      setPosition(null);
      return;
    }
    const place = () => {
      const rect = element.getBoundingClientRect();
      const margin = 8;
      let top = card.anchor.bottom + 6;
      if (top + rect.height > window.innerHeight - margin) top = Math.max(margin, card.anchor.top - rect.height - 6);
      const left = Math.max(margin, Math.min(card.anchor.left, window.innerWidth - rect.width - margin));
      setPosition((previous) => (previous && previous.left === left && previous.top === top ? previous : { left, top }));
    };
    place();
    // Previews load asynchronously; keep the card inside the viewport when it grows.
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [card]);

  if (!card) return null;
  const close = () => {
    currentElement.current = null;
    setCard(null);
  };
  const { target } = card;
  return createPortal(
    <div
      ref={cardRef}
      className={target.kind === 'ref' ? 'hover-card is-ref' : 'hover-card'}
      role="tooltip"
      data-testid="hover-card"
      data-depth={depth}
      style={position ? { left: position.left, top: position.top } : { left: -9999, top: 0 }}
      onMouseEnter={() => {
        if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }}
      onMouseLeave={() => {
        hideTimer.current = window.setTimeout(close, HIDE_DELAY);
      }}
      onClick={(event) => {
        if (event.defaultPrevented) return;
        event.stopPropagation();
        latest.current.follow(target);
        close();
      }}
    >
      {target.kind === 'ref' ? (
        <RefCardContent id={target.id} basePath={target.basePath} modClick={modClick} depth={depth} onClose={close} />
      ) : (
        <LinkCardContent target={target.target} href={target.href} currentPath={currentPath} liveDoc={liveDoc} modClick={modClick} depth={depth} />
      )}
    </div>,
    document.body,
  );
}

/** Preview cards for links and identifier references in the editor. */
export function HoverCard({ editor, env }: { editor: Editor; env: LinkEnv }) {
  const liveDoc = useMemo(() => () => (editor.isDestroyed ? null : editor.state.doc), [editor]);
  const resolve = (element: Element): HoverTarget | null => {
    if (element.closest(REF_SELECTOR)) return refTargetOfElement(element);
    const target = targetOfElement(element, env);
    return target ? { kind: 'link', target, href: element.getAttribute('href') ?? element.getAttribute('data-source') ?? '' } : null;
  };
  return (
    <HoverCardHost
      root={editor.view.dom}
      selector={`${LINK_SELECTOR}, ${REF_SELECTOR}`}
      resolve={resolve}
      follow={(target) => (target.kind === 'link' ? followTarget(target.target, env) : followRefTarget(target))}
      currentPath={env.currentPath}
      liveDoc={liveDoc}
      modClick
    />
  );
}
