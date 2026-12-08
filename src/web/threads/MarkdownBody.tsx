import { common, createLowlight } from 'lowlight';
import { type MouseEvent, type ReactNode, useMemo } from 'react';
import { parseMarkdown, type JSONContent } from '../../shared/markdown.ts';
import { headingSlug } from '../../shared/anchors.ts';
import { dirname, joinPath, type LinkContext, parseWikiLink, resolveHref, resolveWikiTarget } from '../links/paths.ts';
import { docUrl, encodePath, navigate } from '../lib/router.ts';
import { useApp } from '../state/app.tsx';
import { refPieces, renderRefText, useRefIndex } from '../refs/render.tsx';
import { Icon } from '../shell/icons.tsx';
import { ATTACHMENT_URL_PREFIX } from '../../shared/uploads.ts';
import '../styles/uploads.css';

const lowlight = createLowlight(common);

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: { className?: string[] | string };
  children?: HastNode[];
}

function renderHast(nodes: HastNode[] | undefined, key = 'h'): ReactNode[] {
  return (nodes ?? []).map((node, index) => {
    const k = `${key}.${index}`;
    if (node.type === 'text') return node.value ?? '';
    if (node.type !== 'element') return null;
    const className = node.properties?.className;
    return (
      <span key={k} className={Array.isArray(className) ? className.join(' ') : className}>
        {renderHast(node.children, k)}
      </span>
    );
  });
}

function highlighted(code: string, language: string | null): ReactNode {
  if (!language || !lowlight.registered(language)) return code;
  try {
    return renderHast(lowlight.highlight(language, code).children as HastNode[]);
  } catch {
    return code;
  }
}

interface RenderContext extends LinkContext {
  onLink: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}

function linkProps(href: string, context: RenderContext) {
  if (href.startsWith(ATTACHMENT_URL_PREFIX)) return { href, target: '_blank', rel: 'noopener', download: '', className: 'md-attachment-file' };
  const target = resolveHref(href, context);
  if (target.kind === 'external') return { href, target: '_blank', rel: 'noopener noreferrer' };
  if (target.kind === 'file') return { href: '/files/' + encodePath(target.path), target: '_blank', rel: 'noopener' };
  if (target.kind === 'doc') return { href: docUrl(target.doc.path, target.slug), onClick: (event: MouseEvent<HTMLAnchorElement>) => context.onLink(event, href) };
  if (target.kind === 'anchor') return { href: docUrl(context.currentPath, target.slug), onClick: (event: MouseEvent<HTMLAnchorElement>) => context.onLink(event, href) };
  return { href: undefined, className: 'link-broken', title: `Ziel nicht gefunden: ${target.path}` };
}

function renderMarks(node: JSONContent, content: ReactNode, key: string, context: RenderContext): ReactNode {
  let out = content;
  for (const mark of [...(node.marks ?? [])].reverse()) {
    switch (mark.type) {
      case 'bold':
        out = <strong key={key}>{out}</strong>;
        break;
      case 'italic':
        out = <em key={key}>{out}</em>;
        break;
      case 'strike':
        out = <s key={key}>{out}</s>;
        break;
      case 'code':
        out = <code key={key}>{out}</code>;
        break;
      case 'link': {
        const href = String(mark.attrs?.href ?? '');
        out = (
          <a key={key} {...linkProps(href, context)}>
            {href.startsWith(ATTACHMENT_URL_PREFIX) && <Icon name="file" size={13} />}
            {out}
          </a>
        );
        break;
      }
    }
  }
  return out;
}

/** Marks an image or raw inline stands in (kept as `formatting`/`linkHref` attributes, see D29). */
function atomMarks(node: JSONContent, withLink: boolean): NonNullable<JSONContent['marks']> {
  const attrs = node.attrs ?? {};
  const marks: NonNullable<JSONContent['marks']> = [];
  if (withLink && typeof attrs.linkHref === 'string') marks.push({ type: 'link', attrs: { href: attrs.linkHref } });
  if (typeof attrs.formatting === 'string') for (const name of attrs.formatting.split(' ')) if (name) marks.push({ type: name });
  return marks;
}

function renderChildren(node: JSONContent, key: string, context: RenderContext): ReactNode[] {
  const refs = refPieces(node, context.currentPath);
  return (node.content ?? []).map((child, index) => {
    const hits = refs?.get(index);
    const childKey = `${key}.${index}`;
    return hits ? renderMarks(child, renderRefText(child.text ?? '', hits, context.currentPath, childKey), childKey, context) : renderNode(child, childKey, context);
  });
}

