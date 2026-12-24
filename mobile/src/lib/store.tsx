import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, StyleSheet, Text, View } from "react-native";
import { configureServer, emptyCalendar, emptyRows, fetchCalendar, fetchRows, type CalendarSource, type Rows } from "./api";
import { createRefreshGate } from "./refresh-gate";
import { loadConnection, saveConnection, type Connection } from "./settings";
import { cacheKey, parseSnapshot, serializeSnapshot } from "./snapshot";
import { clearSnapshotText, readSnapshotText, writeSnapshotText } from "./snapshot-file";
import { colors, font, radius, space } from "./theme";
import { telemetry } from "./telemetry";

type Store = {
  connection: Connection | null;
  ready: boolean;
  rows: Rows;
  calendar: CalendarSource;
  loading: boolean;
  syncing: boolean;
  offline: boolean;
  freshness: "empty" | "cached" | "live";
  error: string | null;
  actionError: string | null;
  loadedAt: string | null;
  refresh: () => Promise<void>;
  run: (change: () => Promise<unknown>, done?: string) => Promise<boolean>;
  connect: (connection: Connection | null) => Promise<void>;
  notify: (text: string) => void;
};

const StoreContext = createContext<Store | null>(null);

const message = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

// same cadence as the web app: quick while Google or Gmail work is in flight, otherwise every 15 seconds
const quickPollMs = 1_000;
const pollMs = 15_000;
// imported calendars change slowly; the web reads them once a minute too
const calendarPollMs = 60_000;

