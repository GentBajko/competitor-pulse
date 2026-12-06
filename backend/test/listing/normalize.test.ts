// Every variant here comes from docs/source-notes.md (sections 1.2–1.6).
import { describe, expect, it } from 'vitest';
import { normalizeListing, type NormalizeResult } from '../../src/listing/normalize.ts';
import { parsePrice } from '../../src/listing/price.ts';
import { cleanText } from '../../src/listing/text.ts';

const base = {
  id: 'acme-crm',
  title: 'Acme CRM',
  tagline: 'Simple CRM for small teams',
  price: '$39/mo',
  description: 'Track leads & deals in one place.',
};

function complete(result: NormalizeResult) {
  if (result.status !== 'complete')
    throw new Error(`expected complete, got ${JSON.stringify(result)}`);
  return result;
}
const hashOf = (body: unknown): string => complete(normalizeListing(body)).hash;

describe('cleanText: text format variants (1.3)', () => {
  it.each([
    ['none', 'Acme CRM'],
    ['padded', '  Acme CRM '],
    ['trailing newline', 'Acme CRM\n'],
    ['first space as &nbsp;', 'Acme&nbsp;CRM'],
    ['doubled internal spaces', 'Acme  CRM'],
    ['literal U+00A0', 'Acme CRM'],
  ])('%s', (_name, raw) => {
    expect(cleanText(raw)).toBe('Acme CRM');
  });

  it('decodes &amp; and collapses doubled spaces in longer text', () => {
    expect(cleanText('Track  leads &amp;  deals in one place.')).toBe(
      'Track leads & deals in one place.',
    );
    expect(cleanText('  Track leads & deals in one place. ')).toBe(
      'Track leads & deals in one place.',
    );
  });

  it('decodes numeric entities and leaves unknown ones alone', () => {
    expect(cleanText('Tom&#39;s &#x26; Jerry&#8217;s &bogus;')).toBe("Tom's & Jerry’s &bogus;");
  });
});

describe('parsePrice: price format variants (1.4)', () => {
  it.each([
    ['$39/mo', '$39.00/mo', '$39 / month', 'USD 39 per month'],
    ['€8/seat/mo', '€8.00/seat/mo', '€8 / seat / month', 'EUR 8 per seat per month'],
    ['$12/seat/mo', '$12.00/seat/mo', '$12 / seat / month', 'USD 12 per seat per month'],
    ['€96/yr', '€96.00/yr', '€96 / year', 'EUR 96 per year'],
    ['Free', 'Free forever', '$0/mo', 'FREE'],
  ])('all renderings of %s parse to one price', (...variants) => {
    const parsed = variants.map((v) => parsePrice(cleanText(v)));
    for (const p of parsed) expect(p).not.toBeNull();
    expect(new Set(parsed.map((p) => JSON.stringify(p))).size).toBe(1);
  });

  it('parses into amount in minor units, currency, seat and period', () => {
    expect(parsePrice('€8 / seat / month')).toEqual({
      kind: 'paid',
      amountMinor: 800,
      currency: 'EUR',
      perSeat: true,
      period: 'month',
    });
    expect(parsePrice('$1,299.50/yr')).toEqual({
      kind: 'paid',
      amountMinor: 129_950,
      currency: 'USD',
      perSeat: false,
      period: 'year',
    });
    expect(parsePrice('Free')).toEqual({ kind: 'free' });
  });

  it('accepts the structured shape the fixtures use', () => {
    expect(parsePrice({ amount: 39, currency: 'USD', period: 'month' })).toEqual(
      parsePrice('$39/mo'),
    );
  });

  it.each([
    'Contact sales',
    '$39', // no billing period: could be one-off, don't guess
    '39/mo', // no currency
    '$39/fortnight',
    '$39/mo + setup fee',
    '$0.005/mo',
    '¥500/mo',
    '',
  ])('returns null for %j instead of guessing', (raw) => {
    expect(parsePrice(raw)).toBeNull();
  });
});

