// The LLM only ever sees the diff: changed fields, before and after. The diff goes first in the
// last user message (the mock LLM echoes the first 160 characters of it).
import type { FieldChange } from './diff.ts';

export type ChatMessage = { role: 'system' | 'user'; content: string };
export type SummaryPrompt = { messages: ChatMessage[] };

const SYSTEM = [
  'You summarise changes to a competitor product listing for a product manager.',
  'Write one or two short, plain-English sentences describing what changed and, if obvious,',
  'why it matters (e.g. a price cut, a new feature, repositioning).',
  'Use only the changes given. No preamble, no lists, no quotes around the answer.',
].join(' ');

const LABEL: Record<FieldChange['field'], string> = {
  title: 'Name',
  tagline: 'Tagline',
  price: 'Price',
  description: 'Description',
};

export function describeChange(change: FieldChange): string {
  return `${LABEL[change.field]} changed from ${JSON.stringify(change.before)} to ${JSON.stringify(change.after)}.`;
}

export function buildPrompt(input: {
  competitorId: string;
  title: string;
  changes: FieldChange[];
}): SummaryPrompt {
  const diff = input.changes.map(describeChange).join('\n');
  return {
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `${diff}\n\nCompetitor: ${input.title} (${input.competitorId})` },
    ],
  };
}
