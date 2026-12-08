import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CapturedLink, DocInfo, RelinkSkipped } from '../../shared/api.ts';
import { basename, docLabel, stripMd } from '../links/paths.ts';
import { api, ApiRequestError, errorText } from '../lib/api.ts';
import { docPathFromPathname, docUrl, navigate, useLocation } from '../lib/router.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';
import { useToast } from '../lib/toast.tsx';
import { Icon } from '../shell/icons.tsx';
import { Menu, type MenuItem } from '../shell/Menu.tsx';
import { useApp } from '../state/app.tsx';
import { useAttentionCounts } from '../threads/store.ts';
import { ancestors, buildTree, ensureMd, filterTree, type FolderNode } from './model.ts';

type Editing =
  | { mode: 'new-doc'; dir: string }
  | { mode: 'new-folder'; dir: string }
  | { mode: 'rename-doc'; doc: DocInfo }
  | { mode: 'rename-folder'; path: string };

type Row =
  | { kind: 'folder'; key: string; depth: number; folder: FolderNode; expanded: boolean }
  | { kind: 'doc'; key: string; depth: number; doc: DocInfo }
  | { kind: 'input'; key: string; depth: number; editing: Editing };

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

function TreeInput({ editing, onSubmit, onCancel }: { editing: Editing; onSubmit: (value: string) => Promise<string | null>; onCancel: () => void }) {
  const initial =
    editing.mode === 'rename-doc' ? editing.doc.path : editing.mode === 'rename-folder' ? editing.path : '';
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    if (editing.mode === 'rename-doc') {
      const start = initial.lastIndexOf('/') + 1;
      input.setSelectionRange(start, initial.toLowerCase().endsWith('.md') ? initial.length - 3 : initial.length);
    } else input.select();
  }, [editing, initial]);
  const placeholder = {
    'new-doc': 'Dateiname, z. B. notizen.md',
    'new-folder': 'Ordnername',
    'rename-doc': 'Neuer Pfad',
    'rename-folder': 'Neuer Ordnerpfad',
  }[editing.mode];
  const submit = async () => {
    const trimmed = value.trim();
    if (!trimmed || trimmed === initial) return onCancel();
    setBusy(true);
    const message = await onSubmit(trimmed);
    setBusy(false);
    if (message) setError(message);
  };
  return (
    <div className="tree-input">
      <input
        ref={ref}
        value={value}
        disabled={busy}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => {
          setValue(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') void submit();
          else if (event.key === 'Escape') onCancel();
        }}
        onBlur={() => {
          if (!busy && !error) onCancel();
        }}
      />
      {error && <div className="tree-input-error">{error}</div>}
    </div>
  );
}

/** Folders created in this browser session; shown even while they contain no document. */
const createdDirs = new Set<string>();

function Badges({ doc, openThreads }: { doc: DocInfo; openThreads: number }) {
  return (
    <span className="tree-badges">
      {doc.unreadClaudeMessages > 0 && (
        <span className="badge badge-accent" title={`${doc.unreadClaudeMessages} ungelesene Nachricht(en) von Claude`}>
          {doc.unreadClaudeMessages}
        </span>
      )}
      {openThreads > 0 && (
        <span className="badge" title={`${openThreads} offene Thread(s)`}>
          <Icon name="message" size={11} />
          {openThreads}
        </span>
      )}
      {doc.unseenClaudeChanges && <span className="badge-dot" title="Ungesehene Änderungen von Claude" />}
    </span>
  );
}

