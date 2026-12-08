import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { isFormatActive, toggleFormat } from './atomFormatting.ts';
import type { ReactNode } from 'react';
import { Icon, type IconName } from '../shell/icons.tsx';
import type { ConnectionState } from './EditorContext.tsx';

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD = isMac ? '⌘' : 'Strg+';

export function ToolButton({
  icon,
  text,
  label,
  active,
  disabled,
  onClick,
  className,
}: {
  icon?: IconName;
  text?: ReactNode;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`tool-button${active ? ' is-active' : ''}${className ? ' ' + className : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {icon ? <Icon name={icon} /> : text}
    </button>
  );
}

const CONNECTION_TEXT: Record<ConnectionState, string> = {
  connected: 'Verbunden',
  connecting: 'Verbindung wird wiederhergestellt …',
  disconnected: 'Getrennt – Änderungen werden nachgereicht',
};

export function Toolbar({
  editor,
  connection,
  showSource,
  onToggleSource,
  onLink,
  onImage,
}: {
  editor: Editor;
  connection: ConnectionState;
  showSource: boolean;
  onToggleSource: () => void;
  onLink: () => void;
  onImage?: () => void;
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      block: e.isActive('heading', { level: 1 })
        ? 'h1'
        : e.isActive('heading', { level: 2 })
          ? 'h2'
          : e.isActive('heading', { level: 3 })
            ? 'h3'
            : e.isActive('heading', { level: 4 })
              ? 'h4'
              : e.isActive('paragraph')
                ? 'p'
                : '',
      bold: isFormatActive(e, 'bold'),
      italic: isFormatActive(e, 'italic'),
      strike: isFormatActive(e, 'strike'),
      code: isFormatActive(e, 'code'),
      link: isFormatActive(e, 'link'),
      bulletList: e.isActive('bulletList'),
      orderedList: e.isActive('orderedList'),
      taskList: e.isActive('taskList'),
      blockquote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
  const chain = () => editor.chain().focus();
  const off = showSource;
  return (
    <div className="toolbar" role="toolbar" aria-label="Formatierung">
      <div className="toolbar-group">
        <ToolButton icon="undo" label={`Rückgängig (${MOD}Z)`} disabled={off || !state.canUndo} onClick={() => chain().undo().run()} />
        <ToolButton icon="redo" label={`Wiederholen (${MOD}⇧Z)`} disabled={off || !state.canRedo} onClick={() => chain().redo().run()} />
      </div>
      <div className="toolbar-group">
        <select
          className="block-select"
          aria-label="Absatzformat"
          disabled={off}
          value={state.block}
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'p') chain().setParagraph().run();
            else if (value) chain().setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 | 4 }).run();
          }}
        >
          {state.block === '' && <option value="">Format</option>}
          <option value="p">Absatz</option>
          <option value="h1">Überschrift 1</option>
          <option value="h2">Überschrift 2</option>
          <option value="h3">Überschrift 3</option>
          <option value="h4">Überschrift 4</option>
        </select>
      </div>
      <div className="toolbar-group">
        <ToolButton text={<b>F</b>} label={`Fett (${MOD}B)`} active={state.bold} disabled={off} onClick={() => toggleFormat(editor, 'bold')} />
        <ToolButton text={<i>K</i>} label={`Kursiv (${MOD}I)`} active={state.italic} disabled={off} onClick={() => toggleFormat(editor, 'italic')} />
        <ToolButton icon="strike" label={`Durchgestrichen (${MOD}⇧S)`} active={state.strike} disabled={off} onClick={() => toggleFormat(editor, 'strike')} />
        <ToolButton icon="code" label={`Code (${MOD}E)`} active={state.code} disabled={off} onClick={() => toggleFormat(editor, 'code')} />
        <ToolButton icon="link" label={`Link (${MOD}K)`} active={state.link} disabled={off} onClick={onLink} />
      </div>
      <div className="toolbar-group">
        <ToolButton icon="bulletList" label="Aufzählung" active={state.bulletList} disabled={off} onClick={() => chain().toggleBulletList().run()} />
        <ToolButton icon="orderedList" label="Nummerierte Liste" active={state.orderedList} disabled={off} onClick={() => chain().toggleOrderedList().run()} />
        <ToolButton icon="taskList" label="Aufgabenliste" active={state.taskList} disabled={off} onClick={() => chain().toggleTaskList().run()} />
      </div>
      <div className="toolbar-group">
        <ToolButton icon="quote" label="Zitat" active={state.blockquote} disabled={off} onClick={() => chain().toggleBlockquote().run()} />
        <ToolButton icon="codeBlock" label="Codeblock" active={state.codeBlock} disabled={off} onClick={() => chain().toggleCodeBlock().run()} />
        <ToolButton icon="rule" label="Trennlinie" disabled={off} onClick={() => chain().setHorizontalRule().run()} />
        {onImage && <ToolButton icon="image" label="Bild einfügen" disabled={off} onClick={onImage} />}
        <ToolButton
          icon="table"
          label="Tabelle einfügen"
          active={state.table}
          disabled={off || state.table}
          onClick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
        />
      </div>
      {state.table && !off && (
        <div className="toolbar-group toolbar-table" aria-label="Tabelle">
          <ToolButton icon="rowBefore" label="Zeile darüber einfügen" onClick={() => chain().addRowBefore().run()} />
          <ToolButton icon="rowAfter" label="Zeile darunter einfügen" onClick={() => chain().addRowAfter().run()} />
          <ToolButton icon="colBefore" label="Spalte links einfügen" onClick={() => chain().addColumnBefore().run()} />
          <ToolButton icon="colAfter" label="Spalte rechts einfügen" onClick={() => chain().addColumnAfter().run()} />
          <ToolButton icon="rowDelete" label="Zeile löschen" onClick={() => chain().deleteRow().run()} />
          <ToolButton icon="colDelete" label="Spalte löschen" onClick={() => chain().deleteColumn().run()} />
          <ToolButton icon="trash" label="Tabelle löschen" onClick={() => chain().deleteTable().run()} />
        </div>
      )}
      <div className="toolbar-spacer" />
      <span className={`connection connection-${connection}`} title={CONNECTION_TEXT[connection]} data-testid="connection">
        <span className="connection-dot" aria-hidden="true" />
        {connection !== 'connected' && <span className="connection-text">{CONNECTION_TEXT[connection]}</span>}
      </span>
      <ToolButton icon="markdown" label={showSource ? 'Zurück zum Editor' : 'Markdown-Quelltext anzeigen'} active={showSource} onClick={onToggleSource} className="source-toggle" />
    </div>
  );
}
