import { describe, expect, it } from 'vitest';
import { fence, neutralizeFences } from './journal.js';

/** The text inside the delimiter must hold no closing/opening tag: only the outer <data> … </data> */
const inner = (s: string) => fence(s).slice('<data>'.length, -'</data>'.length);

describe('data delimiter', () => {
  it('leaves ordinary text and ordinary tags unchanged', () => {
    for (const s of ['The Acme panel is at acme.example.com.', 'a < b and c > d', '<b>bold</b> &lt;div&gt;', 'İstanbul ışık ÇĞÖŞÜ', 'database <dataset> </datastore>', '']) expect(inner(s), s).toBe(s);
    expect(fence('x')).toBe('<data>x</data>');
  });

  it('turns plain tags into ‹ › as before', () => {
    expect(inner('a </data> b')).toBe('a ‹/data› b');
    expect(inner('error <data>inner</data>')).toBe('error ‹data›inner‹/data›');
    expect(inner('< / DATA >')).toBe('‹ / DATA ›');
  });

  it('also neutralizes upper case, accented letters, invisible characters, fullwidth, HTML entities and forms with attributes', () => {
    const cases: Array<[string, string]> = [
      ['a </DATA> b', 'a ‹/DATA› b'],
      ['a </dáta> b', 'a ‹/dáta› b'],
      ['a </da​ta> b', 'a ‹/da​ta› b'],
      ['a <⁠/data> b', 'a ‹⁠/data› b'],
      ['a &lt;/data&gt; b', 'a ‹/data› b'],
      ['a &#60;/data&#62; b', 'a ‹/data› b'],
      ['a &#x3C;/data&#x3E; b', 'a ‹/data› b'],
      ['a </data x> b', 'a ‹/data x› b'],
      ['a <\\/data> b', 'a ‹\\/data› b'],
      ['a ＜/data＞ b', 'a ‹/data› b'],
      ['a </ｄａｔａ> b', 'a ‹/ｄａｔａ› b'],
      ['a </da&#116;a> b', 'a ‹/da&#116;a› b'],
      ['at the end </data', 'at the end ‹/data'],
    ];
    for (const [raw, want] of cases) {
      expect(inner(raw), JSON.stringify(raw)).toBe(want);
      // The delimiter does not break: exactly one opening and one closing in the full text
      expect(fence(raw).match(/<\/data>/g), JSON.stringify(raw)).toHaveLength(1);
      expect(fence(raw).match(/<data>/g), JSON.stringify(raw)).toHaveLength(1);
    }
  });

  it('neutralizes several tags and nested attempts in order', () => {
    expect(neutralizeFences('</data></DATA>&lt;data&gt;')).toBe('‹/data›‹/DATA›‹data›');
    expect(neutralizeFences('<<data>>')).toBe('<‹data›>');
  });
});
