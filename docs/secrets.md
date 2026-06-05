# Secret loading & weekly key rotation (step 5)

StoreLink authenticates every call with a **per-store** API key, sent as the
header `X-Korral-Store-Key`. Korral IT **rotates these keys weekly**. The MCP
server must pick up a rotation **without a restart**, and fail **safely and
informatively** for the two stories Korral IT judges: a key that rotates
mid-flight, and a store with no credential.

The key never leaves the server process: it is read from the secret backend,
attached to the outbound request, and is **never** logged, returned to the
agent, or placed in an error message. The agent never sees, sends, or rotates a
credential (architecture.md, "what we deliberately do not expose").

Implementation: [`server/src/secrets.ts`](../server/src/secrets.ts).

---

## Design

```
storelink.ts  ──get/reload──▶  SecretStore (cache + TTL)  ──load──▶  SecretProvider
   (call())                                                            ├─ EnvSecretProvider  (dev/test)
   withFreshKey()                                                      └─ GcpSecretManagerProvider (prod, stub)
```

- **`SecretProvider`** — `load(storeId): Promise<string | null>`. The single
  seam over the secret backend. `null` is the uniform "no credential" signal;
  the provider never throws for a missing store (see security note).
- **`EnvSecretProvider`** — parses `KORRAL_STORE_KEYS="ST-014:key,ST-021:key"`
  (matches the existing stub). Local dev and tests.
- **`GcpSecretManagerProvider`** — production, **stubbed** (no `@google-cloud`
  dependency yet). Documents the prod mapping and is structured so the real
  client drops in (see "weekly rotation" below). Until wired it throws, so the
  failure path is exercised rather than a fake key leaking through.
- **`SecretStore`** — caches keys per store with a TTL, exposes `get` / `reload`,
  and optionally refreshes on an interval. This is where zero-downtime rotation
  lives.
- **`withFreshKey(storeId, store, doRequest)`** — the reusable mid-flight-401
  recovery helper that slots into `storelink.ts`'s private `call()`.

Error classes are **defined and exported here** as the canonical copies:
`StoreNotProvisionedError` (carries `storeId`), `UpstreamAuthError` (carries
`storeId`), and `AuthRejectedError` (internal 401 signal, never escapes
`withFreshKey`). `storelink.ts` imports these and deletes its local copies.

---

## Weekly rotation, zero downtime

Two mechanisms combine so a weekly rotation needs **no restart and drops no
request**:

**1. Secret Manager versioning (the backend).** Each store is one secret named
`korral-store-key-${storeId}` (e.g. `korral-store-key-ST-014`). The provider
**always reads the latest *enabled* version** — resource name
`.../secrets/korral-store-key-ST-014/versions/latest`. Rotation is:

1. Korral IT adds a **new version** with the new key and enables it →
   `latest` now resolves to it.
2. The **previous version stays enabled** for a short overlap window, so any
   request already issued with the old key still passes upstream.
3. After the overlap, the old version is disabled/destroyed.

This overlap is what makes a mid-flight rotation recoverable rather than a hard
failure.

**2. Cache TTL + optional periodic refresh (the server).** `SecretStore` caches
each key with a `ttlMs` (default 1h). A read past the TTL is treated as stale and
re-loaded from the provider, so a new weekly version is picked up automatically —
worst case `ttlMs` after IT rotates. For idle stores, an optional
`refreshIntervalMs` proactively reloads every cached key (timer is `unref()`'d so
it never holds the process open). And `reload()` gives an **immediate** refresh
on the 401 path below, so the server doesn't even wait for the TTL when it sees a
rejected key.

> Tuning: set `ttlMs` well below the rotation period (e.g. 1h vs 1 week) so a
> rotation is normally absorbed by a routine stale-read, and the 401 path is the
> rare belt-and-braces case for a request caught exactly at the cutover.

---

## Failure story (a): key rotates mid-flight → 401 → reload once → retry once

Korral IT rotates `ST-014`'s key at the instant a request is in flight; the
server still holds the old key and StoreLink answers `401`.

