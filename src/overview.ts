import { useCallback, useEffect, useRef, useState } from 'react';
import { isOverview, type Overview, type Provider } from './integration-model.ts';

// the Today view needs these on first paint, so they live apart from the lazily loaded drawer
export type OverviewState = {
  overview: Overview | null;
  loading: boolean;
  failed: boolean;
  refresh: () => Promise<void>;
};

export function providerLabel(provider: Provider): string {
  return { google: 'Google', microsoft: 'Microsoft', todoist: 'Todoist', linear: 'Linear' }[provider];
}

export function useOverview(open: boolean): OverviewState {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const refreshInFlight = useRef<Promise<void> | null>(null);
  const etagRef = useRef<string | null>(null);
  const refresh = useCallback(() => {
    if (refreshInFlight.current) return refreshInFlight.current;
    setLoading(true);
    const pending = (async () => {
      try {
        const headers = etagRef.current ? { 'If-None-Match': etagRef.current } : undefined;
        const response = await fetch('/api/v1/integrations', headers ? { headers } : undefined);
        if (response.status === 304) {
          setFailed(false);
          return;
        }
        const value: unknown = await response.json();
        if (!response.ok || !isOverview(value)) throw new Error('Invalid integrations response');
        const nextEtag = response.headers.get('ETag');
        if (nextEtag) etagRef.current = nextEtag;
        setOverview(value);
        setFailed(false);
      } catch {
        setFailed(true);
      } finally {
        setLoading(false);
      }
    })();
    refreshInFlight.current = pending;
    void pending.finally(() => {
      if (refreshInFlight.current === pending) refreshInFlight.current = null;
    });
    return pending;
  }, []);
  useEffect(() => {
    if (!open) return;
    void refresh();
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const interval = window.setInterval(refreshWhenVisible, 60_000);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshWhenVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshWhenVisible);
    };
  }, [open, refresh]);
  return { overview, loading, failed, refresh };
}
