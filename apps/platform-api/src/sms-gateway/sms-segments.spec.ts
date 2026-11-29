import {
  isGsm7,
  smsBillableLength,
  smsSegments,
} from './sms-segments';

describe('isGsm7', () => {
  it('accepts plain ASCII incl. GSM punctuation', () => {
    expect(isGsm7('Your EcoMate code is 123456. Expires in 15 minutes.')).toBe(true);
    expect(isGsm7('Hello {world} [test] ^~|\\ €')).toBe(true);
  });

  it('rejects Bengali and other non-GSM-7 text', () => {
    expect(isGsm7('আপনার কোড 123456')).toBe(false);
    expect(isGsm7('façade')).toBe(false); // ç (lowercase) is not GSM-7 — é is, so 'café' would pass
    expect(isGsm7('hello 👋')).toBe(false);
  });
});

describe('smsSegments', () => {
  it('counts a short ASCII OTP as 1 segment', () => {
    expect(smsSegments('Your EcoMate code is 123456.')).toBe(1);
  });

  it('counts 160 GSM-7 chars as 1 segment and 161 as 2', () => {
    expect(smsSegments('a'.repeat(160))).toBe(1);
    expect(smsSegments('a'.repeat(161))).toBe(2);
    expect(smsSegments('a'.repeat(306))).toBe(2);
    expect(smsSegments('a'.repeat(307))).toBe(3);
  });

  it('counts GSM-7 extension-table chars double', () => {
    // '^' occupies two septets: 80 of them = 160 septets = 1 segment.
    expect(smsBillableLength('^'.repeat(80))).toBe(160);
    expect(smsSegments('^'.repeat(80))).toBe(1);
    expect(smsSegments('^'.repeat(81))).toBe(2);
  });

  it('counts Bengali Unicode at 70 chars per segment', () => {
    const bengali = 'আপনার যাচাইকরণ কোড ';
    expect(isGsm7(bengali)).toBe(false);
    expect(smsSegments(bengali.repeat(3))).toBe(1); // 63 chars
    expect(smsSegments(bengali.repeat(4))).toBe(2); // 84 chars
    expect(smsSegments('অ'.repeat(70))).toBe(1);
    expect(smsSegments('অ'.repeat(71))).toBe(2);
    expect(smsSegments('অ'.repeat(134))).toBe(2);
    expect(smsSegments('অ'.repeat(135))).toBe(3);
  });

  it('returns 0 for an empty message', () => {
    expect(smsSegments('')).toBe(0);
  });
});
