// Change detection, as a pure function of (state, observation). The rules are D1/D11 in
// docs/decisions.md: good polls are compared with the last good one; incomplete and failed polls
// are recorded but never compared; two not-found polls in a row mean a listed competitor is gone;
// the same field incomplete in three polls in a row is treated as a real change.

export type Availability = 'unknown' | 'listed' | 'removed';

export type CompetitorState = {
  availability: Availability;
  /** Hash of the last good version, or null before the first good poll. */
  baselineHash: string | null;
  /** Not-found polls in a row, capped at NOT_FOUND_POLLS_FOR_REMOVAL (stored as a smallint). */
  consecutiveNotFound: number;
  /** Which fields were incomplete in the last poll, e.g. "price:unparseable"; null if it wasn't. */
  incompleteSignature: string | null;
  /** Incomplete polls in a row with that same signature, capped at INCOMPLETE_POLLS_FOR_CHANGE. */
  incompleteStreak: number;
};

export type Observation =
  | { outcome: 'ok'; hash: string }
  | { outcome: 'incomplete'; signature: string }
  | { outcome: 'not_found' }
  | { outcome: 'failed' };

export type PollEvent = 'baseline' | 'changed' | 'removed' | 'returned';

/**
 * Why a "changed" event isn't an ordinary content diff. incomplete_confirmed: the listing has been
 * incomplete the same way for INCOMPLETE_POLLS_FOR_CHANGE polls. complete_again: the first good
 * poll after that.
 */
export type ChangeNote = 'incomplete_confirmed' | 'complete_again';

export type Detection = {
  event: PollEvent | null;
  /** For changed/returned: the baseline hash this poll is compared with. */
  compareWith: string | null;
  note: ChangeNote | null;
  state: CompetitorState;
};

export const NOT_FOUND_POLLS_FOR_REMOVAL = 2;
export const INCOMPLETE_POLLS_FOR_CHANGE = 3;

export const isChange = (event: PollEvent | null): boolean =>
  event === 'changed' || event === 'removed' || event === 'returned';

const noIncomplete = { incompleteSignature: null, incompleteStreak: 0 };

export function detectChange(state: CompetitorState, observation: Observation): Detection {
  const none = { event: null, compareWith: null, note: null };
  switch (observation.outcome) {
    case 'failed':
      // No information: nothing changes, not even a streak.
      return { ...none, state };

    case 'not_found': {
      const notFound = state.consecutiveNotFound + 1;
      const removedNow = state.availability === 'listed' && notFound >= NOT_FOUND_POLLS_FOR_REMOVAL;
      return {
        ...none,
        event: removedNow ? 'removed' : null,
        state: {
          ...state,
          ...noIncomplete,
          consecutiveNotFound: Math.min(notFound, NOT_FOUND_POLLS_FOR_REMOVAL),
          availability: removedNow ? 'removed' : state.availability,
        },
      };
    }

    case 'incomplete': {
      // A 200 proves the listing exists, but its content can't be compared.
      const streak =
        observation.signature === state.incompleteSignature
          ? Math.min(state.incompleteStreak + 1, INCOMPLETE_POLLS_FOR_CHANGE)
          : 1;
      const next: CompetitorState = {
        ...state,
        availability: 'listed',
        consecutiveNotFound: 0,
        incompleteSignature: observation.signature,
        incompleteStreak: streak,
      };
      if (state.availability === 'removed') {
        return { event: 'returned', compareWith: state.baselineHash, note: null, state: next };
      }
      const confirmedNow =
        state.availability === 'listed' &&
        state.baselineHash !== null &&
        streak === INCOMPLETE_POLLS_FOR_CHANGE &&
        state.incompleteStreak < INCOMPLETE_POLLS_FOR_CHANGE;
      return confirmedNow
        ? {
            event: 'changed',
            compareWith: state.baselineHash,
            note: 'incomplete_confirmed',
            state: next,
          }
        : { ...none, state: next };
    }

    case 'ok': {
      const next: CompetitorState = {
        availability: 'listed',
        baselineHash: observation.hash,
        consecutiveNotFound: 0,
        ...noIncomplete,
      };
      if (state.availability === 'removed') {
        return { event: 'returned', compareWith: state.baselineHash, note: null, state: next };
      }
      if (state.baselineHash === null) return { ...none, event: 'baseline', state: next };
      if (state.incompleteStreak >= INCOMPLETE_POLLS_FOR_CHANGE) {
        // We reported it as incomplete, so its recovery is news too, even with the same content.
        return {
          event: 'changed',
          compareWith: state.baselineHash,
          note: 'complete_again',
          state: next,
        };
      }
      if (state.baselineHash !== observation.hash) {
        return { event: 'changed', compareWith: state.baselineHash, note: null, state: next };
      }
      return { ...none, state: next };
    }
  }
}
