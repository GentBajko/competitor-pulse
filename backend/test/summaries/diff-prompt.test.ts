import { describe, expect, it } from 'vitest';
import { diffListings, type VersionContent } from '../../src/summaries/diff.ts';
import { explainMissingSummary } from '../../src/summaries/explain.ts';
import { buildPrompt } from '../../src/summaries/prompt.ts';
import { parsePrice } from '../../src/listing/price.ts';

const version = (overrides: Partial<VersionContent> = {}): VersionContent => {
  const priceText = overrides.priceText ?? '$39/mo';
  const price = parsePrice(priceText);
  if (!price) throw new Error(`bad fixture price ${priceText}`);
  return {
    title: 'Acme CRM',
    tagline: 'Simple CRM for small teams',
    description: 'Track leads & deals in one place.',
    ...overrides,
    priceText,
    price,
  };
};

describe('diffListings', () => {
  it('lists only the fields that changed, before and after', () => {
    expect(
      diffListings(
        version(),
        version({ priceText: '$29/mo', tagline: 'The CRM small teams love' }),
      ),
    ).toEqual([
      { field: 'tagline', before: 'Simple CRM for small teams', after: 'The CRM small teams love' },
      { field: 'price', before: '$39/mo', after: '$29/mo' },
    ]);
  });

  it('shows prices in one canonical format, whatever the source sent', () => {
    expect(
      diffListings(version({ priceText: 'USD 39 per month' }), version({ priceText: '$29.00/mo' })),
    ).toEqual([{ field: 'price', before: '$39/mo', after: '$29/mo' }]);
  });

  it('ignores differences that are not changes: case, and price formatting', () => {
    expect(
      diffListings(version(), version({ title: 'ACME CRM', priceText: 'USD 39 per month' })),
    ).toEqual([]);
  });
});

describe('buildPrompt', () => {
  const changes = diffListings(version(), version({ priceText: '$29/mo' }));
  const prompt = buildPrompt({ competitorId: 'acme-crm', title: 'Acme CRM', changes });

  it('puts the diff at the start of the last user message', () => {
    const last = prompt.messages.at(-1);
    expect(last?.role).toBe('user');
    expect(last?.content.startsWith('Price changed from "$39/mo" to "$29/mo".')).toBe(true);
  });

  it('sends only the diff, never the full listing', () => {
    const all = prompt.messages.map((m) => m.content).join('\n');
    expect(all).not.toContain('Track leads');
    expect(all).not.toContain('Simple CRM for small teams');
    expect(all).toContain('Acme CRM (acme-crm)');
  });
});

describe('explainMissingSummary', () => {
  it.each([
    [{ status: 'pending' as const, attempts: 0, lastError: null }, 'is being written'],
    [{ status: 'cap_reached' as const, attempts: 0, lastError: null }, 'daily limit of 2000'],
    [
      { status: 'failed' as const, attempts: 3, lastError: 'timeout' },
      'failed 3 times (last error: timeout)',
    ],
    [{ status: 'unusable' as const, attempts: 1, lastError: 'empty answer' }, "couldn't use"],
  ])('%j', (summary, expected) => {
    expect(explainMissingSummary(summary, 2000)).toContain(expected);
  });

  it('does not claim a failure while the first attempt is still running (review finding)', () => {
    const text = explainMissingSummary({ status: 'pending', attempts: 1, lastError: null }, 2000);
    expect(text).toBe('The AI summary is being written.');
    expect(
      explainMissingSummary({ status: 'pending', attempts: 2, lastError: 'HTTP 502' }, 2000),
    ).toBe('The AI summary is being written (the previous attempt failed: HTTP 502; retrying).');
  });

  it('returns null when there is a summary', () => {
    expect(
      explainMissingSummary({ status: 'ready', attempts: 1, lastError: null }, 2000),
    ).toBeNull();
  });
});
