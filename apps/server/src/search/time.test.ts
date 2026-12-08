import { describe, expect, it } from 'vitest';
import { analyze } from './analyzer.js';
import { contentless, datesInText, inRange, parseTimeRange, timeArm } from './time.js';

// The cases are written for a UTC+3 time zone: 2026-09-24 Thursday 23:30 local time (20:30 UTC)
process.env.ARNEX_UTC_OFFSET = '3';
const NOW = Date.parse('2026-09-24T20:30:00Z');
const iso = (t: number) => new Date(t + 3 * 3_600_000).toISOString().slice(0, 10);
const span = (q: string) => {
  const r = parseTimeRange(q, NOW);
  return r ? `${iso(r.from)}..${iso(r.to - 1)}` : null;
};

describe('time parser: Turkish', () => {
  it('resolves relative days in Turkey time', () => {
    expect(span('bugün ne yaptık')).toBe('2026-09-24..2026-09-24');
    expect(span('dün Stalwart ayarında ne değişti')).toBe('2026-09-23..2026-09-23');
    expect(span('dünkü deploy')).toBe('2026-09-23..2026-09-23');
    expect(span('önceki gün')).toBe('2026-09-22..2026-09-22');
    expect(span('3 gün önce ne oldu')).toBe('2026-09-21..2026-09-21');
    expect(span('son 3 gün')).toBe('2026-09-22..2026-09-24');
    expect(span('son bir hafta')).toBe('2026-09-18..2026-09-24');
    // The local day follows Turkey time, not UTC: 23:30 in Turkey = 20:30 UTC
    expect(span('bugün')).toBe('2026-09-24..2026-09-24');
  });

  it('resolves week, month and year', () => {
    // 2026-09-24 is a Thursday: the week starts on Monday the 21st
    expect(span('bu hafta ne yaptım')).toBe('2026-09-21..2026-09-24');
    expect(span('geçen hafta')).toBe('2026-09-14..2026-09-20');
    expect(span('bu ay')).toBe('2026-09-01..2026-09-24');
    expect(span('geçen ay Acme veritabanında ne değişti')).toBe('2026-08-01..2026-08-31');
    expect(span('geçen yıl')).toBe('2025-01-01..2025-12-31');
    expect(span("2025'te ne kurduk")).toBe('2025-01-01..2025-12-31');
  });

  it('resolves absolute dates and month names', () => {
    expect(span("2026-09-10'da ne oldu")).toBe('2026-09-10..2026-09-10');
    expect(span('10.09.2026')).toBe('2026-09-10..2026-09-10');
    expect(span('10 Eylül 2026')).toBe('2026-09-10..2026-09-10');
    expect(span("22 Eylül'de")).toBe('2026-09-22..2026-09-22');
    expect(span("Eylül 2026'da sunucuda ne değişti")).toBe('2026-09-01..2026-09-30');
    // Month without a year: last year if it lies in the future; dates in a text match whatever their year
    const march = parseTimeRange("Mart'ta süresi dolan alan adı", NOW)!;
    expect(`${iso(march.from)}..${iso(march.to - 1)}`).toBe('2026-03-01..2026-03-31');
    expect(march.month).toBe(2);
    expect(span('Kasımda')).toBe('2025-11-01..2025-11-30');
    expect(span('31 Şubat 2026')).toBeNull();
  });

  it('does not take words with another meaning for a time', () => {
    for (const q of ['bu ayarı nereden değiştiririm', 'ocak bakımı', 'nişan töreni', 'ekim makinesi', 'IP aralığı', 'dünya haritası', 'ArnexBrain 2026 planı', 'her gece saat kaçta yedek alınıyor', 'port 2026 açık mı', 'bu yıldız']) {
      expect(parseTimeRange(q, NOW), q).toBeNull();
    }
    // An ambiguous month name counts as a month with a suffix or with "ayında"
    expect(span('ekimde')).toBe('2025-10-01..2025-10-31');
    expect(span('aralık ayında')).toBe('2025-12-01..2025-12-31');
  });
});

describe('time parser: English', () => {
  it('resolves relative days in Turkey time', () => {
    expect(span('what did we do today')).toBe('2026-09-24..2026-09-24');
    expect(span('what changed in the Stalwart settings yesterday')).toBe('2026-09-23..2026-09-23');
    expect(span("yesterday's deploy")).toBe('2026-09-23..2026-09-23');
    expect(span('the day before yesterday')).toBe('2026-09-22..2026-09-22');
    expect(span('what happened 3 days ago')).toBe('2026-09-21..2026-09-21');
    expect(span('a week ago')).toBe('2026-09-13..2026-09-21');
    expect(span('last 3 days')).toBe('2026-09-22..2026-09-24');
    expect(span('over the past week')).toBe('2026-09-18..2026-09-24');
    expect(span('in the last two weeks')).toBe('2026-09-11..2026-09-24');
  });

  it('resolves week, month and year', () => {
    expect(span('what did I do this week')).toBe('2026-09-21..2026-09-24');
    expect(span('last week')).toBe('2026-09-14..2026-09-20');
    expect(span('this month')).toBe('2026-09-01..2026-09-24');
    expect(span('what changed in the Acme database last month')).toBe('2026-08-01..2026-08-31');
    expect(span('last year')).toBe('2025-01-01..2025-12-31');
    expect(span('what did we set up in 2025')).toBe('2025-01-01..2025-12-31');
  });

  it('resolves absolute dates and month names', () => {
    expect(span('what happened on 2026-09-10')).toBe('2026-09-10..2026-09-10');
    expect(span('10 September 2026')).toBe('2026-09-10..2026-09-10');
    expect(span('10th of September 2026')).toBe('2026-09-10..2026-09-10');
    expect(span('September 10, 2026')).toBe('2026-09-10..2026-09-10');
    expect(span('on September 22')).toBe('2026-09-22..2026-09-22');
    expect(span('Sep 22nd')).toBe('2026-09-22..2026-09-22');
    expect(span('what changed on the server in September 2026')).toBe('2026-09-01..2026-09-30');
    const march = parseTimeRange('domain that expires in March', NOW)!;
    expect(`${iso(march.from)}..${iso(march.to - 1)}`).toBe('2026-03-01..2026-03-31');
    expect(march.month).toBe(2);
    expect(span('November')).toBe('2025-11-01..2025-11-30');
    expect(span('in May')).toBe('2026-05-01..2026-05-31');
    expect(span('31 February 2026')).toBeNull();
  });

  it('does not take words with another meaning for a time', () => {
    for (const q of ['may I change this setting', 'the march of progress', 'top 10 may be enough', 'ArnexBrain 2026 plan', 'is port 2026 open', 'this weekend plan', 'last resort', 'past performance', 'what time is the nightly backup taken', 'a day in the life']) {
      expect(parseTimeRange(q, NOW), q).toBeNull();
    }
  });
});

