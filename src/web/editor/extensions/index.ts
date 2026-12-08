import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Placeholder } from '@tiptap/extensions';
import type { LinkEnv } from '../../links/env.ts';
import { AtomFormatting } from '../atomFormatting.ts';
import { createChangeMarksPlugin } from './changeMarks.ts';
import { createFlashPlugin } from './flash.ts';
import { createIdentifierRefsPlugin } from './identifierRefs.ts';
import { createLinkPlugins } from './linkPlugins.ts';
import { createMarkdownPastePlugin } from './markdownPaste.ts';
import { createNodeViews } from './nodeViews.ts';
import { createSlashMenu } from './slashMenu.ts';
import { createWikiSuggestion } from './wikiSuggestion.ts';

/**
 * UI-only extensions added on top of the shared schema: node views (via a plugin's
 * `nodeViews` prop, so the shared node definitions stay untouched), link behaviour,
 * Markdown paste, `[[` completion, Mod-k, placeholder.
 */
export function createUiExtensions(env: LinkEnv) {
  return [
    Extension.create({
      name: 'cmuUi',
      addProseMirrorPlugins() {
        return [
          new Plugin({ key: new PluginKey('cmuNodeViews'), props: { nodeViews: createNodeViews(env) } }),
          ...createLinkPlugins(env),
          createMarkdownPastePlugin(),
          createFlashPlugin(),
          createChangeMarksPlugin(),
          createIdentifierRefsPlugin(env),
        ];
      },
      addKeyboardShortcuts() {
        return {
          'Mod-k': () => {
            env.openLinkDialog();
            return true;
          },
        };
      },
    }),
    AtomFormatting,
    createWikiSuggestion(env),
    createSlashMenu(env),
    Placeholder.configure({
      placeholder: ({ node }) => (node.type.name === 'heading' ? 'Überschrift' : 'Schreiben … („/“ für Befehle, „[[“ verlinkt ein Dokument)'),
    }),
  ];
}
