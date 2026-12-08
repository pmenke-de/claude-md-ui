/** Pasted plain text with more lines or characters than this becomes an attachment of the message. */
export const PASTE_ATTACH_LINES = 10;
export const PASTE_ATTACH_CHARS = 1500;

const JSON_PARSE_LIMIT = 2 * 1024 * 1024;

export interface PastedAttachment {
  /** Name the upload is stored under, e.g. `paste-1b8695.json`. */
  fileName: string;
  /** Size shown next to the name, e.g. `120 Zeilen`. */
  detail: string;
  type: string;
}

function isJson(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > JSON_PARSE_LIMIT || !/^[[{]/.test(trimmed)) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function randomId(): string {
  return [...crypto.getRandomValues(new Uint8Array(3))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * How pasted plain text is attached, or null if it stays message text: empty text always,
 * text within the limits unless `force` is set.
 */
export function pastedAttachment(text: string, options: { force?: boolean; id?: string } = {}): PastedAttachment | null {
  if (!text) return null;
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').length;
  if (!options.force && lines <= PASTE_ATTACH_LINES && text.length <= PASTE_ATTACH_CHARS) return null;
  const json = isJson(text);
  return {
    fileName: `paste-${options.id ?? randomId()}.${json ? 'json' : 'txt'}`,
    detail: lines > 1 ? `${lines} Zeilen` : `${text.length} Zeichen`,
    type: json ? 'application/json' : 'text/plain',
  };
}

/** Placeholder that stands in the message text where a pasted attachment was inserted. */
export const pasteToken = (fileName: string) => `<${fileName}>`;

const PASTE_TOKEN = /<paste-[0-9a-f]{6}\.(?:txt|json)>/g;

/** Placeholders in the text whose attachment is gone (e.g. a draft restored without its uploads). */
export function orphanTokens(text: string, attachments: BodyAttachment[]): string[] {
  const known = new Set(attachments.map((attachment) => attachment.token));
  return [...new Set(text.match(PASTE_TOKEN) ?? [])].filter((token) => !known.has(token));
}

export interface BodyAttachment {
  /** Placeholder of a pasted attachment, null for other attachments. */
  token: string | null;
  /** Markdown link of the uploaded file, null if the upload failed. */
  markdown: string | null;
}

/**
 * Message body as it is sent: a placeholder still present in the text becomes the link of its
 * attachment in place (or disappears if the upload failed); all other attachments follow at the end.
 */
export function composeBody(text: string, attachments: BodyAttachment[]): string {
  const appended: string[] = [];
  let body = text;
  for (const { token, markdown } of attachments) {
    if (token && body.includes(token)) body = body.split(token).join(markdown ?? '');
    else if (markdown) appended.push(markdown);
  }
  return [body.trim(), appended.join('\n')].filter(Boolean).join('\n\n');
}
