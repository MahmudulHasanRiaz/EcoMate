import { ShadowCompareService } from '../shadow.service';
import { ShadowMetrics } from '../shadow-metrics';

describe('G6 periodic soak log', () => {
  it('emits one line per closure with runs, skips zero-run', () => {
    const lines: string[] = [];
    const metrics = new ShadowMetrics();
    metrics.recordRun('departments.reads');
    metrics.recordShadowRun('departments.reads');
    const svc = new ShadowCompareService({
      env: {},
      metrics,
      auditLog: (l) => lines.push(l),
      soakLogIntervalMs: 0,
    });
    expect(svc.emitSoakLog()).toBe(1);
    const parsed = JSON.parse(lines[lines.length - 1]);
    expect(parsed.event).toBe('drizzle.soak_report');
    expect(parsed.key).toBe('departments.reads');
    expect(parsed.shadowRuns).toBe(1);
    expect(parsed.verdict).toBe('insufficient-data');
    svc.onModuleDestroy();
  });
  it('zero runs emits nothing', () => {
    const svc = new ShadowCompareService({
      env: {},
      auditLog: () => { throw new Error('must not log'); },
      soakLogIntervalMs: 0,
    });
    expect(svc.emitSoakLog()).toBe(0);
    svc.onModuleDestroy();
  });
});
