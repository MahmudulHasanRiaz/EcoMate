'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { DOC_SECTIONS, type DocSection } from '@/lib/documentation';

/** Inline markdown-lite: `code`, **bold**, [label](href). */
function inline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g);
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={key}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link) {
      return (
        <Link key={key} href={link[2]}>
          {link[1]}
        </Link>
      );
    }
    return part;
  });
}

/** Block markdown-lite for the controlled doc bodies in lib/documentation. */
export function DocBody({ body }: { body: string }) {
  const blocks: ReactNode[] = [];
  const lines = body.trim().split('\n');
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (line.startsWith('```')) {
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre key={k++}>
          <code>{buf.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    const heading = line.match(/^(#{2,3})\s+(.*)$/);
    if (heading) {
      const Tag = heading[1].length === 2 ? 'h2' : 'h3';
      blocks.push(<Tag key={k++}>{inline(heading[2], `h${k}`)}</Tag>);
      i += 1;
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        let item = lines[i].replace(/^[-*]\s+/, '');
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i])) {
          item += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push(item);
      }
      blocks.push(
        <ul key={k++}>
          {items.map((item, j) => (
            <li key={j}>{inline(item, `li${k}-${j}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    const buf = [line.trim()];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith('```') &&
      !/^#{2,3}\s/.test(lines[i]) &&
      !/^[-*]\s+/.test(lines[i])
    ) {
      buf.push(lines[i].trim());
      i += 1;
    }
    blocks.push(<p key={k++}>{inline(buf.join(' '), `p${k}`)}</p>);
  }
  return <div className="mk-prose mk-doc-body">{blocks}</div>;
}

export function DocNav({ active }: { active?: string }) {
  return (
    <nav className="mk-doc-nav" aria-label="Documentation">
      <Link
        href="/documentation"
        className={!active ? 'is-active' : undefined}
      >
        Overview
      </Link>
      {DOC_SECTIONS.map((s) => (
        <Link
          key={s.slug}
          href={`/documentation/${s.slug}`}
          className={active === s.slug ? 'is-active' : undefined}
        >
          {s.title}
        </Link>
      ))}
    </nav>
  );
}

export function CopyMarkdownButton({ markdown }: { markdown: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="mk-doc-copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(markdown);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? 'Copied' : 'Copy as Markdown'}
    </button>
  );
}

export function DocShell({
  section,
  markdown,
  children,
}: {
  section?: DocSection;
  markdown?: string;
  children: ReactNode;
}) {
  return (
    <main className="mk-docs">
      <DocNav active={section?.slug} />
      <article className="mk-doc-main">
        {markdown ? (
          <div className="mk-doc-actions">
            <CopyMarkdownButton markdown={markdown} />
            {section ? (
              <a href={`/documentation/md/${section.slug}`}>Markdown</a>
            ) : null}
            <a href="/llms.txt">llms.txt</a>
          </div>
        ) : null}
        {children}
      </article>
    </main>
  );
}
