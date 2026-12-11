import { createElement, Fragment } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  SxMissing,
  SxPanel,
  SxReadiness,
  SxSegments,
  SxToggle,
} from './settings-ui';

describe('settings signal system', () => {
  it('panel carries status colour, segments and switch in one head', () => {
    const html = renderToString(
      createElement(SxPanel, {
        glyph: 'M',
        title: 'Meta',
        subtitle: 'Messenger & Instagram',
        tone: 'incomplete',
        segments: { done: 3, total: 5 },
        toggle: createElement(SxToggle, {
          checked: true,
          onChange: () => undefined,
          label: 'Enable Meta channel connect',
        }),
      }),
    );
    expect(html).toContain('sx-panel--incomplete');
    expect(html).toContain('Incomplete');
    expect(html).toContain('3/5');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
  });

  it('segments clamp and missing pieces render as chips', () => {
    const html = renderToString(
      createElement(
        Fragment,
        null,
        createElement(SxSegments, { done: 9, total: 4, label: 'TikTok' }),
        createElement(SxMissing, { items: ['Client ID', 'Client secret'] }),
      ),
    );
    expect(html).toContain('4/4');
    expect(html).toContain('sx-chip--missing');
    expect(html).toContain('Client secret');
  });

  it('readiness tiles are green when ready, amber with chips when not', () => {
    const html = renderToString(
      createElement(SxReadiness, {
        items: [
          { label: 'Messenger', ready: true, missing: [] },
          { label: 'TikTok', ready: false, missing: ['TikTok enabled'] },
        ],
      }),
    );
    expect(html).toContain('sx-readiness-tile--ready');
    expect(html).toContain('sx-readiness-tile--incomplete');
    expect(html).toContain('TikTok enabled');
  });
});
