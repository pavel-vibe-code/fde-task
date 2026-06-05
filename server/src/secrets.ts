// Secret loading + weekly key rotation for StoreLink (step 5).
//
// StoreLink authenticates every call with a per-store API key sent as the
// header X-Korral-Store-Key. Korral IT rotates these keys WEEKLY. The MCP
// server must (a) pick up a rotation WITHOUT a restart, and (b) fail safely +
// informatively for the two stories Korral IT judges:
//   - a key that rotates while a request is in flight (mid-flight 401), and
//   - a store for which no credential exists (never leak whether it exists).
//
// The credential never leaves this process: it is read here and attached to the
// outbound request by storelink.ts. It is never logged, never returned to the
// agent, never put in an error message. See docs/secrets.md + docs/observability.md.
//
// No external deps: node stdlib + global fetch only. Every external system
// (GCP Secret Manager) sits behind SecretProvider with a stub impl so the real
// client drops in later.

// --- canonical error classes (imported by storelink.ts; the local copies there
//     are deleted — see INTEGRATION NOTES) -------------------------------------

/**
 * No StoreLink key is provisioned for this store. Maps to the
 * `store_not_provisioned` error code. Non-transient: never retried.
 *
 * Security: the message carries ONLY the storeId the caller already supplied.
 * It must never reveal whether the store exists in StoreLink — "no key" and
 * "no such store" are indistinguishable to the agent by design (no enumeration).
 */
export class StoreNotProvisionedError extends Error {
  constructor(public readonly storeId: string) {
    super(`store_not_provisioned: ${storeId}`);
    this.name = "StoreNotProvisionedError";
  }
}

/**
 * StoreLink rejected the store key even after a reload (the mid-flight-rotation
 * recovery in withFreshKey already ran and still got a 401). Maps to
 * `upstream_auth_failed`. Loud on purpose: this is the signal to Korral IT that
 * rotation is broken (e.g. the new version was never enabled). Non-transient.
 */
export class UpstreamAuthError extends Error {
  constructor(public readonly storeId: string) {
    super(`upstream_auth_failed: ${storeId}`);
    this.name = "UpstreamAuthError";
  }
}

/**
 * Thrown by a request closure to signal an HTTP 401 from StoreLink (a rejected
 * key). It is transport-agnostic on purpose: storelink.ts's real call() raises
 * this when the upstream responds 401, and withFreshKey() catches it to drive
 * the reload-and-retry-once recovery. It never escapes withFreshKey.
 */
export class AuthRejectedError extends Error {
  constructor(public readonly storeId?: string) {
    super("auth_rejected");
    this.name = "AuthRejectedError";
  }
}

// --- provider interface + implementations ------------------------------------

export interface SecretProvider {
  /** Resolve the current store key, or null if none is provisioned. Never throws
   *  for a "missing" store — null is the safe, uniform "no credential" signal. */
  load(storeId: string): Promise<string | null>;
}

/**
 * Reads keys from KORRAL_STORE_KEYS, format "ST-014:key,ST-021:key" (matches the
 * current storelink.ts stub). Used for local dev and tests. Parsed once at
 * construction; reload() in SecretStore re-reads from the provider, so to pick
 * up a change here construct a fresh provider or set the env before start.
 */
export class EnvSecretProvider implements SecretProvider {
  private readonly keys: Map<string, string>;

  constructor(env: string | undefined = process.env.KORRAL_STORE_KEYS) {
    this.keys = new Map();
    if (env) {
      for (const pair of env.split(",")) {
        const idx = pair.indexOf(":");
        if (idx <= 0) continue;
        const id = pair.slice(0, idx).trim();
        const key = pair.slice(idx + 1).trim();
        if (id && key) this.keys.set(id, key);
      }
    }
  }

  load(storeId: string): Promise<string | null> {
    return Promise.resolve(this.keys.get(storeId) ?? null);
  }
}

/**
 * Production provider — STUBBED (no @google-cloud dependency yet). Documents the
 * prod mapping so the real client drops straight in:
 *
 *   - One secret per store, named `korral-store-key-${storeId}`
 *     (e.g. "korral-store-key-ST-014"), in Korral's GCP project, in-region.
 *   - ALWAYS read the latest ENABLED version:
 *       projects/${project}/secrets/${secretName}/versions/latest
 *     "latest" resolves to the highest enabled version. Weekly rotation = add a
 *     new version and enable it; the previous version stays enabled briefly so
 *     in-flight calls under the old key still pass, then is disabled/destroyed.
 *     (See docs/secrets.md "weekly rotation, zero downtime".)
 *   - A store with no secret (or only disabled versions) → return null, which
 *     SecretStore turns into StoreNotProvisionedError. NEVER surface the GCP
 *     NOT_FOUND/PERMISSION_DENIED distinction to the caller — both collapse to
 *     null so the agent can't enumerate stores.
 *
 * To make this real: `npm i @google-cloud/secret-manager`, construct a
 * SecretManagerServiceClient, and implement load() as accessSecretVersion on
 * `.../versions/latest`, mapping NOT_FOUND/FAILED_PRECONDITION/PERMISSION_DENIED
 * to null and rethrowing everything else (transient → upstream_unavailable).
 */
export class GcpSecretManagerProvider implements SecretProvider {
  constructor(
    private readonly project: string,
    private readonly prefix: string = "korral-store-key-",
  ) {}

