import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_LINK, ATTACHMENT_URL_PREFIX, attachmentMarkdown, UPLOAD_MAX_BYTES, UPLOAD_TYPES } from '../shared/uploads.ts';
import { attachmentsRoot, saveAttachment } from '../server/uploads.ts';
import { ApiFailure } from '../server/util.ts';
import { CliError } from './client.ts';

export interface AttachmentInfo {
  absPath: string;
  mime: string;
  /** null when the file no longer exists. */
  size: number | null;
}

/** Maps an `/attachments/…` URL from a message body to the local file. */
export type AttachmentResolver = (url: string) => AttachmentInfo | null;

export function attachmentResolver(projectDir: string): AttachmentResolver {
  const root = attachmentsRoot(projectDir);
  return (url) => {
    if (!url.startsWith(ATTACHMENT_URL_PREFIX)) return null;
    let rel: string;
    try {
      rel = decodeURIComponent(url.slice(ATTACHMENT_URL_PREFIX.length).split(/[?#]/)[0]);
    } catch {
      return null;
    }
    const absPath = path.resolve(root, rel);
    if (path.relative(root, absPath).startsWith('..')) return null;
    const ext = absPath.slice(absPath.lastIndexOf('.') + 1).toLowerCase();
    const mime = (UPLOAD_TYPES[ext] ?? 'application/octet-stream').replace(/;.*$/, '');
    let size: number | null;
    try {
      size = fs.statSync(absPath).size;
    } catch {
      size = null;
    }
    return { absPath, mime, size };
  };
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Replaces attachment links in a message body by `[attachment n]` and returns one line per
 * attachment with the absolute path Claude can read. Without a resolver the body is unchanged.
 */
export function expandAttachments(body: string, resolve?: AttachmentResolver): { text: string; lines: string[] } {
  if (!resolve) return { text: body, lines: [] };
  const lines: string[] = [];
  const text = body.replace(ATTACHMENT_LINK, (whole, _bang: string, _label: string, url: string) => {
    const info = resolve(url);
    if (!info) return whole;
    const n = lines.length + 1;
    lines.push(`attachment ${n}: ${info.absPath} (${info.size === null ? 'missing' : `${info.mime}, ${formatSize(info.size)}`})`);
    return `[attachment ${n}]`;
  });
  return { text, lines };
}

/** Copies local files into the attachments folder (same checks as uploads) and returns Markdown to append to a message. */
export function attachFiles(projectDir: string, files: string[]): string[] {
  return files.map((file) => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      throw new CliError(`${file} does not exist`);
    }
    if (!stat.isFile()) throw new CliError(`${file} is not a file`);
    if (stat.size > UPLOAD_MAX_BYTES) throw new CliError(`${file} is larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`);
    try {
      const saved = saveAttachment(projectDir, fs.readFileSync(file), path.basename(file));
      return attachmentMarkdown(path.basename(file), saved.url);
    } catch (error) {
      if (error instanceof ApiFailure) throw new CliError(`${file}: ${error.message}`);
      throw error;
    }
  });
}
