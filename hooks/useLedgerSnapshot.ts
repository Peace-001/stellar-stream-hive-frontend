"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchLatestLedgerSnapshot, type LedgerSnapshot } from "@/lib/stellar";

/** How often the shared ledger snapshot re-syncs from Soroban RPC. */
export const RESYNC_MS = 30_000;

export interface LedgerSnapshotState {
  /**
   * The latest ledger snapshot, or null until the first fetch resolves.
   * Contains both the ledger sequence number and the local timestamp it was
   * observed at, so callers can estimate the current ledger between re-syncs.
   */
  snapshot: LedgerSnapshot | null;
  /** True until the first fetch resolves (or while a simulated reference is absent). */
  isLoading: boolean;
  /** Error from the most recent fetch, if any. */
  error: Error | null;
  /** Timestamp (ms) of the last successful sync, or null if never synced. */
  lastSyncedAt: number | null;
}

export interface UseLedgerSnapshotOptions {
  /**
   * When provided, short-circuits network access entirely and uses this
   * snapshot as the reference (landing page demo). Accepts the same
   * `LedgerSnapshot` shape returned by `fetchLatestLedgerSnapshot`.
   */
  simulatedReference?: LedgerSnapshot | null;
  /**
   * When false, performs exactly one initial fetch (no interval) so that
   * completed/cancelled streams still get a real reference.
   * Defaults to true.
   */
  enabled?: boolean;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

// ---------------------------------------------------------------------------
// Module-level singleton: one in-flight fetch shared across all hook instances
// ---------------------------------------------------------------------------

type Subscriber = (snapshot: LedgerSnapshot | null, error: Error | null) => void;

/**
 * Module-level singleton state. All `useLedgerSnapshot` instances that need
 * real network data share one in-flight promise and one polling interval,
 * coalescing simultaneous reads so a page with N StreamCards costs exactly
 * one Soroban RPC call every RESYNC_MS rather than N.
 */
const shared = {
  /** Number of mounted hook instances that are actively polling. */
  refCount: 0,
  /** The single shared interval id while at least one poller is active. */
  intervalId: null as ReturnType<typeof setInterval> | null,
  /** In-flight promise for the current fetch (null when idle). */
  inFlight: null as Promise<void> | null,
  /** Registered callbacks that want to hear about the next result. */
  subscribers: new Set<Subscriber>(),
  /** Last successfully fetched snapshot, cached for immediate delivery to late subscribers. */
  lastSnapshot: null as LedgerSnapshot | null,
  /** Last fetch error, cleared on success. */
  lastError: null as Error | null,
  /** True while the very first fetch has never resolved. */
  initialLoading: true,
};

function notifyAll(snapshot: LedgerSnapshot | null, error: Error | null) {
  shared.subscribers.forEach((cb) => cb(snapshot, error));
}

function runFetch() {
  if (shared.inFlight) return shared.inFlight;

  shared.inFlight = fetchLatestLedgerSnapshot()
    .then((s) => {
      shared.lastSnapshot = s;
      shared.lastError = null;
      shared.initialLoading = false;
      notifyAll(shared.lastSnapshot, null);
    })
    .catch((err: unknown) => {
      shared.lastError = toError(err);
      shared.initialLoading = false;
      notifyAll(shared.lastSnapshot, shared.lastError);
    })
    .finally(() => {
      shared.inFlight = null;
    });

  return shared.inFlight;
}

function startPolling() {
  shared.refCount++;
  if (shared.refCount === 1) {
    // First subscriber: kick off the initial fetch and start the interval.
    void runFetch();
    shared.intervalId = setInterval(() => void runFetch(), RESYNC_MS);
  }
}

function stopPolling() {
  shared.refCount = Math.max(0, shared.refCount - 1);
  if (shared.refCount === 0 && shared.intervalId !== null) {
    clearInterval(shared.intervalId);
    shared.intervalId = null;
  }
}

// ---------------------------------------------------------------------------

/**
 * Shared ledger snapshot hook. All instances within the same JS module share
 * one in-flight fetch and one polling interval via a module-level singleton,
 * so N StreamCards on a page cost exactly one Soroban RPC call every
 * {@link RESYNC_MS}, not N — coalescing simultaneous metadata reads.
 *
 * In simulated mode (landing page demo) the fixed reference is used directly
 * and no network access occurs.
 */
export function useLedgerSnapshot(options: UseLedgerSnapshotOptions = {}): LedgerSnapshotState {
  const { simulatedReference, enabled = true } = options;

  const hasSimulated = simulatedReference !== undefined && simulatedReference !== null;

  const [snapshot, setSnapshot] = useState<LedgerSnapshot | null>(hasSimulated ? simulatedReference : null);
  const [isLoading, setIsLoading] = useState<boolean>(!hasSimulated);
  const [error, setError] = useState<Error | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(hasSimulated ? Date.now() : null);

  const mountedRef = useRef(true);

  // Subscriber that receives broadcast updates from the shared singleton.
  const handleUpdate = useCallback(
    (newSnapshot: LedgerSnapshot | null, fetchError: Error | null) => {
      if (!mountedRef.current) return;
      if (newSnapshot) {
        setSnapshot(newSnapshot);
        setLastSyncedAt(newSnapshot.timestampMs);
        setError(null);
      } else if (fetchError) {
        setError(fetchError);
      }
      setIsLoading(false);
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;

    // Simulated reference: no network access at all.
    if (hasSimulated) {
      setSnapshot(simulatedReference ?? null);
      setIsLoading(false);
      setError(null);
      setLastSyncedAt(simulatedReference?.timestampMs ?? Date.now());
      return () => {
        mountedRef.current = false;
      };
    }

    // Subscribe to broadcast updates.
    shared.subscribers.add(handleUpdate);

    // Deliver the already-resolved snapshot immediately so late-mounting
    // components (e.g. a stream that renders after the first fetch completes)
    // don't flash a spurious loading state.
    if (shared.lastSnapshot) {
      setSnapshot(shared.lastSnapshot);
      setLastSyncedAt(shared.lastSnapshot.timestampMs);
      setError(null);
      setIsLoading(false);
    } else if (!shared.initialLoading) {
      // Initial fetch completed but produced an error; surface it.
      setError(shared.lastError);
      setIsLoading(false);
    }

    // Always perform at least one fetch (even when disabled) so completed or
    // cancelled streams get a real reference rather than a fabricated zero.
    // The polling loop also emits to this subscriber, so a one-shot fetch for
    // the disabled case is handled by joining the shared singleton fetch.
    if (enabled) {
      startPolling();
    } else {
      // Disabled: trigger a one-shot fetch only when no data is available yet.
      if (!shared.lastSnapshot && !shared.inFlight) {
        void runFetch();
      }
    }

    return () => {
      mountedRef.current = false;
      shared.subscribers.delete(handleUpdate);
      if (enabled) stopPolling();
    };
  }, [hasSimulated, simulatedReference, enabled, handleUpdate]);

  return { snapshot, isLoading, error, lastSyncedAt };
}

export default useLedgerSnapshot;