  /** Full resource name of the latest enabled version for a store. */
  secretVersionName(storeId: string): string {
    return `projects/${this.project}/secrets/${this.prefix}${storeId}/versions/latest`;
  }

  load(_storeId: string): Promise<string | null> {
    // STUB: the real impl calls SecretManagerServiceClient.accessSecretVersion
    // on secretVersionName(storeId). Until wired, behave as "unprovisioned" so
    // the failure path is exercised rather than leaking a fake key.
    throw new Error(
      "GcpSecretManagerProvider is a stub — wire @google-cloud/secret-manager " +
        "(read versions/latest of " +
        this.prefix +
        "<storeId>) before using in prod.",
    );
  }
}

// --- the cache + recovery helper ---------------------------------------------

export interface SecretStoreOptions {
  /** Per-key cache lifetime in ms. After this, get() re-reads from the provider,
   *  so a weekly rotation is picked up with no restart. 0/undefined = no TTL
   *  (entries live until an explicit reload(), e.g. the 401 path). Default 1h. */
  ttlMs?: number;
  /** If set (> 0), proactively refresh every cached key on this interval so a
   *  rotation is picked up even for idle stores. Optional; off by default. The
   *  timer is unref()'d so it never holds the process open. */
  refreshIntervalMs?: number;
}

interface CacheEntry {
  key: string;
  loadedAt: number;
}

const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * Caches per-store keys with a TTL so weekly rotations are picked up without a
 * restart, and exposes reload() for the immediate post-401 refresh.
 */
export class SecretStore {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly provider: SecretProvider,
    options: SecretStoreOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? ONE_HOUR_MS;
    const interval = options.refreshIntervalMs ?? 0;
    if (interval > 0) {
      this.timer = setInterval(() => {
        void this.refreshAll();
      }, interval);
      // Don't keep the event loop alive just for the refresh timer.
      this.timer.unref?.();
    }
  }

  /**
   * Cached read. Returns a usable key or throws StoreNotProvisionedError if the
   * provider has none. A cache entry older than ttlMs is treated as stale and
   * re-read, so a rotation lands without a restart.
   */
  async get(storeId: string): Promise<string> {
    const hit = this.cache.get(storeId);
    if (hit && !this.isStale(hit)) return hit.key;
    return this.reload(storeId);
  }

  /**
   * Force-refresh from the provider, bypassing the cache. Used after a 401 (the
   * key may have just rotated). Throws StoreNotProvisionedError on null — and
   * evicts any stale cached key so a deprovisioned store fails closed.
   */
  async reload(storeId: string): Promise<string> {
    const key = await this.provider.load(storeId);
    if (key === null) {
      this.cache.delete(storeId);
      throw new StoreNotProvisionedError(storeId);
    }
    this.cache.set(storeId, { key, loadedAt: Date.now() });
    return key;
  }

  /** Whether this store currently has a (cached or loadable) key — used by the
   *  catalogue filter so unprovisioned stores aren't listed. Best-effort: relies
   *  on the cache, falling back to the provider. Never throws. */
  async has(storeId: string): Promise<boolean> {
    try {
      await this.get(storeId);
      return true;
    } catch {
      return false;
    }
  }

  /** Stop the background refresh timer (call on shutdown if one was started). */
  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private isStale(entry: CacheEntry): boolean {
    return this.ttlMs > 0 && Date.now() - entry.loadedAt >= this.ttlMs;
  }

  private async refreshAll(): Promise<void> {
    for (const storeId of [...this.cache.keys()]) {
      try {
        await this.reload(storeId);
      } catch {
        // A store that lost its key (deprovisioned) is evicted by reload(); a
        // transient provider error leaves the old entry in place until its TTL.
      }
    }
  }
}

/**
 * Run a single StoreLink request with mid-flight-rotation recovery (story (a)).
 *
 * doRequest receives the key to attach as X-Korral-Store-Key and must throw
 * AuthRejectedError on an upstream 401. Flow:
 *   1. get(storeId) → key (throws StoreNotProvisionedError if none — story (b)).
 *   2. run doRequest(key).
 *   3. on AuthRejectedError: reload(storeId) ONCE (the key may have just
 *      rotated), then retry doRequest with the fresh key.
 *   4. if it STILL throws AuthRejectedError → UpstreamAuthError (rotation is
 *      broken; loud signal to Korral IT).
 * Any other error (e.g. TransientError) propagates unchanged so storelink.ts's
 * outer retry/backoff loop handles it.
 *
 * Note: reload() in step 3 may itself throw StoreNotProvisionedError if the
 * store was deprovisioned between attempts — that propagates, which is correct
 * (fail closed, no enumeration leak).
 */
export async function withFreshKey<T>(
  storeId: string,
  store: SecretStore,
  doRequest: (key: string) => Promise<T>,
): Promise<T> {
  const key = await store.get(storeId);
  try {
    return await doRequest(key);
  } catch (err) {
    if (!(err instanceof AuthRejectedError)) throw err;
    const freshKey = await store.reload(storeId);
    try {
      return await doRequest(freshKey);
    } catch (retryErr) {
      if (retryErr instanceof AuthRejectedError) {
        throw new UpstreamAuthError(storeId);
      }
      throw retryErr;
    }
  }
}
