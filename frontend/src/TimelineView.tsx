import type { Snapshot } from '@competitor-pulse/contract';
import { useCallback, useEffect, useState } from 'react';
import { getSnapshots } from './api.ts';
import { formatTime } from './format.ts';
import { Link } from './Link.tsx';

const OUTCOME_LABEL: Record<Snapshot['outcome'], string> = {
  ok: 'ok',
  incomplete: 'incomplete response',
  not_found: 'not found at source',
  failed: 'poll failed',
};
const EVENT_LABEL: Record<NonNullable<Snapshot['event']>, string> = {
  baseline: 'first snapshot',
  changed: 'changed',
  removed: 'removed from source',
  returned: 'back on source',
};

function Changes({ changes }: { changes: NonNullable<Snapshot['changes']> }) {
  if (changes.length === 0) return null;
  return (
    <ul>
      {changes.map((c) => (
        <li key={c.field}>
          {c.field}: <del>{c.before}</del> → <ins>{c.after}</ins>
        </li>
      ))}
    </ul>
  );
}

function SnapshotRow({ snapshot: s }: { snapshot: Snapshot }) {
  return (
    <tr>
      <td>{formatTime(s.fetchedAt)}</td>
      <td>
        {OUTCOME_LABEL[s.outcome]}
        {s.event && (
          <>
            <br />
            <strong>{EVENT_LABEL[s.event]}</strong>
          </>
        )}
      </td>
      <td>{s.title ?? '—'}</td>
      <td>{s.tagline ?? '—'}</td>
      <td>{s.price ?? '—'}</td>
      <td>{s.description ?? '—'}</td>
      <td>{s.changed ? 'Yes' : 'No'}</td>
      <td>
        {s.summary ?? <em>{s.summaryReason}</em>}
        {/* With no summary, the diff is the explanation of what changed. */}
        {s.summary === null && s.changes && <Changes changes={s.changes} />}
      </td>
    </tr>
  );
}

export function TimelineView({ id }: { id: string }) {
  const [snapshots, setSnapshots] = useState<Snapshot[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadFirstPage = useCallback(async () => {
    try {
      const page = await getSnapshots(id);
      setSnapshots(page.snapshots);
      setNext(page.next);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [id]);

  useEffect(() => {
    const first = setTimeout(() => void loadFirstPage(), 0);
    return () => clearTimeout(first);
  }, [loadFirstPage]);

  const loadOlder = async () => {
    if (!next) return;
    try {
      const page = await getSnapshots(id, next);
      setSnapshots((current) => [...(current ?? []), ...page.snapshots]);
      setNext(page.next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <main>
      <p>
        <Link to="/">← All competitors</Link>
      </p>
      <h1>{id}</h1>
      <button type="button" onClick={() => void loadFirstPage()}>
        Refresh
      </button>
      {error && <p role="alert">Error: {error}</p>}
      {snapshots === null ? (
        <p>Loading…</p>
      ) : snapshots.length === 0 ? (
        <p>No snapshots yet: the first poll hasn't happened.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Fetched</th>
              <th>Result</th>
              <th>Title</th>
              <th>Tagline</th>
              <th>Price</th>
              <th>Description</th>
              <th>Changed</th>
              <th>Summary</th>
            </tr>
          </thead>
          <tbody>
            {snapshots.map((s) => (
              <SnapshotRow key={s.id} snapshot={s} />
            ))}
          </tbody>
        </table>
      )}
      {next && (
        <button type="button" onClick={() => void loadOlder()}>
          Load older snapshots
        </button>
      )}
    </main>
  );
}
