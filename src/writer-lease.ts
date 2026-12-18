import { randomUUID } from "node:crypto";

export const DEFAULT_WRITER_LEASE_TTL_MS = 60_000;
export const MIN_WRITER_LEASE_TTL_MS = 1_000;
export const MAX_WRITER_LEASE_TTL_MS = 300_000;
export const DEFAULT_WRITER_LEASE_WAIT_MS = 30_000;
export const MAX_WRITER_LEASE_WAIT_MS = 120_000;

export interface WriterLeaseAcquireOptions {
  owner?: string;
  ttlMs?: number;
  waitMs?: number;
  signal?: AbortSignal;
}

export type WriterLeaseAcquireResult =
  | {
      acquired: true;
      token: string;
      owner: string;
      expires_at: number;
    }
  | {
      acquired: false;
      aborted: boolean;
      holder_owner: string | null;
      expires_at: number | null;
    };

export interface WriterLeaseRenewResult {
  ok: true;
  token: string;
  owner: string;
  expires_at: number;
}

export interface WriterLeaseStatus {
  held: boolean;
  owner: string | null;
  expires_at: number | null;
  waiters: number;
}

interface ActiveLease {
  token: string;
  owner: string;
  ttlMs: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

interface LeaseWaiter {
  owner: string;
  ttlMs: number;
  signal?: AbortSignal;
  settled: boolean;
  grant: (lease: { token: string; owner: string; expiresAt: number }) => void;
  cancel: (aborted: boolean, holderOwner: string | null, expiresAt: number | null) => void;
}

function clampMs(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Single-user server-side exclusive Writer Lease manager.
 *
 * Guarantees that at most ONE background memory writer executes its full
 * `memory_search -> reasoning -> create/update/delete` transaction at a time,
 * eliminating cross-session read-modify-write and phantom-create races while
 * keeping read-only readers (Bootstrap, Recall, Read Watcher) 100% non-blocking.
 */
export class WriterLeaseManager {
  private readonly minTtlMs: number;
  private active: ActiveLease | null = null;
  private readonly waiters: LeaseWaiter[] = [];
  private disposed = false;

  constructor(options?: { minTtlMs?: number }) {
    this.minTtlMs = clampMs(
      options?.minTtlMs,
      MIN_WRITER_LEASE_TTL_MS,
      10,
      MAX_WRITER_LEASE_TTL_MS,
    );
  }

  private reapIfExpired(now: number = Date.now()): void {
    if (this.active && this.active.expiresAt <= now) {
      clearTimeout(this.active.timer);
      this.active = null;
      this.dispatchNextWaiter();
    }
  }

  private grantInternal(owner: string, ttlMs: number): ActiveLease {
    const token = `lease_${randomUUID().replaceAll("-", "")}`;
    const expiresAt = Date.now() + ttlMs;
    const timer = setTimeout(() => {
      if (this.active?.token === token) {
        this.active = null;
        this.dispatchNextWaiter();
      }
    }, ttlMs);
    timer.unref?.();

    const lease: ActiveLease = { token, owner, ttlMs, expiresAt, timer };
    this.active = lease;
    return lease;
  }

  private dispatchNextWaiter(): void {
    if (this.disposed || this.active !== null) return;
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.settled || next.signal?.aborted) continue;
      const lease = this.grantInternal(next.owner, next.ttlMs);
      next.grant({ token: lease.token, owner: lease.owner, expiresAt: lease.expiresAt });
      return;
    }
  }

