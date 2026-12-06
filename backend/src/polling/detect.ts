// Change detection, as a pure function of (state, observation). The rules are D1/D11 in
// docs/decisions.md: good polls are compared with the last good one; incomplete and failed polls
// are recorded but never compared; two not-found polls in a row mean a listed competitor is gone.

export type Availability = 'unknown' | 'listed' | 'removed';

export type CompetitorState = {
  availability: Availability;
  /** Hash of the last good version, or null before the first good poll. */
  baselineHash: string | null;
  consecutiveNotFound: number;
};

export type Observation =
  | { outcome: 'ok'; hash: string }
  | { outcome: 'incomplete' }
  | { outcome: 'not_found' }
  | { outcome: 'failed' };

export type PollEvent = 'baseline' | 'changed' | 'removed' | 'returned';

export type Detection = {
  event: PollEvent | null;
  /** For changed/returned: the baseline hash this poll is compared with. */
  compareWith: string | null;
  state: CompetitorState;
};

export const NOT_FOUND_POLLS_FOR_REMOVAL = 2;

export const isChange = (event: PollEvent | null): boolean =>
  event === 'changed' || event === 'removed' || event === 'returned';

export function detectChange(state: CompetitorState, observation: Observation): Detection {
  switch (observation.outcome) {
    case 'failed':
      // No information: nothing changes, not even a not-found streak.
      return { event: null, compareWith: null, state };

    case 'not_found': {
      const consecutiveNotFound = state.consecutiveNotFound + 1;
      const removedNow =
        state.availability === 'listed' && consecutiveNotFound >= NOT_FOUND_POLLS_FOR_REMOVAL;
      return {
        event: removedNow ? 'removed' : null,
        compareWith: null,
        state: {
          ...state,
          consecutiveNotFound,
          availability: removedNow ? 'removed' : state.availability,
        },
      };
    }

    case 'incomplete': {
      // A 200 proves the listing exists, but its content can't be compared.
      const returned = state.availability === 'removed';
      return {
        event: returned ? 'returned' : null,
        compareWith: returned ? state.baselineHash : null,
        state: { ...state, availability: 'listed', consecutiveNotFound: 0 },
      };
    }

    case 'ok': {
      const next: CompetitorState = {
        availability: 'listed',
        baselineHash: observation.hash,
        consecutiveNotFound: 0,
      };
      if (state.availability === 'removed') {
        return { event: 'returned', compareWith: state.baselineHash, state: next };
      }
      if (state.baselineHash === null) return { event: 'baseline', compareWith: null, state: next };
      if (state.baselineHash !== observation.hash) {
        return { event: 'changed', compareWith: state.baselineHash, state: next };
      }
      return { event: null, compareWith: null, state: next };
    }
  }
}