describe('time arm', () => {
  it('finds dates in a text; an entry falls into a range by creation/update time or by its text', () => {
    expect(datesInText('2026-09-10 tarihinde taşındı; 15 Mart 2027 yenilenecek; Eylül 2026 faturası').map((r) => iso(r.from))).toEqual(['2026-09-10', '2027-03-15', '2026-09-01']);
    expect(datesInText('Moved on 2026-09-10; renews 15 March 2027; September 2026 invoice; signed September 3, 2026').map((r) => iso(r.from))).toEqual(['2026-09-10', '2027-03-15', '2026-09-03', '2026-09-01']);
    const sep10 = parseTimeRange('2026-09-10', NOW)!;
    expect(inRange(sep10, { text: 'The server was moved on the night of 2026-09-10' })).toBe(true);
    expect(inRange(sep10, { createdAt: '2026-09-10T21:30:00Z' })).toBe(false); // 11 September in Turkey time
    expect(inRange(sep10, { createdAt: '2026-09-10T20:59:00Z' })).toBe(true);
    const marchTr = parseTimeRange("Mart'ta süresi dolan", NOW)!;
    expect(inRange(marchTr, { text: 'Alan adı 15 Mart 2027 tarihinde yenilenecek' })).toBe(true);
    expect(inRange(marchTr, { text: 'Alan adı 15 Nisan 2027 tarihinde yenilenecek' })).toBe(false);
    const march = parseTimeRange('expires in March', NOW)!;
    expect(inRange(march, { text: 'The domain renews on 15 March 2027' })).toBe(true);
    expect(inRange(march, { text: 'The domain renews on 15 April 2027' })).toBe(false);
    const yesterday = parseTimeRange('yesterday', NOW)!;
    expect(inRange(yesterday, { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-23T10:00:00Z' })).toBe(true);
  });

  it('puts the entry written in the range first for a relative question and the one mentioning the date first for an absolute one; recognises a contentless question', () => {
    const entries = [
      { key: 'mentions', text: 'This decision was made on 2026-09-23', createdAt: '2026-09-01T10:00:00Z', updatedAt: '2026-09-01T10:00:00Z' },
      { key: 'written', text: 'The mail rule was updated', createdAt: '2026-09-23T10:00:00Z', updatedAt: '2026-09-23T10:00:00Z' },
      ...Array.from({ length: 8 }, (_, i) => ({ key: `old${i}`, text: 'old note', createdAt: '2026-08-01T10:00:00Z', updatedAt: '2026-08-01T10:00:00Z' })),
    ];
    for (const q of ['dün ne yaptık', 'what did we do yesterday']) {
      const relative = timeArm(parseTimeRange(q, NOW)!, entries, 50);
      expect(relative.items.map((e) => e.key), q).toEqual(['written', 'mentions']);
      expect(relative.weight).toBeCloseTo(0.64, 2);
    }
    for (const q of ['2026-09-23 ne oldu', 'what happened on 23 September 2026']) {
      const absolute = timeArm(parseTimeRange(q, NOW)!, entries, 50);
      expect(absolute.items.map((e) => e.key), q).toEqual(['mentions', 'written']);
    }
    // A range that covers the whole corpus carries no weight
    expect(timeArm(parseTimeRange('bu yıl', NOW)!, entries, 50).weight).toBe(0);
    expect(timeArm(parseTimeRange('this year', NOW)!, entries, 50).weight).toBe(0);
    for (const q of ['dün ne yaptık', 'bu hafta neler yapıldı', 'geçen hafta ne değişti', 'son 3 günde ne oldu', "2026-09-10'da ne oldu", 'dün neler konuştuk']) expect(contentless(analyze(q)), q).toBe(true);
    for (const q of ['dün Stalwart ayarında ne değişti', 'geçen hafta Acme veritabanı', 'bugün DNS kaydı']) expect(contentless(analyze(q)), q).toBe(false);
    for (const q of ['what did we do yesterday', 'what was done this week', 'what changed last week', 'what happened in the last 3 days', 'what happened on 2026-09-10', 'what did we talk about yesterday']) expect(contentless(analyze(q)), q).toBe(true);
    for (const q of ['what changed in the Stalwart settings yesterday', 'last week Acme database', 'today DNS record']) expect(contentless(analyze(q)), q).toBe(false);
  });
});
