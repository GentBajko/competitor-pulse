import { CompetitorListView } from './CompetitorListView.tsx';
import { TimelineView } from './TimelineView.tsx';
import { usePath } from './navigation.ts';

export function App() {
  const path = usePath();
  const match = /^\/competitors\/([^/]+)\/?$/.exec(path);
  if (match?.[1]) return <TimelineView id={decodeURIComponent(match[1])} />;
  return <CompetitorListView />;
}