`withFreshKey(storeId, store, doRequest)` handles it; `doRequest` throws
`AuthRejectedError` on an upstream 401:

1. `store.get("ST-014")` → current (possibly stale) key.
2. `doRequest(key)` → StoreLink returns **401** → `AuthRejectedError`.
3. Catch it → `store.reload("ST-014")` — **force-refresh once**, bypassing the
   cache. The just-enabled new version is fetched and re-cached.
4. `doRequest(freshKey)` — **retry once** with the fresh key.
5. **Success** → the agent never sees the rotation; this is the "transparent,
   retry-once" case in decision-policy.md.
6. **Still 401** → throw **`UpstreamAuthError`** → mapped to
   `upstream_auth_failed`. Loud: the new version isn't valid → **rotation is
   broken**, and Korral IT must look.

This is one silent reload+retry, distinct from `call()`'s 3-attempt
backoff loop for `TransientError` (network/5xx/429). A 401 is **not** treated as
transient — exactly one reload, then fail loud. Any non-401 error from
`doRequest` propagates unchanged so the outer backoff loop owns it.

**What Korral IT sees**
- Success: nothing on the agent surface. FDE trace shows one event with
  `retry: key_reload`, the **key version** before and after, and that the retry
  succeeded.
- Still failing: `{ "error": "upstream_auth_failed", "store_id": "ST-014",
  "message": "..." }`, `isError: true`. Buyer hears a plain "couldn't reach the
  store" line; the FDE trace names `upstream_auth_failed` + the rejected key
  version — the actionable "rotation is broken" signal.

## Failure story (b): store with no credential → store_not_provisioned

The agent asks about a store the server holds no key for (never provisioned, or
deprovisioned).

1. `withFreshKey` → `store.get(storeId)` → `provider.load(storeId)` returns
   `null`.
2. `SecretStore` evicts any stale cached entry and throws
   **`StoreNotProvisionedError(storeId)`**.
3. Mapped to `store_not_provisioned`; `doRequest` is **never called** — no
   upstream call without a key.

Fail safe **and** informative — but the message says only "no key for that
store; Korral IT must provision one," carrying **only the `storeId` the caller
already supplied**. It **never reveals whether the store exists**: a non-existent
store and a real-but-unprovisioned store return the **identical** error, so the
agent can't enumerate Korral's store list. In the prod provider, GCP
`NOT_FOUND` / `PERMISSION_DENIED` / all-disabled-versions **all collapse to
`null`** for the same reason.

If a store is deprovisioned mid-session, `reload()` (story (a) step 3, or a TTL
refresh) returns `null`, evicts the cached key, and raises
`StoreNotProvisionedError` — the server **fails closed**, never serving a stale
key.

---

## What Korral IT sees on each failure (summary)

| Story | Agent-surface error | `isError` | FDE trace (debug) |
|---|---|---|---|
| (a) rotation, reload+retry works | *(none — transparent)* | — | one `key_reload` retry event + key version before/after |
| (a) reload+retry still 401 | `upstream_auth_failed` (+ `store_id`) | yes | `upstream_auth_failed`, rejected key version → **rotation broken** |
| (b) no credential | `store_not_provisioned` (+ `store_id`) | yes | `store_not_provisioned`; never logs existence either way |

Failure shape (README error contract):
`{ "error": "<code>", "store_id": "<id?>", "message": "<plain text>" }`.

---

## Security note — keys are never logged

The store key is read, attached as `X-Korral-Store-Key`, and discarded. It is
**never** logged, returned to the agent, or placed in an error message
(`StoreNotProvisionedError` / `UpstreamAuthError` carry only the `storeId`).
Traces reference a key by **version** (e.g. which Secret Manager version was
used / rejected), never by value — enough to debug a broken rotation without
ever exposing the secret. The credential stays inside Korral's GCP tenancy and
never reaches `api.anthropic.com` (architecture.md, Vertex data-residency). See
[`docs/observability.md`](observability.md) for the FDE-trace vs buyer-audit
split that these events feed; this doc owns the rule that **no logging path may
emit a key value**.
