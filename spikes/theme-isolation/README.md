# Theme isolation spike

Spike only — **do not merge, do not deploy** (Boss, 2026-12-30). Design and
contracts: [DESIGN.md](DESIGN.md). Evidence with measured numbers:
`template-architecture-audit-20261229/evidence/spike-theme-isolation.md`
(workspace, outside repo).

Two structurally different test themes (`aurora`: top bar + grid + page
checkout; `bazaar`: rail + list + bottom dock + popup checkout), each in its
own folder with manifest, page templates, sections and CSS. Shared
primitives come from `src/shared/`, never from another theme. Checkout
markup is the theme's; state/validation/submit are the headless core's.

## Run

```bash
npm install
npm test                 # core contract tests (node --test)
npm run build            # generates per-theme routes, then next build
npm start                # proxy: Host aurora.example / bazaar.example,
                         # or header x-spike-theme: aurora|bazaar
```

## Measure

```bash
node scripts/measure.mjs baseline                 # shipped JS/CSS per theme
node scripts/generate-dummy-themes.mjs 100        # real-size dummy themes
npm run build && node scripts/measure.mjs dummy100
node scripts/generate-dummy-themes.mjs --clean    # remove dummies
SPIKE_THEME_GROUP=aurora,bazaar npm run build     # method B: group build
```

Dummy themes and generated routes are gitignored; delete build output after
measuring (storage rule).
