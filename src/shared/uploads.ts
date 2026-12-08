// Upload rules shared by server, CLI and web app (no Node- or DOM-only APIs).

export type UploadKind = 'doc' | 'message';

/** Largest accepted upload in bytes. */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** Extension (as stored) → content type served. */
export const UPLOAD_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  md: 'text/plain; charset=utf-8',
};

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'gif', 'webp', 'svg'];
export const TEXT_EXTENSIONS = ['txt', 'log', 'json', 'csv', 'md'];

/** Extensions accepted per upload kind. */
export function allowedExtensions(kind: UploadKind): string[] {
  return kind === 'doc' ? IMAGE_EXTENSIONS : [...IMAGE_EXTENSIONS, 'pdf', ...TEXT_EXTENSIONS];
}

/** URL prefix under which message attachments are served. */
export const ATTACHMENT_URL_PREFIX = '/attachments/';

/** `![alt](/attachments/…)` or `[name](/attachments/…)` in a message body. */
export const ATTACHMENT_LINK = /(!?)\[([^\]\n]*)\]\((\/attachments\/[^)\s]+)\)/g;

export function isImagePath(file: string): boolean {
  const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext);
}

/** Markdown that embeds an uploaded attachment into a message body. */
export function attachmentMarkdown(name: string, url: string): string {
  const label = name.replace(/[[\]\n\\]/g, ' ').trim() || 'Anhang';
  return `${isImagePath(url) ? '!' : ''}[${label}](${url})`;
}
