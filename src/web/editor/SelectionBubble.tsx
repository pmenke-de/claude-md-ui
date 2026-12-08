import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { isFormatActive, toggleFormat } from './atomFormatting.ts';
import { BubbleMenu } from '@tiptap/react/menus';
import { Icon } from '../shell/icons.tsx';
import { useEditorContext } from './EditorContext.tsx';
import { MOD, ToolButton } from './Toolbar.tsx';

export function SelectionBubble({ editor, onLink }: { editor: Editor; onLink: () => void }) {
  const { onAskAboutSelection } = useEditorContext();
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: isFormatActive(e, 'bold'),
      italic: isFormatActive(e, 'italic'),
      strike: isFormatActive(e, 'strike'),
      code: isFormatActive(e, 'code'),
      link: isFormatActive(e, 'link'),
      inCode: e.isActive('codeBlock') || e.isActive('rawBlock'),
    }),
  });
  return (
    <BubbleMenu editor={editor} className="bubble" options={{ placement: 'top', offset: 8 }}>
      {!state.inCode && (
        <>
          <ToolButton text={<b>F</b>} label={`Fett (${MOD}B)`} active={state.bold} onClick={() => toggleFormat(editor, 'bold')} />
          <ToolButton text={<i>K</i>} label={`Kursiv (${MOD}I)`} active={state.italic} onClick={() => toggleFormat(editor, 'italic')} />
          <ToolButton icon="strike" label="Durchgestrichen" active={state.strike} onClick={() => toggleFormat(editor, 'strike')} />
          <ToolButton icon="code" label="Code" active={state.code} onClick={() => toggleFormat(editor, 'code')} />
          <ToolButton icon="link" label={`Link (${MOD}K)`} active={state.link} onClick={onLink} />
          <span className="bubble-divider" />
        </>
      )}
      <button
        type="button"
        className="bubble-ask"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          const { from, to } = editor.state.selection;
          onAskAboutSelection({ from, to });
        }}
      >
        <Icon name="ask" size={15} /> Frage / Anmerkung
      </button>
    </BubbleMenu>
  );
}