describe('normalizeListing', () => {
  it('returns the cleaned display values and a hash', () => {
    const result = complete(
      normalizeListing({
        ...base,
        title: 'Acme&nbsp;CRM',
        description: 'Track leads &amp; deals in one place.',
      }),
    );
    expect(result.listing).toEqual({
      title: 'Acme CRM',
      tagline: 'Simple CRM for small teams',
      price: { kind: 'paid', amountMinor: 3900, currency: 'USD', perSeat: false, period: 'month' },
      priceText: '$39/mo',
      description: 'Track leads & deals in one place.',
    });
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same hash for format, whitespace, case, key order and noise differences', () => {
    const noisy = {
      requestId: '24cc652e-41bf-4759-b22a-b0d3e9803a3e',
      viewerCount: 55,
      cache: { hit: false, ageSeconds: 268 },
      promoBanner: 'Webinar Thursday: scaling your team',
      renderedAt: '2026-12-06T13:04:15.404Z',
      description: '  Track leads &amp;  deals in one place. ',
      tagline: 'SIMPLE CRM FOR SMALL TEAMS\n',
      price: 'USD 39 per month',
      title: 'Acme&nbsp;CRM',
      id: 'acme-crm',
    };
    expect(hashOf(noisy)).toBe(hashOf(base));
  });

  it.each([
    ['price', { price: '$29/mo' }],
    ['tagline', { tagline: 'The CRM small teams love' }],
    ['title', { title: 'Acme CRM Pro' }],
    [
      'description',
      { description: 'Track leads & deals in one place. Now with AI follow-up reminders.' },
    ],
    ['billing model', { price: '$468/yr' }],
    ['seat pricing', { price: '$39/seat/mo' }],
    ['currency', { price: '€39/mo' }],
    ['free plan', { price: 'Free' }],
  ])('gives a different hash when the %s changes', (_name, change) => {
    expect(hashOf({ ...base, ...change })).not.toBe(hashOf(base));
  });

  describe('incomplete listings (1.6)', () => {
    const fields = ['title', 'tagline', 'price', 'description'] as const;

    it.each(
      fields.flatMap(
        (f) =>
          [
            [f, 'missing key', undefined],
            [f, 'null', null],
            [f, 'empty string', ''],
            [f, 'whitespace only', '  \n'],
            [f, 'wrong type', 42],
          ] as const,
      ),
    )('%s: %s is incomplete', (field, _how, value) => {
      const body: Record<string, unknown> = { ...base };
      if (value === undefined) delete body[field];
      else body[field] = value;
      const result = normalizeListing(body);
      expect(result.status).toBe('incomplete');
      if (result.status !== 'incomplete') return;
      expect(result.problems).toEqual([{ field, problem: 'missing' }]);
    });

    it('marks an absurdly long field incomplete instead of storing it (review finding)', () => {
      const result = normalizeListing({ ...base, description: 'x '.repeat(10_000) });
      expect(result).toMatchObject({
        status: 'incomplete',
        problems: [{ field: 'description', problem: 'too_long' }],
      });
    });

    it('marks an unparseable price incomplete, keeping its text', () => {
      const result = normalizeListing({ ...base, price: 'Contact sales' });
      expect(result).toMatchObject({
        status: 'incomplete',
        problems: [{ field: 'price', problem: 'unparseable' }],
        fields: { title: 'Acme CRM', priceText: 'Contact sales' },
      });
    });
  });

  it.each([null, 'Acme CRM', ['Acme CRM'], 42])(
    'rejects a non-object body %j as invalid',
    (body) => {
      expect(normalizeListing(body).status).toBe('invalid');
    },
  );
});

describe('formatPrice: one canonical rendering for display and diffs', () => {
  it.each([
    ['USD 39 per month', '$39/mo'],
    ['$39.00/mo', '$39/mo'],
    ['€8 / seat / month', '€8/seat/mo'],
    ['EUR 96 per year', '€96/yr'],
    ['$1,299.50/yr', '$1,299.50/yr'],
    ['GBP 5 per week', '£5/wk'],
    ['CHF 20 per month', 'CHF 20/mo'],
    ['Free forever', 'Free'],
    ['$0/mo', 'Free'],
  ])('%s → %s', async (raw, expected) => {
    const { formatPrice } = await import('../../src/listing/price.ts');
    const price = parsePrice(cleanText(raw));
    if (!price) throw new Error(`fixture ${raw} should parse`);
    expect(formatPrice(price)).toBe(expected);
  });
});
