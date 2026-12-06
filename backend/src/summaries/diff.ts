// Field-level diff between two listing versions, using the same notion of "changed" as the
// hash: case and price formatting differences are not changes.
import type { ListingField } from '../listing/normalize.ts';
import { formatPrice, priceKey, type Price } from '../listing/price.ts';
import { comparableText } from '../listing/text.ts';

export type VersionContent = {
  title: string;
  tagline: string;
  priceText: string;
  price: Price;
  description: string;
};

export type FieldChange = { field: ListingField; before: string; after: string };

export function diffListings(before: VersionContent, after: VersionContent): FieldChange[] {
  const changes: FieldChange[] = [];
  const text = (field: 'title' | 'tagline' | 'description') => {
    if (comparableText(before[field]) !== comparableText(after[field])) {
      changes.push({ field, before: before[field], after: after[field] });
    }
  };
  text('title');
  text('tagline');
  if (priceKey(before.price) !== priceKey(after.price)) {
    changes.push({
      field: 'price',
      before: formatPrice(before.price),
      after: formatPrice(after.price),
    });
  }
  text('description');
  return changes;
}
