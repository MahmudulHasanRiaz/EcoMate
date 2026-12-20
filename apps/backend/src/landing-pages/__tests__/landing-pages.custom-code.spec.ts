import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  COMBO_IDS_MAX,
  CUSTOM_CSS_MAX_BYTES,
  CUSTOM_HTML_MAX_BYTES,
  CUSTOM_JS_MAX_BYTES,
  PRODUCT_IDS_MAX,
  SECTIONS_MAX_BYTES,
  TRACKING_JSON_MAX_BYTES,
  assertValidCustomCode,
  validateCustomCode,
} from '../custom-code-validation';
import {
  CreateLandingPageDto,
  UpdateLandingPageDto,
} from '../dto/landing-page.dto';
import { LandingPagesService } from '../landing-pages.service';

/**
 * Landing builder policy (2026-12-10): tenant custom code has NO
 * construct bans — HTML/CSS/JS are all allowed (JS in its own
 * customJs field and/or <script> in customHtml). The backend checks
 * are size/shape caps only; the code
 * is stored inert and never executed server-side. These tests pin
 * both halves: previously-forbidden constructs now save, and the
 * caps still reject oversize/misshapen payloads with a named 400.
 */

const FULL_CUSTOM_HTML = [
  '<style>@import url("https://fonts.example.com/x.css"); h2{color:red}</style>',
  '<h2 onclick="track()">Winter Sale</h2>',
  '<img src="x" onerror="this.src=\'/fallback.jpg\'">',
  '<a href="javascript:void(0)">click me</a>',
  '<iframe src="https://www.youtube.com/embed/abc" srcdoc="<p>hi</p>"></iframe>',
  '<form action="/api/orders" method="post">',
  '  <label for="phone">Phone</label><input id="phone" name="phone">',
  '  <select name="size"><option>M</option></select>',
  '  <textarea name="note"></textarea>',
  '  <button type="submit">Order now</button>',
  '</form>',
  '<object data="x"></object><embed src="x">',
  '<link rel="stylesheet" href="x.css"><meta charset="utf-8"><base href="/">',
  '<title>Sale</title><noscript>Enable JS</noscript><template><p>t</p></template>',
  '<svg onload="init()"></svg><details open ontoggle="x()"></details>',
  '<a href="vbscript:msgbox(1)">v</a>',
  '<a href="data:text/html,<script>alert(1)</script>">d</a>',
  '<script>fetch("/api/products").then(r=>r.json()).then(render)</script>',
].join('\n');

const FULL_CUSTOM_JS = [
  'document.querySelector("h2").addEventListener("click", () => EcoMate.track("Lead"));',
  'const s = "</scr" + "ipt>"; fetch("https://example.com/x").catch(() => {});',
  'eval("1+1"); localStorage.setItem("k", "v");',
].join('\n');

const FULL_CUSTOM_CSS = [
  '@import url("https://fonts.example.com/x.css");',
  '@font-face { font-family: X; src: url(x.woff2); }',
  'p { width: expression(alert(1)); background: url(data:text/html,<script>); }',
  'a { background: javascript:alert(1); behavior: url(x.htc); -moz-binding: url(x.xml#x); }',
].join('\n');

describe('validateCustomCode — no construct bans', () => {
  it('accepts full HTML/CSS/JS: script, iframe, form, handlers, @import, @font-face', () => {
    expect(
      validateCustomCode({
        customHtml: FULL_CUSTOM_HTML,
        customCss: FULL_CUSTOM_CSS,
        customJs: FULL_CUSTOM_JS,
      }),
    ).toEqual([]);
    expect(() =>
      assertValidCustomCode({
        customHtml: FULL_CUSTOM_HTML,
        customCss: FULL_CUSTOM_CSS,
        customJs: FULL_CUSTOM_JS,
      }),
    ).not.toThrow();
  });

  it('treats absent / null custom code as valid', () => {
    expect(validateCustomCode({})).toEqual([]);
    expect(
      validateCustomCode({ customHtml: null, customCss: null, customJs: null }),
    ).toEqual([]);
  });

  it('rejects non-string custom code (shape, not content)', () => {
    expect(
      validateCustomCode({
        customHtml: 42 as any,
        customCss: {} as any,
        customJs: 7 as any,
      }),
    ).toEqual([
      expect.stringContaining('customHtml must be a string'),
      expect.stringContaining('customCss must be a string'),
      expect.stringContaining('customJs must be a string'),
    ]);
  });
});

