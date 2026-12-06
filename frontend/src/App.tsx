import { useEffect, useState } from 'react';
import type { HealthResponse } from '@competitor-pulse/contract';
import { getHealth } from './api.ts';

type State =
  { kind: 'loading' } | { kind: 'ok'; health: HealthResponse } | { kind: 'error'; message: string };

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    getHealth()
      .then((health) => setState({ kind: 'ok', health }))
      .catch((error: unknown) =>
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        }),
      );
  }, []);

  return (
    <main>
      <h1>CompetitorPulse</h1>
      {state.kind === 'loading' && <p>Checking the backend…</p>}
      {state.kind === 'ok' && (
        <p>
          Backend: {state.health.status}, database: {state.health.database}
        </p>
      )}
      {state.kind === 'error' && <p role="alert">Backend unavailable: {state.message}</p>}
    </main>
  );
}
