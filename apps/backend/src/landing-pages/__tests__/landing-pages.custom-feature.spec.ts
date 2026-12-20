import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  LandingPagesService,
  LANDING_CUSTOM_CODE_FEATURE,
} from '../landing-pages.service';

/**
 * Custom Landing Page micro add-on gate: template mode stays in the
 * main Landing Pages feature; custom HTML/CSS/JS needs
 * admin_landing_custom_code on top — create, save, publish and
 * serving all block without it, switching to template never does.
 */
describe('LandingPagesService — custom code micro feature gate', () => {
  function makeService(customAllowed: boolean, existingType = 'custom') {
    const prisma = {
      landingPage: {
        create: jest.fn().mockResolvedValue({ id: 'lp-1', slug: 'sale' }),
        update: jest.fn().mockResolvedValue({ id: 'lp-1', slug: 'sale' }),
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'lp-1', slug: 'sale', pageType: existingType }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        delete: jest.fn().mockResolvedValue({ id: 'lp-1' }),
      },
    };
    const entitlements = {
      canUse: (key: string) =>
        key === LANDING_CUSTOM_CODE_FEATURE ? customAllowed : true,
    };
    return {
      svc: new LandingPagesService(attachSqlFake(prisma as any), entitlements as any, attachSqlFake(prisma as any) as never),
      prisma,
    };
  }

  it('blocks creating a custom page without the flag, no DB write', async () => {
    const { svc, prisma } = makeService(false);
    await expect(
      svc.create({ title: 'Sale', slug: 'sale', pageType: 'custom', customHtml: '<h1>x</h1>' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.landingPage.create).not.toHaveBeenCalled();
  });

  it('allows template create without the flag (ready-made stays in main feature)', async () => {
    const { svc, prisma } = makeService(false);
    await svc.create({ title: 'Sale', slug: 'sale', pageType: 'template', sections: [] });
    expect(prisma.landingPage.create).toHaveBeenCalled();
  });

  it('allows custom create with the flag', async () => {
    const { svc, prisma } = makeService(true);
    await svc.create({ title: 'Sale', slug: 'sale', pageType: 'custom', customHtml: '<h1>x</h1>' });
    expect(prisma.landingPage.create).toHaveBeenCalled();
  });

  it('blocks saving an existing custom page without the flag', async () => {
    const { svc, prisma } = makeService(false, 'custom');
    await expect(svc.update('lp-1', { title: 'New' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.landingPage.update).not.toHaveBeenCalled();
  });

  it('allows switching a custom page to template without the flag (code preserved)', async () => {
    const { svc, prisma } = makeService(false, 'custom');
    await svc.update('lp-1', { pageType: 'template' });
    expect(prisma.landingPage.update).toHaveBeenCalled();
  });

  it('blocks publish of a custom page without the flag; unpublish stays allowed', async () => {
    const { svc } = makeService(false, 'custom');
    await expect(svc.publish('lp-1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.unpublish('lp-1')).resolves.toBeDefined();
  });

  it('stops serving a published custom page without the flag; template still serves', async () => {
    const locked = makeService(false, 'custom');
    await expect(locked.svc.findPublishedBySlug('sale')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(locked.svc.findBySlug('sale')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const template = makeService(false, 'template');
    await expect(template.svc.findPublishedBySlug('sale')).resolves.toMatchObject({
      pageType: 'template',
    });
    const allowed = makeService(true, 'custom');
    await expect(allowed.svc.findPublishedBySlug('sale')).resolves.toMatchObject({
      pageType: 'custom',
    });
  });
});