describe('validateCustomCode — size caps', () => {
  it('400s oversize customHtml (> 384 KB), customCss/customJs (> 128 KB), byte-accurate', () => {
    expect(
      validateCustomCode({ customHtml: 'a'.repeat(CUSTOM_HTML_MAX_BYTES + 1) }),
    ).toEqual([expect.stringContaining('384 KB')]);
    expect(
      validateCustomCode({ customHtml: 'a'.repeat(CUSTOM_HTML_MAX_BYTES) }),
    ).toEqual([]);

    expect(
      validateCustomCode({ customCss: 'a'.repeat(CUSTOM_CSS_MAX_BYTES + 1) }),
    ).toEqual([expect.stringContaining('128 KB')]);
    expect(
      validateCustomCode({ customCss: 'a'.repeat(CUSTOM_CSS_MAX_BYTES) }),
    ).toEqual([]);

    expect(
      validateCustomCode({ customJs: 'a'.repeat(CUSTOM_JS_MAX_BYTES + 1) }),
    ).toEqual([expect.stringContaining('customJs exceeds the 128 KB')]);
    expect(
      validateCustomCode({ customJs: 'a'.repeat(CUSTOM_JS_MAX_BYTES) }),
    ).toEqual([]);

    // Multi-byte chars count by bytes, not chars: '৳' is 3 bytes in UTF-8.
    const multibyte = '৳'.repeat(Math.floor(CUSTOM_CSS_MAX_BYTES / 3) + 1);
    expect(validateCustomCode({ customCss: multibyte })).toEqual([
      expect.stringContaining('128 KB'),
    ]);
  });

  it('caps sections / trackingJson serialized size', () => {
    expect(
      validateCustomCode({ sections: [{ html: 'a'.repeat(SECTIONS_MAX_BYTES) }] }),
    ).toEqual([expect.stringContaining('sections exceeds the 256 KB')]);
    expect(validateCustomCode({ sections: [{ type: 'hero' }] })).toEqual([]);

    expect(
      validateCustomCode({
        trackingJson: { blob: 'a'.repeat(TRACKING_JSON_MAX_BYTES) },
      }),
    ).toEqual([expect.stringContaining('trackingJson exceeds the 16 KB')]);
    expect(
      validateCustomCode({ trackingJson: { primaryColor: '#3730a3' } }),
    ).toEqual([]);
  });

  it('caps productIds / comboIds count and element shape', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);
    expect(validateCustomCode({ productIds: ids(PRODUCT_IDS_MAX) })).toEqual([]);
    expect(validateCustomCode({ productIds: ids(PRODUCT_IDS_MAX + 1) })).toEqual([
      expect.stringContaining('productIds exceeds'),
    ]);
    expect(validateCustomCode({ comboIds: ids(COMBO_IDS_MAX + 1) })).toEqual([
      expect.stringContaining('comboIds exceeds'),
    ]);
    expect(validateCustomCode({ productIds: [123 as any] })).toEqual([
      expect.stringContaining('productIds must contain only id strings'),
    ]);
    expect(validateCustomCode({ productIds: 'x' as any })).toEqual([
      expect.stringContaining('productIds must be an array'),
    ]);
  });

  it('reports every violation in one 400', () => {
    let message = '';
    try {
      assertValidCustomCode({
        customHtml: 'a'.repeat(CUSTOM_HTML_MAX_BYTES + 1),
        customCss: 'a'.repeat(CUSTOM_CSS_MAX_BYTES + 1),
        customJs: 'a'.repeat(CUSTOM_JS_MAX_BYTES + 1),
      });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      message = (e as Error).message;
    }
    expect(message).toContain('customHtml');
    expect(message).toContain('customCss');
    expect(message).toContain('customJs');
  });
});

