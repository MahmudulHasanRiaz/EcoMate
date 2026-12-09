/**
 * Round 5 — Rust streaming parser adapter: flag gating, Node
 * fallback, parity shadow mode, and wire revival (NaN sentinel,
 * dates, sparse header slot). The native binding is faked here;
 * real native-vs-Node parity is proven by the crate's cargo tests
 * plus COURIER_PARSE_RUST_PARITY shadow mode on staging.
 */

import {
  compareParsedInvoices,
  courierParseMode,
  createCourierParseEngine,
  nativeJsonToParsedInvoice,
  type CourierParseNative,
} from '../courier-parse-rs.adapter';
import {
  FileTypeUnsupportedError,
  parseInvoiceFile,
  parseInvoiceFileNode,
} from '../invoice-parser.service';
import type { ParsedInvoice } from '../types';

const PATHAO_CSV = [
  'Consignment_ID,Created_Date,Invoice type,Collected_Amount,Recipient_Name,Recipient_Phone,Collectable_Amount,COD_fee,Delivery_Fee,Final_Fee,Discount,Additional_Charge,Compensation_Cost,Promo_Discount,Payout,Merchant_Order_ID,Store_name',
  'SYNTH-C2,2026-09-26 12:10:09,delivery,770.00,Customer,0000,770.00,0.00,60.00,55.00,5.00,0.00,0.00,0.00,715.00,ORD-SYN-2,Customer',
].join('\n');

function fakeNative(json: string): CourierParseNative {
  return {
    parseInvoiceAsync: async () => json,
    parseInvoiceSync: () => json,
  };
}