  acquire(options: WriterLeaseAcquireOptions = {}): Promise<WriterLeaseAcquireResult> {
    if (this.disposed) {
      return Promise.resolve({
        acquired: false,
        aborted: true,
        holder_owner: null,
        expires_at: null,
      });
    }

    const owner =
      typeof options.owner === "string" && options.owner.trim().length > 0
        ? options.owner.trim()
        : "anonymous";
    const ttlMs = clampMs(
      options.ttlMs,
      DEFAULT_WRITER_LEASE_TTL_MS,
      this.minTtlMs,
      MAX_WRITER_LEASE_TTL_MS,
    );
    const waitMs = clampMs(
      options.waitMs,
      DEFAULT_WRITER_LEASE_WAIT_MS,
      0,
      MAX_WRITER_LEASE_WAIT_MS,
    );

    this.reapIfExpired();

    if (options.signal?.aborted) {
      return Promise.resolve({
        acquired: false,
        aborted: true,
        holder_owner: this.active?.owner ?? null,
        expires_at: this.active?.expiresAt ?? null,
      });
    }

    if (this.active === null) {
      const lease = this.grantInternal(owner, ttlMs);
      return Promise.resolve({
        acquired: true,
        token: lease.token,
        owner: lease.owner,
        expires_at: lease.expiresAt,
      });
    }

    if (waitMs <= 0) {
      return Promise.resolve({
        acquired: false,
        aborted: false,
        holder_owner: this.active.owner,
        expires_at: this.active.expiresAt,
      });
    }

    return new Promise<WriterLeaseAcquireResult>((resolve) => {
      let waitTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        if (waitTimer !== null) {
          clearTimeout(waitTimer);
          waitTimer = null;
        }
        options.signal?.removeEventListener("abort", onAbort);
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
      };

      const waiter: LeaseWaiter = {
        owner,
        ttlMs,
        signal: options.signal,
        settled: false,
        grant: (lease) => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup();
          resolve({
            acquired: true,
            token: lease.token,
            owner: lease.owner,
            expires_at: lease.expiresAt,
          });
        },
        cancel: (aborted, holderOwner, expiresAt) => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup();
          resolve({
            acquired: false,
            aborted,
            holder_owner: holderOwner,
            expires_at: expiresAt,
          });
        },
      };

      const onAbort = (): void => {
        waiter.cancel(true, this.active?.owner ?? null, this.active?.expiresAt ?? null);
      };

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      waitTimer = setTimeout(() => {
        this.reapIfExpired();
        waiter.cancel(false, this.active?.owner ?? null, this.active?.expiresAt ?? null);
      }, waitMs);
      waitTimer.unref?.();

      this.waiters.push(waiter);
    });
  }

  isValid(token: string): boolean {
    this.reapIfExpired();
    return this.active !== null && this.active.token === token;
  }

  renew(token: string, ttlMs?: number): WriterLeaseRenewResult | null {
    this.reapIfExpired();
    if (!this.active || this.active.token !== token) {
      return null;
    }
    const nextTtl =
      ttlMs !== undefined
        ? clampMs(ttlMs, this.active.ttlMs, this.minTtlMs, MAX_WRITER_LEASE_TTL_MS)
        : this.active.ttlMs;
    clearTimeout(this.active.timer);
    const expiresAt = Date.now() + nextTtl;
    const activeToken = this.active.token;
    const timer = setTimeout(() => {
      if (this.active?.token === activeToken) {
        this.active = null;
        this.dispatchNextWaiter();
      }
    }, nextTtl);
    timer.unref?.();

    this.active.ttlMs = nextTtl;
    this.active.expiresAt = expiresAt;
    this.active.timer = timer;

    return {
      ok: true,
      token: this.active.token,
      owner: this.active.owner,
      expires_at: this.active.expiresAt,
    };
  }

  release(token: string): boolean {
    this.reapIfExpired();
    if (!this.active || this.active.token !== token) {
      return false;
    }
    clearTimeout(this.active.timer);
    this.active = null;
    this.dispatchNextWaiter();
    return true;
  }

  status(): WriterLeaseStatus {
    this.reapIfExpired();
    return {
      held: this.active !== null,
      owner: this.active?.owner ?? null,
      expires_at: this.active?.expiresAt ?? null,
      waiters: this.waiters.length,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active = null;
    }
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const w of pending) {
      w.cancel(true, null, null);
    }
  }
}