describe('LandingPagesService — custom code on save', () => {
  function makeService() {
    const prisma = {
      landingPage: {
        create: jest.fn().mockResolvedValue({ id: 'lp-1', slug: 'sale' }),
        update: jest.fn().mockResolvedValue({ id: 'lp-1', slug: 'sale' }),
        findFirst: jest.fn().mockResolvedValue({ id: 'lp-1', slug: 'sale' }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    // Custom mode is a micro add-on now: this suite exercises the code
    // path WITH the flag held.
    const entitlements = { canUse: () => true };
    return {
      svc: new LandingPagesService(attachSqlFake(prisma as any), entitlements as any, attachSqlFake(prisma as any) as never),
      prisma,
    };
  }

  it('create: stores full HTML/CSS/JS verbatim (inert text, no server execution)', async () => {
    const { svc, prisma } = makeService();
    await svc.create({
      title: 'Sale',
      slug: 'sale',
      pageType: 'custom',
      customHtml: FULL_CUSTOM_HTML,
      customCss: FULL_CUSTOM_CSS,
      customJs: FULL_CUSTOM_JS,
    });
    expect(prisma.landingPage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          customHtml: FULL_CUSTOM_HTML,
          customCss: FULL_CUSTOM_CSS,
          customJs: FULL_CUSTOM_JS,
        }),
      }),
    );
  });

  it('create: rejects oversize customHtml with a 400, no DB write', async () => {
    const { svc, prisma } = makeService();
    await expect(
      svc.create({
        title: 'Sale',
        slug: 'sale',
        pageType: 'custom',
        customHtml: 'a'.repeat(CUSTOM_HTML_MAX_BYTES + 1),
      }),
    ).rejects.toThrow('384 KB');
    expect(prisma.landingPage.create).not.toHaveBeenCalled();
  });

  it('update: accepts script/@import, rejects oversize sections, no DB write on reject', async () => {
    const { svc, prisma } = makeService();
    await svc.update('lp-1', {
      customHtml: FULL_CUSTOM_HTML,
      customCss: FULL_CUSTOM_CSS,
      customJs: FULL_CUSTOM_JS,
    });
    expect(prisma.landingPage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ customJs: FULL_CUSTOM_JS }),
      }),
    );
    expect(prisma.landingPage.update).toHaveBeenCalledTimes(1);

    // sections: null (older admin in custom mode) preserves stored
    // sections instead of wiping the template layout.
    await svc.update('lp-1', { sections: null, templateId: null });
    const nullArg = prisma.landingPage.update.mock.calls[1][0];
    expect(nullArg.data).not.toHaveProperty('sections');
    expect(nullArg.data.templateId).toBeNull();

    await expect(
      svc.update('lp-1', { sections: [{ html: 'a'.repeat(SECTIONS_MAX_BYTES) }] }),
    ).rejects.toThrow('sections exceeds');
    expect(prisma.landingPage.update).toHaveBeenCalledTimes(2);
  });

  it('list: clamps page/perPage (unbounded or NaN cannot reach Prisma)', async () => {
    const { svc, prisma } = makeService();
    await svc.list({ page: Number.NaN, perPage: 100000 });
    expect(prisma.landingPage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 0, take: 100 }),
    );
    await svc.list({ page: -3, perPage: Number.NaN });
    expect(prisma.landingPage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ skip: 0, take: 20 }),
    );
  });

  it('published/preview reads select public fields only (no tenantId echo)', async () => {
    const { svc, prisma } = makeService();
    await svc.findPublishedBySlug('sale');
    const publishedArg = prisma.landingPage.findFirst.mock.calls[0][0];
    expect(publishedArg.where).toEqual({
      slug: 'sale',
      isActive: true,
      isDraft: false,
    });
    expect(publishedArg.select).not.toHaveProperty('tenantId');
    expect(publishedArg.select.customHtml).toBe(true);
    expect(publishedArg.select.customJs).toBe(true);

    await svc.findBySlug('sale');
    const previewArg = prisma.landingPage.findFirst.mock.calls[1][0];
    expect(previewArg.select).not.toHaveProperty('tenantId');
  });
});

describe('LandingPage DTOs', () => {
  it('rejects pageType outside template|custom, accepts both', async () => {
    const bad = plainToInstance(CreateLandingPageDto, {
      title: 'Sale',
      slug: 'sale',
      pageType: 'bogus',
    });
    expect((await validate(bad)).map((e) => e.property)).toContain('pageType');

    for (const pageType of ['template', 'custom']) {
      const dto = plainToInstance(CreateLandingPageDto, {
        title: 'Sale',
        slug: 'sale',
        pageType,
      });
      expect(await validate(dto)).toEqual([]);
    }

    const badUpdate = plainToInstance(UpdateLandingPageDto, {
      pageType: 'landing',
    });
    expect((await validate(badUpdate)).map((e) => e.property)).toContain(
      'pageType',
    );
  });

  it('caps title/slug length and id-list shape at the DTO layer', async () => {
    const dto = plainToInstance(CreateLandingPageDto, {
      title: 't'.repeat(201),
      slug: 's'.repeat(101),
      productIds: [42],
      comboIds: Array.from({ length: COMBO_IDS_MAX + 1 }, (_, i) => `c-${i}`),
    });
    const props = (await validate(dto)).map((e) => e.property);
    expect(props).toEqual(
      expect.arrayContaining(['title', 'slug', 'productIds', 'comboIds']),
    );
  });

  it('the wired ValidationPipe ({ whitelist: true }) strips unknown props (no mass assignment)', async () => {
    const pipe = new ValidationPipe({ whitelist: true });
    await expect(
      pipe.transform(
        { title: 'Sale', slug: 'sale', pageType: 'bogus' },
        { type: 'body', metatype: CreateLandingPageDto },
      ),
    ).rejects.toThrow(BadRequestException);

    const result: any = await pipe.transform(
      {
        title: 'Sale',
        slug: 'sale',
        pageType: 'custom',
        customHtml: FULL_CUSTOM_HTML,
        customJs: FULL_CUSTOM_JS,
        isActive: true,
        isDraft: false,
        tenantId: 'other-tenant',
      },
      { type: 'body', metatype: CreateLandingPageDto },
    );
    expect(result.customHtml).toBe(FULL_CUSTOM_HTML);
    expect(result.customJs).toBe(FULL_CUSTOM_JS);
    expect(result).not.toHaveProperty('isActive');
    expect(result).not.toHaveProperty('isDraft');
    expect(result).not.toHaveProperty('tenantId');
  });
});
