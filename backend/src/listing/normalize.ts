// Turns a raw /listings/:id body into one canonical shape plus a hash. Only title, tagline,
// price and description matter; noise fields, key order, format variants, whitespace and case
// never change the hash. A missing or unparseable field makes the listing incomplete.
import { createHash } from 'node:crypto';
import { comparableText, cleanText } from './text.ts';
import { parsePrice, priceKey, type Price } from './price.ts';

export const LISTING_FIELDS = ['title', 'tagline', 'price', 'description'] as const;
export type ListingField = (typeof LISTING_FIELDS)[number];

export type Listing = {
  title: string;
  tagline: string;
  price: Price;
  /** The price as the source showed it (cleaned), for display. */
  priceText: string;
  description: string;
};

export type FieldProblem = { field: ListingField; problem: 'missing' | 'unparseable' | 'too_long' };

/** Longest field we store or send to the LLM; real listings are far shorter. */
export const MAX_FIELD_CHARS = 5000;

export type NormalizeResult =
  | { status: 'complete'; listing: Listing; hash: string }
  | {
      status: 'incomplete';
      problems: FieldProblem[];
      /** Whatever could be read, for display; never compared. */
      fields: Partial<Record<'title' | 'tagline' | 'priceText' | 'description', string>>;
    }
  | { status: 'invalid'; reason: string };

/** Bump when normalisation changes, so stored hashes from the old rules are never compared. */
export const NORMALIZATION_VERSION = 1;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = cleanText(value);
  return clean === '' ? null : clean;
}

const tooLong = (text: string | null): boolean => text !== null && text.length > MAX_FIELD_CHARS;

export function hashListing(listing: Listing): string {
  const key = JSON.stringify([
    NORMALIZATION_VERSION,
    comparableText(listing.title),
    comparableText(listing.tagline),
    priceKey(listing.price),
    comparableText(listing.description),
  ]);
  return createHash('sha256').update(key).digest('hex');
}

export function normalizeListing(body: unknown): NormalizeResult {
  if (!isRecord(body)) return { status: 'invalid', reason: 'body is not a JSON object' };

  const problems: FieldProblem[] = [];
  const title = readText(body.title);
  const tagline = readText(body.tagline);
  const description = readText(body.description);
  if (title === null) problems.push({ field: 'title', problem: 'missing' });
  if (tagline === null) problems.push({ field: 'tagline', problem: 'missing' });

  const rawPrice = body.price;
  const priceText = typeof rawPrice === 'string' ? readText(rawPrice) : null;
  let price: Price | null = null;
  if (typeof rawPrice === 'string') {
    if (priceText === null) problems.push({ field: 'price', problem: 'missing' });
    else {
      price = parsePrice(priceText);
      if (!price) problems.push({ field: 'price', problem: 'unparseable' });
    }
  } else if (isRecord(rawPrice)) {
    price = parsePrice(rawPrice);
    if (!price) problems.push({ field: 'price', problem: 'unparseable' });
  } else {
    problems.push({ field: 'price', problem: 'missing' });
  }
  if (description === null) problems.push({ field: 'description', problem: 'missing' });
  for (const [field, text] of [
    ['title', title],
    ['tagline', tagline],
    ['description', description],
  ] as const) {
    if (tooLong(text)) problems.push({ field, problem: 'too_long' });
  }
  if (
    problems.length > 0 ||
    title === null ||
    tagline === null ||
    description === null ||
    price === null
  ) {
    const fields: Partial<Record<'title' | 'tagline' | 'priceText' | 'description', string>> = {};
    if (title !== null) fields.title = title;
    if (tagline !== null) fields.tagline = tagline;
    if (priceText !== null) fields.priceText = priceText;
    if (description !== null) fields.description = description;
    return { status: 'incomplete', problems, fields };
  }

  const listing: Listing = {
    title,
    tagline,
    price,
    priceText: priceText ?? priceKey(price),
    description,
  };
  return { status: 'complete', listing, hash: hashListing(listing) };
}
