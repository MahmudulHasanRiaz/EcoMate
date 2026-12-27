import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Icon aria (§9/§13): a button/link whose only content is an icon
 * component must carry an accessible name (aria-label or title) —
 * icon-only controls with no name are invisible to screen readers.
 */
const SRC = dirname(fileURLToPath(import.meta.url));

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsxFiles(path);
    return name.endsWith('.tsx') ? [path] : [];
  });
}

describe('icon-only controls have accessible names', () => {
  it('every icon-only button/link has aria-label or title', () => {
    const offenders: string[] = [];
    for (const file of tsxFiles(SRC)) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(
        /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/g,
      )) {
        const [, , attrs, body] = match;
        if (attrs!.includes('aria-label') || attrs!.includes('title=')) {
          continue;
        }
        const plain = body!
          .replace(/<[^>]+>/g, ' ')
          .replace(/\{[^}]*\}/g, ' ')
          .trim();
        const stringLiteral = /'[^']{2,}'|"[^"]{2,}"/.test(body!);
        if (!plain && !stringLiteral && /<[A-Z][A-Za-z]+/.test(body!)) {
          const line = source.slice(0, match.index).split('\n').length;
          offenders.push(`${file.replace(SRC, 'src')}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