describe('courier-parse-rs adapter', () => {
  it('mode from env flags (default node, parity wins over rust)', () => {
    expect(courierParseMode({})).toBe('node');
    expect(courierParseMode({ COURIER_PARSE_RUST: '1' })).toBe('rust');
    expect(courierParseMode({ COURIER_PARSE_RUST: 'true' })).toBe('rust');
    expect(
      courierParseMode({ COURIER_PARSE_RUST: '1', COURIER_PARSE_RUST_PARITY: '1' }),
    ).toBe('parity');
    expect(courierParseMode({ COURIER_PARSE_RUST: '0' })).toBe('node');
  });

  it('node mode never touches the native binding', async () => {
    let nativeProbed = false;
    const engine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'node',
      loadNative: () => {
        nativeProbed = true;
        return null;
      },
    });
    const inv = await engine.parse({
      buffer: Buffer.from(PATHAO_CSV),
      filename: 'pathao.csv',
    });
    expect(inv.meta.provider).toBe('pathao');
    expect(inv.rows[0].net).toBe(715);
    expect(nativeProbed).toBe(false);
    expect(engine.lastEngine()).toBe('node-fallback');
  });

  it('rust mode with no native binding falls back to Node', async () => {
    const engine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'rust',
      loadNative: () => null,
    });
    const inv = await engine.parse({
      buffer: Buffer.from(PATHAO_CSV),
      filename: 'pathao.csv',
    });
    expect(inv.rows[0].net).toBe(715);
    expect(engine.lastEngine()).toBe('node-fallback');
  });

  it('rust mode native failure falls back and preserves Node errors', async () => {
    const logs: string[] = [];
    const engine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'rust',
      loadNative: () => ({
        parseInvoiceAsync: async () => {
          throw new Error('Unable to detect a known courier provider');
        },
        parseInvoiceSync: () => {
          throw new Error('unused');
        },
      }),
      log: (m) => logs.push(m),
    });
    await expect(
      engine.parse({ buffer: Buffer.from('foo,bar\n1,2\n'), filename: 'unknown.csv' }),
    ).rejects.toThrow(FileTypeUnsupportedError);
    expect(logs.some((l) => l.includes('falling back to Node'))).toBe(true);
  });

  it('parity mode returns the Node result and logs mismatches', async () => {
    const nodeResult = await parseInvoiceFileNode({
      buffer: Buffer.from(PATHAO_CSV),
      filename: 'pathao.csv',
    });
    const rustJson = JSON.stringify(nodeResult, (_k, v) =>
      v instanceof Date ? v.toISOString() : v,
    );
    const logs: string[] = [];
    const engine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'parity',
      loadNative: () => fakeNative(rustJson),
      log: (m) => logs.push(m),
    });
    const inv = await engine.parse({
      buffer: Buffer.from(PATHAO_CSV),
      filename: 'pathao.csv',
    });
    expect(inv.rows[0].net).toBe(715);
    expect(engine.lastEngine()).toBe('node-fallback');
    expect(logs).toEqual([]);

    const tampered = JSON.parse(rustJson) as ParsedInvoice;
    (tampered.rows[0] as any).net = 999;
    const engine2 = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'parity',
      loadNative: () => fakeNative(JSON.stringify(tampered)),
      log: (m) => logs.push(m),
    });
    await engine2.parse({ buffer: Buffer.from(PATHAO_CSV), filename: 'pathao.csv' });
    expect(logs.some((l) => l.includes('parity mismatch'))).toBe(true);
    expect(logs.some((l) => l.includes('rows[0].net'))).toBe(true);
  });

  it('parity mode compares the error surface, Node error still thrown', async () => {
    const unknown = { buffer: Buffer.from('foo,bar\n1,2\n'), filename: 'unknown.csv' };
    // Both engines refuse with the identical message: silent.
    const nodeErr = await parseInvoiceFileNode(unknown).catch((e: Error) => e);
    const logs: string[] = [];
    const sameEngine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'parity',
      loadNative: () => ({
        parseInvoiceAsync: async () => {
          throw new Error((nodeErr as Error).message);
        },
        parseInvoiceSync: () => {
          throw new Error('unused');
        },
      }),
      log: (m) => logs.push(m),
    });
    await expect(sameEngine.parse(unknown)).rejects.toThrow(FileTypeUnsupportedError);
    expect(logs).toEqual([]);

    // Rust accepting what Node refuses is a parity mismatch.
    const nodeResult = await parseInvoiceFileNode({
      buffer: Buffer.from(PATHAO_CSV),
      filename: 'pathao.csv',
    });
    const acceptsEngine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'parity',
      loadNative: () => fakeNative(JSON.stringify(nodeResult)),
      log: (m) => logs.push(m),
    });
    await expect(acceptsEngine.parse(unknown)).rejects.toThrow(
      FileTypeUnsupportedError,
    );
    expect(logs.some((l) => l.includes('Rust parsed successfully'))).toBe(true);

    // Rust refusing with a different message is a parity mismatch.
    logs.length = 0;
    const differsEngine = createCourierParseEngine(parseInvoiceFileNode, {
      mode: () => 'parity',
      loadNative: () => ({
        parseInvoiceAsync: async () => {
          throw new Error('some other refusal');
        },
        parseInvoiceSync: () => {
          throw new Error('unused');
        },
      }),
      log: (m) => logs.push(m),
    });
    await expect(differsEngine.parse(unknown)).rejects.toThrow(
      FileTypeUnsupportedError,
    );
    expect(logs.some((l) => l.includes('some other refusal'))).toBe(true);
  });

  it('revives NaN sentinel, dates, and the sparse header slot', () => {
    const inv = nativeJsonToParsedInvoice(
      JSON.stringify({
        meta: {
          provider: 'steadfast',
          format: 'invoice',
          invoiceNo: 'x',
          invoiceDate: '2026-09-27T00:00:00.000Z',
          rowCount: 1,
          rawHeaders: [null, 'Tracking Code'],
          isStructureOnly: false,
          proven: false,
          rawTotals: { 'cash paid': { $num: 'Infinity' } },
        },
        rows: [
          {
            rowNumber: 1,
            rowClass: 'DATA',
            rowKind: 'DELIVERY',
            collected: { $num: 'NaN' },
            charges: 220,
            net: 0,
            effectiveCollected: { $num: 'NaN' },
            effectiveCharges: 220,
            effectiveNet: 0,
            chargeComponents: [{ key: 'shipping_charge', sign: 1, value: 170 }],
            invoiceDate: '2025-08-06T09:32:43.000Z',
            declared: {},
            raw: {},
            netRule: 'collected_minus_charges',
            anomaly: {
              residual: { $num: 'NaN' },
              arithmeticOk: true,
              arithmeticDelta: 0,
              proven: false,
            },
          },
        ],
      }),
    );
    expect(inv.meta.invoiceDate).toEqual(new Date('2026-09-27T00:00:00.000Z'));
    expect(inv.meta.rawHeaders[0]).toBeUndefined();
    expect(inv.meta.rawHeaders[1]).toBe('Tracking Code');
    expect(inv.meta.rawTotals!['cash paid']).toBe(Infinity);
    expect(Number.isNaN(inv.rows[0].collected)).toBe(true);
    expect(Number.isNaN(inv.rows[0].anomaly.residual)).toBe(true);
    expect(inv.rows[0].invoiceDate).toEqual(new Date('2025-08-06T09:32:43.000Z'));
  });

  it('compare treats NaN==NaN and missing==undefined, catches finance drift', () => {
    expect(compareParsedInvoices({ a: NaN }, { a: NaN })).toEqual([]);
    expect(compareParsedInvoices({ a: undefined }, {})).toEqual([]);
    expect(compareParsedInvoices({ rows: [{ net: 715 }] }, { rows: [{ net: 716 }] })).toEqual([
      'rows[0].net: 715 vs 716',
    ]);
  });

  it('public entry point defaults to Node with no env flags', async () => {
    const inv = await parseInvoiceFile({
      buffer: Buffer.from(PATHAO_CSV),
      filename: 'pathao.csv',
    });
    expect(inv.meta.provider).toBe('pathao');
    expect(inv.meta.proven).toBe(true);
  });
});
