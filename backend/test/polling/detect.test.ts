import { describe, expect, it } from 'vitest';
import { detectChange, type CompetitorState, type Observation } from '../../src/polling/detect.ts';

const fresh: CompetitorState = {
  availability: 'unknown',
  baselineHash: null,
  consecutiveNotFound: 0,
};
const listedA: CompetitorState = {
  availability: 'listed',
  baselineHash: 'A',
  consecutiveNotFound: 0,
};

const ok = (hash: string): Observation => ({ outcome: 'ok', hash });
const incomplete: Observation = { outcome: 'incomplete' };
const notFound: Observation = { outcome: 'not_found' };
const failed: Observation = { outcome: 'failed' };

/** Runs a sequence of observations and returns the event of each one plus the final state. */
function run(start: CompetitorState, observations: Observation[]) {
  let state = start;
  const events = observations.map((o) => {
    const result = detectChange(state, o);
    state = result.state;
    return result.event;
  });
  return { events, state };
}

describe('detectChange', () => {
  it('first good poll is the baseline, not a change', () => {
    expect(detectChange(fresh, ok('A'))).toEqual({
      event: 'baseline',
      compareWith: null,
      state: listedA,
    });
  });

  it('compares each good poll to the last good one', () => {
    expect(run(listedA, [ok('A'), ok('B'), ok('B'), ok('A')]).events).toEqual([
      null,
      'changed',
      null,
      'changed',
    ]);
    expect(detectChange(listedA, ok('B')).compareWith).toBe('A');
  });

  it('records incomplete and failed polls without comparing them', () => {
    const { events, state } = run(listedA, [
      incomplete,
      failed,
      ok('A'),
      failed,
      incomplete,
      ok('B'),
    ]);
    expect(events).toEqual([null, null, null, null, null, 'changed']);
    expect(state.baselineHash).toBe('B');
  });

  it('marks a listed competitor removed after two not-found polls in a row', () => {
    const { events, state } = run(listedA, [notFound, notFound, notFound]);
    expect(events).toEqual([null, 'removed', null]);
    expect(state).toEqual({ availability: 'removed', baselineHash: 'A', consecutiveNotFound: 3 });
  });

  it('a single not-found between good polls is not a removal', () => {
    expect(run(listedA, [notFound, ok('A'), notFound, ok('A')]).events).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it('failed polls do not break a not-found streak; any 200 does', () => {
    expect(run(listedA, [notFound, failed, notFound]).events).toEqual([null, null, 'removed']);
    expect(run(listedA, [notFound, incomplete, notFound]).events).toEqual([null, null, null]);
  });

  it('a removed competitor that comes back is "returned", compared with its last good version', () => {
    const removed: CompetitorState = {
      availability: 'removed',
      baselineHash: 'A',
      consecutiveNotFound: 2,
    };
    expect(detectChange(removed, ok('A'))).toEqual({
      event: 'returned',
      compareWith: 'A',
      state: listedA,
    });
    expect(detectChange(removed, ok('B'))).toMatchObject({ event: 'returned', compareWith: 'A' });
  });

  it('an incomplete response also means it came back; the next good poll compares normally', () => {
    const removed: CompetitorState = {
      availability: 'removed',
      baselineHash: 'A',
      consecutiveNotFound: 2,
    };
    expect(run(removed, [incomplete, ok('B')]).events).toEqual(['returned', 'changed']);
  });

  it('an id the source never knew is not "removed": nothing to remove', () => {
    const { events, state } = run(fresh, [notFound, notFound, notFound]);
    expect(events).toEqual([null, null, null]);
    expect(state.availability).toBe('unknown');
  });

  it('an incomplete first response makes it listed but sets no baseline', () => {
    const { events, state } = run(fresh, [incomplete, ok('A')]);
    expect(events).toEqual([null, 'baseline']);
    expect(state.baselineHash).toBe('A');
  });
});
