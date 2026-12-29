import React from 'react';

interface MarkdownRendererProps {
  content?: string;
  className?: string;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({ content, className }) => {
  if (!content || !content.trim()) return null;
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className={`md-content${className ? ` ${className}` : ''}`}>
      {blocks.map((b, idx) => renderBlock(b, idx))}
    </div>
  );
};

type MdBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'hr' }
  | { kind: 'paragraph'; text: string };

function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length > 2;
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return /^\|[\s:|-]+\|$/.test(t) && t.includes('-');
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, '|').trim());
}

function parseMarkdownBlocks(src: string): MdBlock[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    // Heading
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = Math.min(4, hMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({ kind: 'heading', level, text: hMatch[2].trim() });
      i++;
      continue;
    }

    // Pipe table
    if (isTableRow(trimmed) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableCells(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'blockquote', lines: qLines });
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (/^[-*•]\s+/.test(cur)) {
          items.push(cur.replace(/^[-*•]\s+/, ''));
          i++;
        } else if (cur && /^\s{2,}/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${cur}`;
          i++;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (/^\d+\.\s+/.test(cur)) {
          items.push(cur.replace(/^\d+\.\s+/, ''));
          i++;
        } else if (cur && /^\s{2,}/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${cur}`;
          i++;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^(#{1,4})\s+/.test(curTrim) ||
        /^[-*•]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        (isTableRow(curTrim) && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      pLines.push(curTrim);
      i++;
    }
    if (pLines.length > 0) {
      blocks.push({ kind: 'paragraph', text: pLines.join('\n') });
    } else {
      i++;
    }
  }

  return blocks;
}

function renderBlock(block: MdBlock, key: number): React.ReactNode {
  switch (block.kind) {
    case 'heading': {
      const Tag = `h${Math.min(4, block.level + 1)}` as 'h2' | 'h3' | 'h4';
      return (
        <Tag key={key} className={`md-h${block.level}`}>
          {renderInline(block.text)}
        </Tag>
      );
    }
    case 'code':
      return (
        <pre key={key} className="docs-code-sheet mono">
          <code>{block.code}</code>
        </pre>
      );
    case 'blockquote':
      return (
        <blockquote key={key} className="docs-callout">
          {block.lines.map((l, idx) => (
            <div key={idx}>{renderInline(l)}</div>
          ))}
        </blockquote>
      );
    case 'ul':
      return (
        <ul key={key} className="md-list">
          {block.items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ul>
      );
    case 'ol':
      return (
        <ol key={key} className="md-list">
          {block.items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ol>
      );
    case 'table':
      return (
        <div key={key} style={{ overflowX: 'auto', margin: '10px 0' }}>
          <table className="docs-table">
            <thead>
              <tr>
                {block.headers.map((h, idx) => (
                  <th key={idx}>{renderInline(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {r.map((cell, cIdx) => (
                    <td key={cIdx}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'hr':
      return <hr key={key} className="md-hr" />;
    case 'paragraph':
      return (
        <p key={key} className="md-p">
          {block.text.split('\n').map((line, lIdx, arr) => (
            <React.Fragment key={lIdx}>
              {renderInline(line)}
              {lIdx < arr.length - 1 && <br />}
            </React.Fragment>
          ))}
        </p>
      );
  }
}

const INLINE_TOKEN_RE =
  /(`[^`]+`|\*\*[^*]+\*\*|\[([^\]]+)\]\(([^)]+)\))/g;

function renderInline(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g');

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(
        <code key={match.index} className="md-inline-code mono">
          {tok.slice(1, -1)}
        </code>
      );
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parts.push(<strong key={match.index}>{renderInline(tok.slice(2, -2))}</strong>);
    } else if (match[2] && match[3]) {
      const label = match[2];
      const href = match[3];
      if (href.startsWith('http://') || href.startsWith('https://')) {
        parts.push(
          <a
            key={match.index}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-link-btn"
          >
            {label}
          </a>
        );
      } else {
        // Render local file:/// or relative markdown links cleanly as monospace code refs
        parts.push(
          <code key={match.index} className="md-inline-code mono" title={href}>
            {label}
          </code>
        );
      }
    } else {
      parts.push(tok);
    }
    lastIndex = re.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts.length === 1 ? parts[0] : parts;
}
