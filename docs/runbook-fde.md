# FDE Runbook — fix & deploy the StoreLink MCP server

Direct instructions for the **on-call Duvo FDE**. The mechanism and ownership are in
[`DEPLOYMENT.md`](../DEPLOYMENT.md); this is the **what-do-I-type** version.

Golden rule: **every change ships as a new immutable image (tag = git SHA) and a new
Cloud Run revision. Never edit a running container. Rollback is a traffic flip, not a
rebuild.**

---

## TL;DR — prod is broken at 11pm

1. **Mitigate first:** flip traffic back to the last-good revision (seconds) → step 3.
2. **Then fix calmly:** diagnose from the trace → fix → build SHA image → deploy as a
   no-traffic canary → smoke → shift traffic → steps 4–7.
3. **New revision worse?** Flip back again instantly → step 8.

---

## 0. Set your context once

```bash
export PROJECT=korral-prod              # Korral's GCP project
export REGION=europe-west1              # Korral's region
export SERVICE=storelink-mcp            # Cloud Run service running the server (or the agent that embeds it)
export REPO=duvo                        # Artifact Registry repo
export IMG="$REGION-docker.pkg.dev/$PROJECT/$REPO/storelink-mcp"
```

## 1. Triage — is this yours or Korral IT's?

Read the `error_code` on the failing span (step 2). Decide before you touch code:

| `error_code` / signal | Owner | Action |
|---|---|---|
| `upstream_auth_failed` | **Korral IT** | A key rotation is broken (new version never enabled). Page IT — not a code fix. |
| `upstream_unavailable` (persistent) / private-route errors | **Korral IT** | StoreLink down or VPC route broken. Page IT. |
| `store_not_provisioned` for a store that *should* work | **Korral IT** | Missing/denied secret. IT provisions it or grants `secretAccessor`. |
| `internal_error`, wrong numbers, bad tool behaviour | **Duvo FDE (you)** | Code fix — continue below. |

## 2. Find the failing trace (Cloud Logging)

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND jsonPayload.kind="tool_call" AND jsonPayload.outcome="error"' \
  --project "$PROJECT" --limit 20 --freshness=2h --format json
```

Read: `trace_id`, `tool`, `store_id`, `error_code`, `upstream[].attempts`, `key_fingerprint`
(correlate a rotation). The buyer's audit event carries the **same `trace_id`**, so you can
tie "what the buyer saw" to "what broke." Note the `store_id` + `sku` to reproduce.

## 3. If prod is broken — roll back FIRST

```bash
gcloud run revisions list --service "$SERVICE" --region "$REGION" --project "$PROJECT"
gcloud run services update-traffic "$SERVICE" --region "$REGION" --project "$PROJECT" \
  --to-revisions <LAST_GOOD_REVISION>=100
```

Seconds, no rebuild. Incident mitigated — now fix without the clock on you.

## 4. Reproduce + fix locally

```bash
cd server && npm install
KORRAL_STORE_KEYS="ST-014:dev,ST-021:dev" npm run dev   # stdio server on stub data
```

Drive it from your MCP client (Claude Desktop / Claude Code — see `server/README.md`) using
the **same `store_id` / `sku` from the trace**. Reproduce, then fix the code.

## 5. Verify locally

```bash
npm run build          # tsc must be clean
# re-run your repro through the MCP client; confirm the trace error_code is gone
```

## 6. Ship the fix

```bash
git checkout -b fix/<short-desc>
git commit -am "fix: <what + why>"
SHA=$(git rev-parse --short HEAD)               # the immutable image tag

# build in-tenancy (no local Docker needed) and push by SHA
gcloud builds submit --project "$PROJECT" --region "$REGION" --tag "$IMG:$SHA" .

# deploy a NEW revision with NO traffic yet, on its own test URL
gcloud run deploy "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --image "$IMG:$SHA" --no-traffic --tag fix
```

## 7. Smoke the canary, then shift traffic

```bash
# hit the `fix`-tagged revision (internal URL) and confirm the fix on its trace, then:
gcloud run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" --to-latest
# or gradual:  --to-tags fix=10   (then 50, then 100)
```

## 8. New revision worse? Roll back

Same as step 3 — flip traffic to the last-good revision instantly, then diagnose again.

## 9. After it's stable

- Open the PR for `fix/<...>`; link the `trace_id` and the incident.
- If Korral IT's domain (rotation / route / secret), file it with them, referencing the `error_code`.
- Recurring class (e.g. a transient that should have retried)? Note it for a follow-up.

---

## Do NOT

- **Hotfix in place / SSH into a running container.** Every change is a new SHA image + revision.
- **Put secrets in `.env`, the image, or a commit.** Keys resolve from Secret Manager at runtime (`docs/secrets.md`); `.dockerignore` drops `.env*`.
- **Deploy a non-SHA tag** (`:latest`, `:hotfix`). Traceability and rollback depend on immutable SHA tags.

Cross-refs: [`DEPLOYMENT.md`](../DEPLOYMENT.md) · [`docs/observability.md`](observability.md) · [`docs/secrets.md`](secrets.md) · [`docs/architecture.md`](architecture.md)
