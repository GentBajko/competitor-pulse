// Price parsing. The source renders one price four ways ($39/mo, $39.00/mo, $39 / month,
// USD 39 per month), and free as Free, Free forever or $0/mo (docs/source-notes.md 1.4).
// Anything that doesn't match a known shape returns null: we never guess.
import { z } from 'zod';

export type Period = 'month' | 'year' | 'week';

export type Price =
  | { kind: 'free' }
  | { kind: 'paid'; amountMinor: number; currency: string; perSeat: boolean; period: Period };

const SYMBOL_CURRENCY: Readonly<Record<string, string>> = { $: 'USD', '€': 'EUR', '£': 'GBP' };

const PERIOD_WORDS: Readonly<Record<string, Period>> = {
  mo: 'month',
  month: 'month',
  monthly: 'month',
  yr: 'year',
  year: 'year',
  yearly: 'year',
  annual: 'year',
  annually: 'year',
  wk: 'week',
  week: 'week',
  weekly: 'week',
};
const SEAT_WORDS = new Set(['seat', 'user', 'member']);
const FILLER_WORDS = new Set(['per', 'a', 'billed']);

const AMOUNT = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?`;
// "$39 …", "€ 8 …", "USD 39 …" or "39 USD …"
const SYMBOL_FIRST = new RegExp(String.raw`^([$€£])\s*${AMOUNT}(.*)$`);
const CODE_FIRST = new RegExp(String.raw`^([a-z]{3})\s+${AMOUNT}(.*)$`, 'i');
const CODE_AFTER = new RegExp(String.raw`^${AMOUNT}\s*([a-z]{3})\b(.*)$`, 'i');

function toMinor(whole: string, fraction: string | undefined): number {
  return Number(whole.replaceAll(',', '')) * 100 + Number((fraction ?? '').padEnd(2, '0'));
}

/** "/seat/mo", " per seat per month", " / year" → seat flag and period, or null. */
function parseTerms(rest: string): { perSeat: boolean; period: Period } | null {
  const words = rest
    .toLowerCase()
    .split(/[\s/]+/)
    .filter((w) => w !== '' && !FILLER_WORDS.has(w));
  let period: Period | undefined;
  let perSeat = false;
  for (const word of words) {
    const p = PERIOD_WORDS[word];
    if (p && !period) period = p;
    else if (SEAT_WORDS.has(word) && !perSeat) perSeat = true;
    else return null;
  }
  return period ? { perSeat, period } : null;
}

function paid(
  amountMinor: number,
  currency: string,
  terms: { perSeat: boolean; period: Period },
): Price {
  // "$0/mo" and "Free" are the same offer; the currency of zero doesn't matter.
  return amountMinor === 0
    ? { kind: 'free' }
    : { kind: 'paid', amountMinor, currency: currency.toUpperCase(), ...terms };
}

function parsePriceText(text: string): Price | null {
  const t = text.trim();
  if (/^free( forever)?$/i.test(t)) return { kind: 'free' };

  const symbolFirst = SYMBOL_FIRST.exec(t);
  if (symbolFirst) {
    const [, symbol = '', whole = '', fraction, rest = ''] = symbolFirst;
    const currency = SYMBOL_CURRENCY[symbol];
    const terms = parseTerms(rest);
    return currency && terms ? paid(toMinor(whole, fraction), currency, terms) : null;
  }
  const codeFirst = CODE_FIRST.exec(t);
  if (codeFirst) {
    const [, code = '', whole = '', fraction, rest = ''] = codeFirst;
    const terms = parseTerms(rest);
    return terms ? paid(toMinor(whole, fraction), code, terms) : null;
  }
  const codeAfter = CODE_AFTER.exec(t);
  if (codeAfter) {
    const [, whole = '', fraction, code = '', rest = ''] = codeAfter;
    const terms = parseTerms(rest);
    return terms ? paid(toMinor(whole, fraction), code, terms) : null;
  }
  return null;
}

// The fixture file stores prices as objects; another build of the source could send that shape.
const StructuredPrice = z.object({
  amount: z.number().nonnegative(),
  currency: z.string().regex(/^[a-z]{3}$/i),
  period: z.string(),
  unit: z.string().optional(),
});

/** Parses a cleaned price string (or the structured shape) into a comparable Price. */
export function parsePrice(raw: unknown): Price | null {
  if (typeof raw === 'string') return parsePriceText(raw);
  const structured = StructuredPrice.safeParse(raw);
  if (!structured.success) return null;
  const { amount, currency, period, unit } = structured.data;
  const minor = Math.round(amount * 100);
  if (Math.abs(minor - amount * 100) > 1e-6) return null;
  const terms = parseTerms(`${unit ?? ''} ${period}`);
  return terms ? paid(minor, currency, terms) : null;
}

/** Stable text form used for hashing. */
export function priceKey(price: Price): string {
  return price.kind === 'free'
    ? 'free'
    : `${price.currency} ${price.amountMinor} ${price.perSeat ? 'seat' : 'flat'} ${price.period}`;
}

const CURRENCY_SYMBOL: Readonly<Record<string, string>> = { USD: '$', EUR: '€', GBP: '£' };
const PERIOD_SHORT: Readonly<Record<Period, string>> = { month: 'mo', year: 'yr', week: 'wk' };

/** One canonical rendering ("$39/mo", "€8/seat/mo", "Free"), whatever format the source sent. */
export function formatPrice(price: Price): string {
  if (price.kind === 'free') return 'Free';
  const whole = Math.floor(price.amountMinor / 100).toLocaleString('en-US');
  const cents = price.amountMinor % 100;
  const amount = cents === 0 ? whole : `${whole}.${String(cents).padStart(2, '0')}`;
  const symbol = CURRENCY_SYMBOL[price.currency];
  const money = symbol ? `${symbol}${amount}` : `${price.currency} ${amount}`;
  return `${money}${price.perSeat ? '/seat' : ''}/${PERIOD_SHORT[price.period]}`;
}
