export const formatTime = (iso: string | null): string =>
  iso === null ? '—' : new Date(iso).toLocaleString();
