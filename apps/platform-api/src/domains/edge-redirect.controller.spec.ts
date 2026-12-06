import { UnauthorizedException } from '@nestjs/common';
import { EdgeRedirectController, sanitisePath } from './edge-redirect.controller';

function reply() {
  const r: any = { status: 0, headers: {}, body: undefined };
  r.code = jest.fn((status: number) => { r.status = status; return r; });
  r.header = jest.fn((k: string, v: string) => { r.headers[k.toLowerCase()] = v; return r; });
  r.send = jest.fn((body: unknown) => { r.body = body; return r; });
  return r;
}

describe('EdgeRedirectController', () => {
  const original = { ...process.env };
  beforeEach(() => {
    process.env.TLS_ASK_TOKEN = 'edge-token';
    delete process.env.INTERNAL_SERVICE_SECRET;
  });
  afterAll(() => { process.env = original; });

  it('308s alias page paths including /admin with query preserved', async () => {
    const domains = { resolveRedirectTarget: jest.fn().mockResolvedValue('www.example.com') };
    const controller = new EdgeRedirectController(domains as any);
    const res = reply();
    await controller.check('edge-token', 'example.com', 'example.com', '/admin/orders?tab=open', res);
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe('https://www.example.com/admin/orders?tab=open');
  });

  it('serves standard/main hosts and rejects bad edge token', async () => {
    const domains = { resolveRedirectTarget: jest.fn().mockResolvedValue(null) };
    const controller = new EdgeRedirectController(domains as any);
    const res = reply();
    await controller.check('edge-token', 'shop.example.com', 'shop.example.com', '/', res);
    expect(res.status).toBe(200);
    await expect(
      controller.check('wrong', 'example.com', 'example.com', '/', reply()),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('sanitises open-redirect paths', () => {
    expect(sanitisePath('//evil.example/x')).toBe('/');
    expect(sanitisePath('/\\evil.example')).toBe('/');
    expect(sanitisePath('https://evil.example')).toBe('/');
    expect(sanitisePath('/products/x?page=2')).toBe('/products/x?page=2');
  });
});