function renderNode(node: JSONContent, key: string, context: RenderContext): ReactNode {
  const children = () => renderChildren(node, key, context);
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case 'doc':
      return <>{children()}</>;
    case 'text':
      return renderMarks(node, node.text ?? '', key, context);
    case 'paragraph':
      return <p key={key}>{children()}</p>;
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(attrs.level) || 1));
      // Message headings render small; the level only picks the weight.
      return (
        <p key={key} className={`md-heading md-h${level}`}>
          {children()}
        </p>
      );
    }
    case 'blockquote':
      return <blockquote key={key}>{children()}</blockquote>;
    case 'bulletList':
      return <ul key={key}>{children()}</ul>;
    case 'orderedList':
      return (
        <ol key={key} start={Number(attrs.start) || undefined}>
          {children()}
        </ol>
      );
    case 'taskList':
      return (
        <ul key={key} className="md-tasks">
          {children()}
        </ul>
      );
    case 'listItem':
      return <li key={key}>{children()}</li>;
    case 'taskItem':
      return (
        <li key={key} className="md-task">
          <input type="checkbox" checked={Boolean(attrs.checked)} readOnly tabIndex={-1} aria-label={attrs.checked ? 'erledigt' : 'offen'} />
          <div>{children()}</div>
        </li>
      );
    case 'codeBlock': {
      const code = (node.content ?? []).map((child) => child.text ?? '').join('');
      const language = typeof attrs.language === 'string' ? attrs.language : null;
      return (
        <pre key={key} className="md-code">
          <code className={language ? `language-${language}` : undefined}>{highlighted(code, language)}</code>
        </pre>
      );
    }
    case 'rawBlock':
      return (
        <pre key={key} className="md-code md-raw">
          <code>{(node.content ?? []).map((child) => child.text ?? '').join('')}</code>
        </pre>
      );
    case 'horizontalRule':
      return <hr key={key} />;
    case 'hardBreak':
      return <br key={key} />;
    case 'image': {
      const src = String(attrs.src ?? '');
      if (src.startsWith(ATTACHMENT_URL_PREFIX)) {
        return (
          <a key={key} className="md-attachment-image" href={src} target="_blank" rel="noopener" title="In voller Größe öffnen">
            <img src={src} alt={String(attrs.alt ?? '')} loading="lazy" />
          </a>
        );
      }
      const resolved = /^[a-z][a-z0-9+.-]*:|^\/\//i.test(src) ? src : '/files/' + encodePath(joinPath(dirname(context.currentPath), src) ?? src);
      const image = <img key={key} src={resolved} alt={String(attrs.alt ?? '')} title={attrs.title ? String(attrs.title) : undefined} />;
      return renderMarks({ marks: atomMarks(node, true) }, image, key, context);
    }
    case 'rawInline': {
      const source = String(attrs.source ?? '');
      const wiki = attrs.kind === 'wikilink' ? parseWikiLink(source) : null;
      const doc = wiki ? resolveWikiTarget(wiki, context) : null;
      if (wiki && doc) {
        const href = docUrl(doc.path, wiki.heading ? headingSlug(wiki.heading) : null);
        const link = (
          <a key={key} href={href} onClick={(event) => context.onLink(event, href)}>
            {wiki.alias ?? wiki.target}
          </a>
        );
        return renderMarks({ marks: atomMarks(node, false) }, link, key, context);
      }
      const raw = (
        <code key={key} className="md-raw-inline">
          {source}
        </code>
      );
      return renderMarks({ marks: atomMarks(node, true) }, raw, key, context);
    }
    case 'table':
      return (
        <div key={key} className="md-table">
          <table>
            <tbody>{children()}</tbody>
          </table>
        </div>
      );
    case 'tableRow':
      return <tr key={key}>{children()}</tr>;
    case 'tableHeader':
      return (
        <th key={key} style={attrs.align ? { textAlign: attrs.align as 'left' | 'right' | 'center' } : undefined}>
          {children()}
        </th>
      );
    case 'tableCell':
      return (
        <td key={key} style={attrs.align ? { textAlign: attrs.align as 'left' | 'right' | 'center' } : undefined}>
          {children()}
        </td>
      );
    default:
      return <div key={key}>{children()}</div>;
  }
}

function useRenderContext(basePath: string | null): RenderContext {
  const { docsByPath } = useApp();
  return {
    currentPath: basePath ?? '',
    docsByPath,
    onLink: (event, href) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      navigate(event.currentTarget.getAttribute('href') ?? href);
    },
  };
}

/** Inline content of one textblock (ProseMirror JSON) with formatting, links and identifier references. */
export function InlineContent({ block, basePath }: { block: JSONContent; basePath: string }) {
  useRefIndex();
  const context = useRenderContext(basePath);
  return <>{renderChildren(block, 'i', context)}</>;
}

/** Read-only rendering of a Markdown message body (shared parser, compact typography). */
export function MarkdownBody({ markdown, basePath }: { markdown: string; basePath: string | null }) {
  useRefIndex();
  const context = useRenderContext(basePath);
  const json = useMemo(() => {
    try {
      return parseMarkdown(markdown);
    } catch {
      return null;
    }
  }, [markdown]);
  if (!json) return <div className="md-body md-plain">{markdown}</div>;
  return <div className="md-body">{renderNode(json, 'm', context)}</div>;
}