export function StoreProvider({ children }: { children: ReactNode }) {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [ready, setReady] = useState(false);
  const [rows, setRows] = useState<Rows>(emptyRows);
  const [calendar, setCalendar] = useState<CalendarSource>(emptyCalendar);
  const calendarReadAt = useRef(0);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [offline, setOffline] = useState(false);
  const [freshness, setFreshness] = useState<"empty" | "cached" | "live">("empty");
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentConnection = useRef<Connection | null>(null);
  const connectionGeneration = useRef(0);
  const requestGeneration = useRef(0);
  const changingConnection = useRef(false);
  const startupRead = useRef<Promise<void> | null>(null);
  const freshnessRef = useRef(freshness);
  const rowsRef = useRef(rows);
  const calendarRef = useRef(calendar);
  const gate = useRef(createRefreshGate());
  rowsRef.current = rows;
  calendarRef.current = calendar;

  const notify = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 3000);
  }, []);

  const loadOnce = useCallback(async (quiet: boolean) => {
    if (!currentConnection.current || changingConnection.current) return;
    const connectionAtStart = connectionGeneration.current;
    const requestAtStart = ++requestGeneration.current;
    const key = cacheKey(currentConnection.current);
    const isCurrent = () => connectionAtStart === connectionGeneration.current &&
      requestAtStart === requestGeneration.current;
    if (!quiet) setLoading(true);
    setSyncing(true);
    try {
      const calendarDue = !quiet || Date.now() - calendarReadAt.current >= calendarPollMs;
      const [nextRows, nextCalendar] = await Promise.all([fetchRows(), calendarDue ? fetchCalendar(calendarRef.current) : null]);
      if (!isCurrent()) return;
      const savedAt = new Date().toISOString();
      const nextCalendarValue = nextCalendar ?? calendarRef.current;
      const rowsChanged = nextRows !== rowsRef.current;
      const calendarChanged = nextCalendar !== null && nextCalendar !== calendarRef.current;
      if (nextCalendar) calendarReadAt.current = Date.now();
      if (calendarChanged && nextCalendar) {
        calendarRef.current = nextCalendar;
        setCalendar(nextCalendar);
      }
      if (rowsChanged) {
        rowsRef.current = nextRows;
        setRows(nextRows);
      }
      if (rowsChanged || calendarChanged || freshnessRef.current !== "live") {
        setLoadedAt(savedAt);
        setError(null);
        setOffline(false);
        freshnessRef.current = "live";
        setFreshness("live");
        void writeSnapshotText(serializeSnapshot({ cacheKey: key, savedAt, rows: nextRows, calendar: nextCalendarValue })).catch(() => undefined);
      } else {
        setError(null);
        setOffline(false);
      }
    } catch (cause) {
      if (isCurrent()) {
        setError(message(cause, "Could not reach Fox Focus"));
        setOffline(true);
        if (freshnessRef.current !== "empty") {
          freshnessRef.current = "cached";
          setFreshness("cached");
        }
        telemetry.emit({ kind: "error", name: "request_failed" }, "workspace");
      }
    } finally {
      if (isCurrent()) setLoading(false);
      setSyncing(false);
    }
  }, []);

  const load = useCallback((quiet = false) => gate.current.run(() => loadOnce(quiet)), [loadOnce]);

  useEffect(() => {
    let cancelled = false;
    telemetry.emit({ kind: "count", name: "app_open" }, "app");
    startupRead.current = loadConnection().then(async saved => {
      if (cancelled) return;
      configureServer(saved);
      currentConnection.current = saved;
      setConnection(saved);
      if (!saved) {
        setReady(true);
        return;
      }
      const cached = parseSnapshot(await readSnapshotText() ?? "", cacheKey(saved));
      if (cancelled) return;
      if (cached) {
        calendarRef.current = cached.calendar;
        freshnessRef.current = "cached";
        setRows(cached.rows);
        setCalendar(cached.calendar);
        setLoadedAt(cached.savedAt);
        setFreshness("cached");
        setOffline(false);
        setReady(true);
      }
      void load(Boolean(cached)).finally(() => { if (!cancelled) setReady(true); });
    }).catch(cause => {
      if (!cancelled) {
        setError(message(cause, "Could not read saved connection"));
        setReady(true);
      }
    });
    return () => { cancelled = true; connectionGeneration.current++; };
  }, [load]);

  const inFlight = rows.actions.some(action => action.state === "queued" || action.state === "running") ||
    rows.jobs.some(job => job.state === "queued" || job.state === "working");

  useEffect(() => {
    if (!connection) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (disposed) return;
      timer = setTimeout(() => {
        if (AppState.currentState === "active") void load(true).finally(schedule);
        else schedule();
      }, inFlight ? quickPollMs : pollMs);
    };
    schedule();
    const subscription = AppState.addEventListener("change", state => { if (state === "active") void load(true); });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      subscription.remove();
    };
  }, [connection, inFlight, load]);

  const refresh = useCallback(async () => {
    if (connection) await load();
  }, [connection, load]);

  const run = useCallback(async (change: () => Promise<unknown>, done?: string) => {
    setActionError(null);
    const connectionAtStart = connectionGeneration.current;
    try {
      if (changingConnection.current || !currentConnection.current) throw new Error("Connect to Fox Focus in Settings");
      await change();
      if (connectionAtStart !== connectionGeneration.current) return false;
      if (done) notify(done);
      await load(true);
      return true;
    } catch (cause) {
      if (connectionAtStart !== connectionGeneration.current) return false;
      setActionError(message(cause, "That didn't go through"));
      void load(true);
      return false;
    }
  }, [load, notify]);

  const connect = useCallback(async (next: Connection | null) => {
    if (startupRead.current) await startupRead.current;
    if (changingConnection.current) throw new Error("Connection change already in progress");
    changingConnection.current = true;
    connectionGeneration.current++;
    setLoading(false);
    let restoreRows = false;
    try {
      if (next) {
        // test before saving so a typo doesn't replace a working login
        configureServer(next);
        await fetchRows();
      }
      await saveConnection(next);
      await clearSnapshotText();
      configureServer(next);
      currentConnection.current = next;
      setConnection(next);
      setRows(emptyRows);
      setCalendar(emptyCalendar);
      calendarRef.current = emptyCalendar;
      calendarReadAt.current = 0;
      freshnessRef.current = "empty";
      setFreshness("empty");
      setOffline(false);
      setLoadedAt(null);
      setError(null);
      setActionError(null);
    } catch (cause) {
      configureServer(currentConnection.current);
      restoreRows = currentConnection.current !== null;
      throw cause;
    } finally {
      changingConnection.current = false;
      if (restoreRows) void load();
    }
    if (next) await load();
  }, [load]);

  const value = useMemo<Store>(() => ({
    connection, ready, rows, calendar, loading, syncing, offline, freshness, error, actionError, loadedAt, refresh, run, connect, notify,
  }), [connection, ready, rows, calendar, loading, syncing, offline, freshness, error, actionError, loadedAt, refresh, run, connect, notify]);

  return (
    <StoreContext.Provider value={value}>
      {children}
      {notice ? (
        <View pointerEvents="none" style={styles.notice} accessibilityLiveRegion="polite">
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      ) : null}
    </StoreContext.Provider>
  );
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore needs a StoreProvider");
  return store;
}

const styles = StyleSheet.create({
  notice: {
    position: "absolute",
    left: space.lg,
    right: space.lg,
    bottom: 96,
    backgroundColor: colors.panelMuted,
    borderColor: colors.line,
    borderWidth: 1,
    borderRadius: radius,
    paddingVertical: space.sm,
    paddingHorizontal: space.md,
  },
  noticeText: { color: colors.strong, fontSize: font.small },
});
