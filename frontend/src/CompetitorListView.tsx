import type { Competitor, SourceStatus } from '@competitor-pulse/contract';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { addCompetitor, listCompetitors, removeCompetitor } from './api.ts';
import { formatTime } from './format.ts';
import { Link } from './Link.tsx';

const STATUS_LABEL: Record<SourceStatus, string> = {
  not_polled_yet: 'not polled yet',
  listed: 'listed',
  not_found: 'not found at source',
  removed: 'removed from source',
};

const REFRESH_MS = 10_000;

export function CompetitorListView() {
  const [competitors, setCompetitors] = useState<Competitor[] | null>(null);
  const [newId, setNewId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setCompetitors(await listCompetitors());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    // First load on the next tick, then every REFRESH_MS: state is only set from timers.
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh]);

  const onAdd = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await addCompetitor(newId.trim());
      setNewId('');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onRemove = async (id: string) => {
    if (!window.confirm(`Stop tracking ${id}? Its history is kept.`)) return;
    try {
      await removeCompetitor(id);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <main>
      <h1>Competitors</h1>
      <form onSubmit={(e) => void onAdd(e)}>
        <label>
          Competitor id{' '}
          <input value={newId} onChange={(e) => setNewId(e.target.value)} placeholder="acme-crm" />
        </label>{' '}
        <button type="submit" disabled={newId.trim() === ''}>
          Add
        </button>
      </form>
      {error && <p role="alert">Error: {error}</p>}
      {competitors === null ? (
        <p>Loading…</p>
      ) : competitors.length === 0 ? (
        <p>No competitors tracked yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Id</th>
              <th>Name</th>
              <th>Source status</th>
              <th>Changed in last 24h</th>
              <th>Last change</th>
              <th>Last polled</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {competitors.map((c) => (
              <tr key={c.id}>
                <td>
                  <Link to={`/competitors/${encodeURIComponent(c.id)}`}>{c.id}</Link>
                </td>
                <td>{c.title ?? '—'}</td>
                <td>{STATUS_LABEL[c.sourceStatus]}</td>
                <td>{c.changedInLast24h ? <strong>Changed</strong> : 'No'}</td>
                <td>{formatTime(c.lastChangeAt)}</td>
                <td>{formatTime(c.lastPolledAt)}</td>
                <td>
                  <button type="button" onClick={() => void onRemove(c.id)}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