export function Tree() {
  const { tree, refreshTree } = useApp();
  const attention = useAttentionCounts();
  const toast = useToast();
  const location = useLocation();
  const currentPath = docPathFromPathname(location.pathname);
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(loadSetting<string[]>('tree.collapsed', [])));
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const setCollapsedPersist = useCallback((update: (set: Set<string>) => void) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      update(next);
      saveSetting('tree.collapsed', [...next]);
      return next;
    });
  }, []);

  // Keep the open document visible.
  useEffect(() => {
    if (!currentPath) return;
    const parents = ancestors(currentPath);
    if (parents.some((path) => collapsed.has(path))) setCollapsedPersist((set) => parents.forEach((path) => set.delete(path)));
  }, [currentPath, collapsed, setCollapsedPersist]);

  const root = useMemo(() => {
    const docs = tree?.docs ?? [];
    // Folders without documents (e.g. an assets folder with only images; non-Markdown files are
    // not listed) are hidden, except those created in this session, which are about to be filled.
    const dirs = (tree?.dirs ?? []).filter((dir) => createdDirs.has(dir) || docs.some((doc) => doc.path.startsWith(dir + '/')) || [...createdDirs].some((made) => made.startsWith(dir + '/')));
    const full = buildTree(docs, dirs);
    return filter.trim() ? filterTree(full, filter.trim()) : full;
  }, [tree, filter]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const filtering = Boolean(filter.trim());
    const inputRow = (dir: string, depth: number) => {
      if (editing && (editing.mode === 'new-doc' || editing.mode === 'new-folder') && editing.dir === dir) {
        out.push({ kind: 'input', key: `input:${dir}`, depth, editing });
      }
    };
    const walk = (node: FolderNode, depth: number) => {
      if (node.path === '') inputRow('', depth);
      for (const folder of node.folders) {
        if (editing?.mode === 'rename-folder' && editing.path === folder.path) {
          out.push({ kind: 'input', key: `rename:${folder.path}`, depth, editing });
          continue;
        }
        const expanded = filtering || !collapsed.has(folder.path);
        out.push({ kind: 'folder', key: `f:${folder.path}`, depth, folder, expanded });
        if (expanded) {
          inputRow(folder.path, depth + 1);
          walk(folder, depth + 1);
        }
      }
      for (const doc of node.docs) {
        if (editing?.mode === 'rename-doc' && editing.doc.id === doc.id) out.push({ kind: 'input', key: `rename:${doc.id}`, depth, editing });
        else out.push({ kind: 'doc', key: `d:${doc.id}`, depth, doc });
      }
    };
    if (root) walk(root, 0);
    return out;
  }, [root, collapsed, editing, filter]);

  const announceRelinked = (result: { relinked?: DocInfo[]; relinkSkipped?: RelinkSkipped[]; capturedLinks?: CapturedLink[] }) => {
    const docs = result.relinked ?? [];
    if (docs.length) {
      const names = docs.slice(0, 3).map((doc) => doc.path);
      toast.show(`Links in ${docs.length === 1 ? '1 Dokument' : `${docs.length} Dokumenten`} angepasst: ${names.join(', ')}${docs.length > 3 ? ' …' : ''}`);
    }
    for (const skipped of result.relinkSkipped ?? []) toast.show(`Links in ${skipped.path} konnten nicht geprüft werden: ${skipped.reason}`, 'error');
    const captured = result.capturedLinks ?? [];
    if (captured.length) {
      toast.show(
        captured.length === 1
          ? 'Ein Link zeigte bisher ins Leere und erreicht jetzt das umbenannte Ziel – bitte prüfen:'
          : `${captured.length} Links zeigten bisher ins Leere und erreichen jetzt das umbenannte Ziel – bitte prüfen:`,
        'info',
        captured.slice(0, 6).map((link) => ({ label: `${link.path}: ${link.href}`, onClick: () => navigate(docUrl(link.path)) })),
      );
    }
  };

  const startNewDoc = (dir: string) => {
    if (dir) setCollapsedPersist((set) => set.delete(dir));
    setEditing({ mode: 'new-doc', dir });
  };

  const submit = async (current: Editing, value: string): Promise<string | null> => {
    try {
      if (current.mode === 'new-doc') {
        const path = join(current.dir, ensureMd(value.replace(/^\/+/, '')));
        const created = await api.createDoc({ path, content: `# ${stripMd(basename(path))}\n` });
        await refreshTree();
        setEditing(null);
        navigate(docUrl(created.path));
      } else if (current.mode === 'new-folder') {
        const path = join(current.dir, value.replace(/^\/+|\/+$/g, ''));
        await api.createDir({ path });
        createdDirs.add(path);
        if (current.dir) setCollapsedPersist((set) => set.delete(current.dir));
        await refreshTree();
        setEditing(null);
      } else if (current.mode === 'rename-doc') {
        const path = ensureMd(value.replace(/^\/+/, ''));
        const renamed = await api.renameDoc(current.doc.id, { path });
        announceRelinked(renamed);
        await refreshTree();
        setEditing(null);
        if (currentPath === current.doc.path) navigate(docUrl(path) + location.hash, { replace: true });
      } else {
        const target = value.replace(/^\/+|\/+$/g, '');
        const moved = await api.renameDir({ from: current.path, to: target });
        if (createdDirs.has(current.path)) createdDirs.add(target);
        announceRelinked(moved);
        await refreshTree();
        setEditing(null);
        if (currentPath?.startsWith(current.path + '/')) {
          navigate(docUrl(target + currentPath.slice(current.path.length)) + location.hash, { replace: true });
        }
      }
      return null;
    } catch (error) {
      return errorText(error);
    }
  };

  const remove = async (doc: DocInfo) => {
    if (!window.confirm(`„${docLabel(doc)}“ (${doc.path}) in den Papierkorb verschieben?`)) return;
    try {
      await api.deleteDoc(doc.id);
      await refreshTree();
      if (currentPath === doc.path) navigate('/', { replace: true });
    } catch (error) {
      toast.show(`Löschen fehlgeschlagen: ${errorText(error)}`, 'error');
    }
  };

  const removeFolder = async (path: string) => {
    if (!window.confirm(`Ordner „${path}“ löschen?`)) return;
    try {
      await api.deleteDir({ path });
      await refreshTree();
    } catch (error) {
      const notEmpty = error instanceof ApiRequestError && error.code === 'conflict';
      toast.show(notEmpty ? 'Der Ordner ist nicht leer. Nur leere Ordner können gelöscht werden.' : `Löschen fehlgeschlagen: ${errorText(error)}`, 'error');
    }
  };

  const restore = async (id: number) => {
    try {
      await api.restoreDoc(id);
      await refreshTree();
    } catch (error) {
      toast.show(`Wiederherstellen fehlgeschlagen: ${errorText(error)}`, 'error');
    }
  };

  const docMenu = (doc: DocInfo): MenuItem[] => [
    { label: 'Öffnen', onSelect: () => navigate(docUrl(doc.path)) },
    { label: 'Umbenennen / Verschieben …', onSelect: () => setEditing({ mode: 'rename-doc', doc }) },
    { label: 'In den Papierkorb', danger: true, onSelect: () => void remove(doc) },
  ];
  const folderMenu = (path: string): MenuItem[] => [
    { label: 'Neues Dokument …', onSelect: () => startNewDoc(path) },
    { label: 'Neuer Unterordner …', onSelect: () => setEditing({ mode: 'new-folder', dir: path }) },
    { label: 'Ordner umbenennen / verschieben …', onSelect: () => setEditing({ mode: 'rename-folder', path }) },
    { label: 'Ordner löschen', danger: true, onSelect: () => void removeFolder(path) },
  ];
  const openMenu = (x: number, y: number, items: MenuItem[]) => setMenu({ x, y, items });

  const toggleFolder = (path: string, expand?: boolean) =>
    setCollapsedPersist((set) => {
      const shouldExpand = expand ?? set.has(path);
      if (shouldExpand) set.delete(path);
      else set.add(path);
    });

  const focusRow = (key: string) => {
    setFocusKey(key);
    listRef.current?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`)?.focus();
  };

  const onRowKeyDown = (event: KeyboardEvent, row: Row, index: number) => {
    const navigable = rows.filter((item) => item.kind !== 'input');
    const position = navigable.findIndex((item) => item.key === row.key);
    const move = (delta: number) => {
      const next = navigable[position + delta];
      if (next) focusRow(next.key);
    };
    switch (event.key) {
      case 'ArrowDown':
        move(1);
        break;
      case 'ArrowUp':
        if (position === 0) listRef.current?.parentElement?.querySelector<HTMLInputElement>('.tree-filter input')?.focus();
        else move(-1);
        break;
      case 'ArrowRight':
        if (row.kind === 'folder') {
          if (!row.expanded) toggleFolder(row.folder.path, true);
          else move(1);
        }
        break;
      case 'ArrowLeft': {
        if (row.kind === 'folder' && row.expanded) toggleFolder(row.folder.path, false);
        else {
          for (let i = index - 1; i >= 0; i--) {
            const candidate = rows[i];
            if (candidate.kind === 'folder' && candidate.depth < row.depth) {
              focusRow(candidate.key);
              break;
            }
          }
        }
        break;
      }
      case 'Enter':
      case ' ':
        if (row.kind === 'folder') toggleFolder(row.folder.path);
        else if (row.kind === 'doc') navigate(docUrl(row.doc.path));
        break;
      case 'F2':
        if (row.kind === 'doc') setEditing({ mode: 'rename-doc', doc: row.doc });
        else if (row.kind === 'folder') setEditing({ mode: 'rename-folder', path: row.folder.path });
        break;
      case 'Delete':
      case 'Backspace':
        if (row.kind === 'doc') void remove(row.doc);
        else if (row.kind === 'folder') void removeFolder(row.folder.path);
        break;
      case 'ContextMenu': {
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        openMenu(rect.left + 24, rect.bottom, row.kind === 'doc' ? docMenu(row.doc) : row.kind === 'folder' ? folderMenu(row.folder.path) : []);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  };

  const firstKey = rows.find((row) => row.kind !== 'input')?.key ?? null;
  const tabKey = focusKey && rows.some((row) => row.key === focusKey) ? focusKey : (rows.find((row) => row.kind === 'doc' && row.doc.path === currentPath)?.key ?? firstKey);

  return (
    <div className="tree">
      <div className="tree-toolbar">
        <div className="tree-filter">
          <Icon name="search" size={13} />
          <input
            type="search"
            placeholder="Filtern"
            aria-label="Dokumente filtern"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setFilter('');
              else if (event.key === 'ArrowDown' && firstKey) {
                event.preventDefault();
                focusRow(firstKey);
              } else if (event.key === 'Enter') {
                const firstDoc = rows.find((row) => row.kind === 'doc');
                if (firstDoc?.kind === 'doc') navigate(docUrl(firstDoc.doc.path));
              }
            }}
          />
        </div>
        <button type="button" className="icon-button" title="Neues Dokument" data-testid="tree-new-doc" onClick={() => startNewDoc('')}>
          <Icon name="filePlus" />
        </button>
        <button type="button" className="icon-button" title="Neuer Ordner" onClick={() => setEditing({ mode: 'new-folder', dir: '' })}>
          <Icon name="folderPlus" />
        </button>
      </div>
      <div className="tree-list" role="tree" aria-label="Dokumente" ref={listRef}>
        {!tree && <div className="tree-empty">Lade …</div>}
        {tree && !rows.length && <div className="tree-empty">{filter ? 'Keine Treffer.' : 'Noch keine Dokumente.'}</div>}
        {rows.map((row, index) => {
          const indent = { paddingLeft: `${0.5 + row.depth * 0.95}rem` };
          if (row.kind === 'input') {
            return (
              <div key={row.key} style={indent} className="tree-row tree-row-input">
                <TreeInput editing={row.editing} onSubmit={(value) => submit(row.editing, value)} onCancel={() => setEditing(null)} />
              </div>
            );
          }
          if (row.kind === 'folder') {
            const items = folderMenu(row.folder.path);
            return (
              <div
                key={row.key}
                data-row-key={row.key}
                role="treeitem"
                aria-expanded={row.expanded}
                tabIndex={row.key === tabKey ? 0 : -1}
                className="tree-row tree-folder"
                style={indent}
                onClick={() => {
                  setFocusKey(row.key);
                  toggleFolder(row.folder.path);
                }}
                onKeyDown={(event) => onRowKeyDown(event, row, index)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openMenu(event.clientX, event.clientY, items);
                }}
              >
                <Icon name="chevron" size={12} className={row.expanded ? 'chevron is-open' : 'chevron'} />
                <span className="tree-label">{row.folder.name}</span>
                <button
                  type="button"
                  className="tree-more"
                  tabIndex={-1}
                  title="Aktionen"
                  onClick={(event) => {
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    openMenu(rect.left, rect.bottom + 4, items);
                  }}
                >
                  <Icon name="more" size={14} />
                </button>
              </div>
            );
          }
          const doc = row.doc;
          const active = doc.path === currentPath;
          const name = basename(doc.path);
          const label = doc.title || stripMd(name);
          return (
            <div
              key={row.key}
              data-row-key={row.key}
              role="treeitem"
              data-testid="tree-doc"
              data-path={doc.path}
              data-unseen={doc.unseenClaudeChanges ? 'true' : undefined}
              aria-current={active ? 'page' : undefined}
              tabIndex={row.key === tabKey ? 0 : -1}
              className={`tree-row tree-doc${active ? ' is-active' : ''}${doc.unseenClaudeChanges ? ' has-unseen' : ''}`}
              style={indent}
              title={doc.path}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey) {
                  window.open(docUrl(doc.path), '_blank');
                  return;
                }
                setFocusKey(row.key);
                navigate(docUrl(doc.path));
              }}
              onKeyDown={(event) => onRowKeyDown(event, row, index)}
              onContextMenu={(event) => {
                event.preventDefault();
                openMenu(event.clientX, event.clientY, docMenu(doc));
              }}
            >
              <span className="tree-doc-text">
                <span className="tree-label">{label}</span>
                {doc.title && <span className="tree-filename">{name}</span>}
              </span>
              <Badges doc={doc} openThreads={attention.loaded ? (attention.counts.get(doc.id) ?? 0) : doc.openThreads} />
              <button
                type="button"
                className="tree-more"
                tabIndex={-1}
                title="Aktionen"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  openMenu(rect.left, rect.bottom + 4, docMenu(doc));
                }}
              >
                <Icon name="more" size={14} />
              </button>
            </div>
          );
        })}
      </div>
      {tree && tree.trash.length > 0 && (
        <div className={`tree-trash${trashOpen ? ' is-open' : ''}`}>
          <button type="button" className="tree-trash-toggle" aria-expanded={trashOpen} onClick={() => setTrashOpen(!trashOpen)}>
            <Icon name="chevron" size={12} className={trashOpen ? 'chevron is-open' : 'chevron'} />
            <Icon name="trash" size={13} /> Papierkorb <span className="count">{tree.trash.length}</span>
          </button>
          {trashOpen && (
            <ul>
              {tree.trash.map((item) => (
                <li key={`${item.id}-${item.deletedAt}`}>
                  <span className="trash-path" title={`gelöscht ${new Date(item.deletedAt).toLocaleString('de-DE')}`}>
                    {item.path}
                  </span>
                  <button type="button" className="link-button" onClick={() => void restore(item.id)}>
                    Wiederherstellen
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {menu && <Menu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  );
}
