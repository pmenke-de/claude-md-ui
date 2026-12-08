import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { UPLOAD_MAX_BYTES } from '../../../shared/uploads.ts';
import { api, ApiRequestError } from '../../lib/api.ts';
import '../../styles/uploads.css';

export interface ImageUploadEnv {
  /** Document the images belong to (stored in `assets/` next to it). */
  docId: () => number;
  onError: (text: string) => void;
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'];
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|svg)$/i;

type Meta = { add: { id: object; pos: number; name: string } } | { remove: object };

const uploadKey = new PluginKey<DecorationSet>('imageUpload');

export function isImageFile(file: File): boolean {
  return IMAGE_TYPES.includes(file.type) || (!file.type && IMAGE_NAME.test(file.name));
}

/** German message for a failed upload. */
export function uploadErrorText(error: unknown, name: string): string {
  if (error instanceof ApiRequestError) {
    if (error.code === 'too-large') return `„${name}“ ist größer als 10 MB.`;
    if (error.code === 'unsupported-type') return `„${name}“ hat ein nicht unterstütztes Format.`;
    return `„${name}“ konnte nicht hochgeladen werden (${error.status}).`;
  }
  return `„${name}“ konnte nicht hochgeladen werden: Server nicht erreichbar.`;
}

/** Clipboard screenshots arrive as `image.png`; give them a more useful name and alt text. */
function displayName(file: File): string {
  return !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name) ? `Screenshot.${file.type.split('/')[1] || 'png'}` : file.name;
}

const stem = (name: string) => name.replace(/\.[^.]+$/, '') || name;

function placeholderPos(view: EditorView, id: object): number | null {
  const found = uploadKey.getState(view.state)?.find(undefined, undefined, (spec) => spec.id === id);
  return found?.length ? found[0].from : null;
}

/** Inserts an inline image at `pos`; outside inline content (or where images are not allowed) in its own paragraph. */
function insertImage(tr: Transaction, pos: number, image: PmNode): Transaction {
  const $pos = tr.doc.resolve(pos);
  if ($pos.parent.inlineContent && $pos.parent.canReplaceWith($pos.index(), $pos.index(), image.type)) return tr.insert(pos, image);
  const paragraph = tr.doc.type.schema.nodes.paragraph.create(null, image);
  const at = $pos.parent.inlineContent && $pos.depth > 0 ? $pos.after(1) : pos;
  return tr.insert(at, paragraph);
}

/**
 * Uploads image files for the current document and inserts them at `pos` (an upload placeholder
 * shows meanwhile). Non-image files are refused with a message.
 */
export function uploadImages(view: EditorView, files: File[], pos: number, env: ImageUploadEnv): void {
  for (const file of files) {
    const name = displayName(file);
    if (!isImageFile(file)) {
      env.onError(`„${name}“ ist kein Bild. Eingefügt werden können PNG, JPEG, GIF, WebP und SVG.`);
      continue;
    }
    if (file.size > UPLOAD_MAX_BYTES) {
      env.onError(`„${name}“ ist größer als 10 MB.`);
      continue;
    }
    const id = {};
    view.dispatch(view.state.tr.setMeta(uploadKey, { add: { id, pos, name } } satisfies Meta));
    api.uploadDocImage(env.docId(), file, name).then(
      (result) => {
        if (view.isDestroyed) return;
        const at = placeholderPos(view, id);
        if (at === null) return;
        const image = view.state.schema.nodes.image.create({ src: result.relPath, alt: stem(name) });
        view.dispatch(insertImage(view.state.tr.setMeta(uploadKey, { remove: id } satisfies Meta), at, image));
      },
      (error: unknown) => {
        if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(uploadKey, { remove: id } satisfies Meta));
        env.onError(uploadErrorText(error, name));
      },
    );
  }
}

function placeholder(name: string): HTMLElement {
  const dom = document.createElement('span');
  dom.className = 'image-upload-placeholder';
  dom.contentEditable = 'false';
  dom.textContent = `Bild wird hochgeladen … (${name})`;
  return dom;
}

/** Remote images in pasted HTML stay as they are; only pasted/dropped files are uploaded. */
const HTML_IMAGE = /<img\b/i;

/**
 * True when a paste carries files rather than text: office apps put a picture of copied text
 * next to the text, Finder puts the file name as text next to the file.
 */
export function pastesFiles(data: DataTransfer, files: File[]): boolean {
  const text = data.getData('text/plain').trim();
  return !text || files.some((file) => file.name === text || text.endsWith('/' + file.name));
}

/**
 * Paste (screenshots) and drop of image files into the editor upload them via `kind=doc`.
 * Higher priority than the Markdown paste plugin, which would otherwise insert a copied
 * file's name as text.
 */
export function createImageUpload(env: ImageUploadEnv) {
  return Extension.create({
    name: 'cmuImageUpload',
    priority: 1000,
    addProseMirrorPlugins() {
      return [
        new Plugin<DecorationSet>({
          key: uploadKey,
          state: {
            init: () => DecorationSet.empty,
            apply(tr, set) {
              let next = set.map(tr.mapping, tr.doc);
              const meta = tr.getMeta(uploadKey) as Meta | undefined;
              if (meta && 'add' in meta) {
                const { id, pos, name } = meta.add;
                next = next.add(tr.doc, [Decoration.widget(pos, () => placeholder(name), { id, side: 1 })]);
              } else if (meta) {
                next = next.remove(next.find(undefined, undefined, (spec) => spec.id === meta.remove));
              }
              return next;
            },
          },
          props: {
            decorations: (state) => uploadKey.getState(state),
            handlePaste(view, event) {
              const files = [...(event.clipboardData?.files ?? [])];
              if (!files.length) return false;
              if (HTML_IMAGE.test(event.clipboardData?.getData('text/html') ?? '')) return false;
              if (!pastesFiles(event.clipboardData!, files)) return false;
              uploadImages(view, files, view.state.selection.from, env);
              return true;
            },
            handleDrop(view, event, _slice, moved) {
              if (moved) return false;
              const files = [...(event.dataTransfer?.files ?? [])];
              if (!files.length) return false;
              const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from;
              uploadImages(view, files, pos, env);
              return true;
            },
          },
        }),
      ];
    },
  });
}
