import { useState, useSyncExternalStore } from 'react';
import type { DocInfo } from '../../shared/api.ts';
import type { RefMention } from '../../shared/refs.ts';
import { useEditorContext } from '../editor/EditorContext.tsx';
import { parseWikiLink, resolveHref, resolveWikiTarget } from '../links/paths.ts';
import { useApp } from '../state/app.tsx';
import { goToDefinition, goToPlace } from './navigate.ts';
import { useRefIndex } from './render.tsx';
import { type IndexedEntry, type ResolvedDefinition, refStore } from './store.ts';

interface Place {
  entry: IndexedEntry;
  mention: RefMention;
}

const MAX_PLACES = 60;

function PlaceList({ places, currentDocId }: { places: Place[]; currentDocId: number }) {
  return (
    <ul className="refs-places">
      {places.slice(0, MAX_PLACES).map(({ entry, mention }) => (
        <li key={`${entry.docId}:${mention.from}`}>
          <button type="button" className="refs-place" onClick={() => goToPlace(entry.docId, entry.path, mention.from, mention.context)}>
            {entry.docId !== currentDocId && <span className="refs-place-doc">{entry.path}</span>}
            <span className="refs-place-context">{mention.context || mention.value}</span>
          </button>
        </li>
      ))}
      {places.length > MAX_PLACES && <li className="refs-empty">… und {places.length - MAX_PLACES} weitere</li>}
    </ul>
  );
}

function linksTo(mention: RefMention, fromPath: string, docId: number, docsByPath: Map<string, DocInfo>): boolean {
  if (mention.kind === 'file') return refStore.resolveFile(mention.value, fromPath)?.id === docId;
  if (mention.kind === 'link') {
    const target = resolveHref(mention.value, { currentPath: fromPath, docsByPath });
    return target.kind === 'doc' && target.doc.id === docId;
  }
  const wiki = parseWikiLink(mention.value);
  return Boolean(wiki && resolveWikiTarget(wiki, { currentPath: fromPath, docsByPath })?.id === docId);
}

/** Referenzen: identifiers defined and used in the open document, and documents linking to it. */
export function RefsPanel() {
  const { doc } = useEditorContext();
  const { docsByPath } = useApp();
  useRefIndex();
  useSyncExternalStore(refStore.subscribe, refStore.getVersion);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [inboundOpen, setInboundOpen] = useState<Set<number>>(new Set());

  if (!doc) return <p className="panel-empty">Kein Dokument geöffnet.</p>;
  const entries = refStore.allEntries();
  const current = entries.find((entry) => entry.docId === doc.id);
  if (!current) return <p className="panel-empty">{refStore.building ? 'Index wird aufgebaut …' : 'Noch nicht indiziert.'}</p>;

  const preferredCache = new Map<string, ResolvedDefinition | null>();
  const preferred = (id: string, path: string) => {
    const key = `${id}\n${path}`;
    if (!preferredCache.has(key)) preferredCache.set(key, refStore.definitions(id, path)[0] ?? null);
    return preferredCache.get(key) ?? null;
  };

  // Places referring to identifiers whose preferred definition (seen from the referencing document) is here.
  const referencesTo = new Map<string, Place[]>();
  const inbound = new Map<number, Place[]>();
  for (const entry of entries) {
    for (const mention of entry.scan.mentions) {
      if (mention.kind === 'id') {
        const target = preferred(mention.value, entry.path);
        if (target?.docId !== doc.id) continue;
        const list = referencesTo.get(mention.value) ?? [];
        list.push({ entry, mention });
        referencesTo.set(mention.value, list);
        continue;
      }
      if (entry.docId === doc.id) continue;
      if (!linksTo(mention, entry.path, doc.id, docsByPath)) continue;
      const list = inbound.get(entry.docId) ?? [];
      list.push({ entry, mention });
      inbound.set(entry.docId, list);
    }
  }

  const seen = new Set<string>();
  const defined = current.scan.definitions.filter((definition) => !seen.has(definition.id) && seen.add(definition.id));
  const usedIds: string[] = [];
  const usedSeen = new Set<string>();
  for (const mention of current.scan.mentions) {
    if (mention.kind !== 'id' || usedSeen.has(mention.value) || !refStore.isDefined(mention.value)) continue;
    usedSeen.add(mention.value);
    usedIds.push(mention.value);
  }

  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  };

  return (
    <div className="refs-panel" data-testid="refs-panel">
      <section className="refs-section">
        <h3>Definiert hier</h3>
        {defined.length ? (
          <ul className="refs-list">
            {defined.map((definition) => {
              const places = referencesTo.get(definition.id) ?? [];
              return (
                <li key={`${definition.id}:${definition.pos}`} className="refs-item">
                  <button type="button" onClick={() => toggle(definition.id)} aria-expanded={open.has(definition.id)} title="Verweise anzeigen">
                    <span className="refs-id">{definition.id}</span>
                    <span className="refs-title">{definition.title}</span>
                    <span className="refs-count">{places.length}</span>
                  </button>
                  {open.has(definition.id) &&
                    (places.length ? <PlaceList places={places} currentDocId={doc.id} /> : <p className="refs-empty refs-places">Keine Verweise.</p>)}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="refs-empty">Keine Kennungen definiert.</p>
        )}
      </section>
      <section className="refs-section">
        <h3>Verwendet hier</h3>
        {usedIds.length ? (
          <ul className="refs-list">
            {usedIds.map((id) => {
              const target = preferred(id, current.path);
              if (!target) return null;
              return (
                <li key={id} className="refs-item">
                  <button type="button" onClick={() => goToDefinition(target)} title="Zur Definition">
                    <span className="refs-id">{id}</span>
                    <span className="refs-title">{target.definition.title}</span>
                    {target.docId !== doc.id && <span className="refs-count">{target.path}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="refs-empty">Keine Verweise auf Kennungen.</p>
        )}
      </section>
      <section className="refs-section">
        <h3>Verlinkt von</h3>
        {inbound.size ? (
          <ul className="refs-list">
            {[...inbound.entries()].map(([docId, places]) => (
              <li key={docId} className="refs-item">
                <button
                  type="button"
                  aria-expanded={inboundOpen.has(docId)}
                  onClick={() => {
                    const next = new Set(inboundOpen);
                    if (next.has(docId)) next.delete(docId);
                    else next.add(docId);
                    setInboundOpen(next);
                  }}
                >
                  <span className="refs-title">{places[0].entry.path}</span>
                  <span className="refs-count">{places.length}</span>
                </button>
                {inboundOpen.has(docId) && <PlaceList places={places} currentDocId={-1} />}
              </li>
            ))}
          </ul>
        ) : (
          <p className="refs-empty">Kein anderes Dokument verweist hierher.</p>
        )}
      </section>
      {refStore.building && <p className="refs-empty">Index wird aufgebaut …</p>}
    </div>
  );
}
