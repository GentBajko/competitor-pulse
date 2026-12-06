// The sentence a user sees instead of a summary. The diff is always shown next to it.
export type SummaryState = {
  status: 'pending' | 'ready' | 'failed' | 'unusable' | 'cap_reached';
  attempts: number;
  lastError: string | null;
};

export function explainMissingSummary(summary: SummaryState, dailyCap: number): string | null {
  switch (summary.status) {
    case 'ready':
      return null;
    case 'pending':
      return summary.attempts === 0
        ? 'The AI summary is being written.'
        : `The AI summary is being written (attempt ${summary.attempts} failed${summary.lastError ? `: ${summary.lastError}` : ''}; retrying).`;
    case 'cap_reached':
      return `No AI summary: the daily limit of ${dailyCap} AI calls was reached before this change could be summarised${summary.lastError ? ` (earlier attempts failed: ${summary.lastError})` : ''}.`;
    case 'failed':
      return `No AI summary: the AI service failed ${summary.attempts} times (last error: ${summary.lastError ?? 'unknown'}).`;
    case 'unusable':
      return `No AI summary: the AI answered, but we couldn't use the answer (${summary.lastError ?? 'invalid response'}).`;
  }
}
