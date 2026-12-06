// Text cleanup for listing fields. The source sends the same text with HTML entities, padding,
// trailing newlines and doubled spaces (docs/source-notes.md 1.3); all of them clean to one value.

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  euro: '€',
  pound: '£',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Display form: entities decoded, Unicode NFKC (U+00A0 becomes a space), whitespace collapsed. */
export function cleanText(raw: string): string {
  return decodeEntities(raw).normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/** Comparison form: the display form, case-folded. */
export function comparableText(clean: string): string {
  return clean.toLowerCase();
}
