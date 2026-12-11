'use client';

import React, { useMemo } from 'react';
import { isSafeLinkUrl } from '../../../lib/editor/diffAndMarkdownUtils';

export { isSafeLinkUrl };

function renderInlineTokens(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Match inline code, images, links, bold, italic
  const tokenRe =
    /(`[^`]+`)|(!\[([^\]]*)\]\(([^)]+)\))|(\[([^\]]+)\]\(([^)]+)\))|(\*\*([^*]+)\*\*)|(\*([^*]+)\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    if (match[1]) {
      nodes.push(
        <code key={key++} className="px-1 py-0.5 rounded bg-muted font-mono text-[12px] text-cyan-300">
          {match[1].slice(1, -1)}
        </code>
      );
    } else if (match[2]) {
      const alt = match[3] || 'image';
      const src = (match[4] || '').trim();
      nodes.push(
        <span
          key={key++}
          data-testid="md-blocked-image"
          className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] font-mono"
          title={`Blocked image resource: ${src}`}
        >
          [Image blocked by default: {alt}]
        </span>
      );
    } else if (match[5]) {
      const label = match[6];
      const href = (match[7] || '').trim();
      if (isSafeLinkUrl(href)) {
        nodes.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-400 underline hover:text-sky-300"
          >
            {label}
          </a>
        );
      } else {
        nodes.push(
          <span
            key={key++}
            data-testid="md-blocked-link"
            className="text-red-300 underline decoration-dotted"
            title="Unsafe URL protocol blocked"
          >
            {label} [blocked link]
          </span>
        );
      }
    } else if (match[8]) {
      nodes.push(<strong key={key++}>{match[9]}</strong>);
    } else if (match[10]) {
      nodes.push(<em key={key++}>{match[11]}</em>);
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

export function MarkdownPreview({ content }: { content: string }) {
  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const out: React.ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      if (line.trimStart().startsWith('```')) {
        const lang = line.trim().slice(3).trim();
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1;
        out.push(
          <pre
            key={key++}
            className="my-2 p-3 rounded-lg bg-zinc-950 border border-border overflow-x-auto text-xs font-mono text-zinc-200"
          >
            {lang && <div className="text-[10px] text-zinc-500 mb-1 uppercase">{lang}</div>}
            <code>{codeLines.join('\n')}</code>
          </pre>
        );
        continue;
      }

      // Headings
      const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const sizeCls =
          level === 1
            ? 'text-2xl font-bold mt-4 mb-2 border-b border-border pb-1'
            : level === 2
              ? 'text-xl font-semibold mt-4 mb-1.5'
              : 'text-base font-semibold mt-3 mb-1';
        out.push(
          <div key={key++} className={sizeCls}>
            {renderInlineTokens(headingMatch[2])}
          </div>
        );
        i += 1;
        continue;
      }

      // Markdown Table
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const parseRow = (r: string) =>
          r
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          rows.push(parseRow(lines[i]));
          i += 1;
        }
        out.push(
          <div key={key++} className="my-2 overflow-x-auto">
            <table className="w-full border-collapse border border-border text-xs">
              <thead>
                <tr className="bg-muted/50">
                  {headers.map((h, hIdx) => (
                    <th key={hIdx} className="border border-border px-2 py-1 text-left font-semibold">
                      {renderInlineTokens(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, rIdx) => (
                  <tr key={rIdx}>
                    {r.map((c, cIdx) => (
                      <td key={cIdx} className="border border-border px-2 py-1">
                        {renderInlineTokens(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
          i += 1;
        }
        out.push(
          <ul key={key++} className="my-1.5 list-disc pl-6 space-y-0.5">
            {items.map((item, idx) => (
              <li key={idx}>{renderInlineTokens(item)}</li>
            ))}
          </ul>
        );
        continue;
      }

      // Blockquote
      if (line.trimStart().startsWith('> ')) {
        out.push(
          <blockquote
            key={key++}
            className="my-1.5 pl-3 border-l-2 border-primary/60 text-muted-foreground italic"
          >
            {renderInlineTokens(line.trimStart().slice(2))}
          </blockquote>
        );
        i += 1;
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      out.push(
        <p key={key++} className="my-1.5 leading-relaxed">
          {renderInlineTokens(line)}
        </p>
      );
      i += 1;
    }

    return out;
  }, [content]);

  return (
    <div
      data-testid="markdown-preview"
      className="h-full w-full overflow-y-auto bg-background text-foreground p-6 text-sm select-text"
    >
      <div className="max-w-3xl mx-auto">{blocks}</div>
    </div>
  );
}
