import { MarginController } from './margin.controller';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

function makeController() {
  const margins: any = {
    getDashboard: jest.fn().mockResolvedValue({ summary: {} }),
    getTenantCost: jest.fn().mockResolvedValue({ tenant: { id: TENANT_ID } }),
    simulate: jest.fn().mockResolvedValue({ before: {}, after: {} }),
    floorCheck: jest.fn().mockResolvedValue({ result: 'PASS' }),
    exportCsv: jest.fn().mockResolvedValue('tenant,plan\n'),
    exportPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4')),
  };
  return { margins, controller: new MarginController(margins as any) };
}

// Fastify reply mock: header() is chainable, send() terminates.
function makeReply() {
  const res: any = { header: jest.fn(() => res), send: jest.fn() };
  return res;
}

describe('MarginController', () => {
  it('passes the dashboard window through', async () => {
    const { controller, margins } = makeController();
    await controller.getDashboard('7');
    expect(margins.getDashboard).toHaveBeenCalledWith(7);
  });

  it('reads one tenant cost view by id', async () => {
    const { controller, margins } = makeController();
    await controller.getTenantCost(TENANT_ID, undefined);
    expect(margins.getTenantCost).toHaveBeenCalledWith(TENANT_ID, undefined);
  });

  it('runs a what-if simulation without writing anything', async () => {
    const { controller, margins } = makeController();
    const dto: any = { planChanges: [{ planVersionId: 'pv-1', ratePerUnitBdt: 20 }] };
    await controller.simulate(dto, '30');
    expect(margins.simulate).toHaveBeenCalledWith(dto, 30);
  });

  it('delegates floor checks to the service', async () => {
    const { controller, margins } = makeController();
    await controller.floorCheck({ kind: 'rate', priceOrRateBdt: 5 } as any);
    expect(margins.floorCheck).toHaveBeenCalledWith({ kind: 'rate', priceOrRateBdt: 5 });
  });

  it('exports CSV with a download disposition', async () => {
    const { controller, margins } = makeController();
    const res = makeReply();
    await controller.exportReport('csv', '7', res);
    expect(margins.exportCsv).toHaveBeenCalledWith(7);
    expect(res.header).toHaveBeenCalledWith('Content-Type', 'text/csv');
    expect(res.header).toHaveBeenCalledWith(
      'Content-Disposition',
      'attachment; filename="margin-report-7d.csv"',
    );
    expect(res.send).toHaveBeenCalledWith('tenant,plan\n');
  });

  it('exports PDF with a download disposition', async () => {
    const { controller, margins } = makeController();
    const res = makeReply();
    await controller.exportReport('pdf', undefined, res);
    expect(margins.exportPdf).toHaveBeenCalledWith(30);
    expect(res.header).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.header).toHaveBeenCalledWith(
      'Content-Disposition',
      'attachment; filename="margin-report-30d.pdf"',
    );
    expect(res.send).toHaveBeenCalledWith(Buffer.from('%PDF-1.4'));
  });
});
