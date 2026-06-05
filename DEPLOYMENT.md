# Deployment — StoreLink MCP server

Ships the containerized MCP server into **Korral's GCP tenancy**, alongside the
Duvo agent. Honours the three hard constraints: StoreLink is not on the public
internet, no customer data leaves Korral's GCP, updates ship frequently.
Network topology lives in [`docs/architecture.md`](docs/architecture.md); this
doc is the how-to-ship.

## Where it runs

- **Target: Cloud Run service** in Korral's GCP project/region, **internal
  ingress only**, with a **Serverless VPC Access connector** so the container
  reaches the StoreLink host over private VPC IPs — never the public internet.
- **Why Cloud Run:** frequent updates → immutable revisions + one-command deploy
  + instant rollback, no cluster to run. Internal ingress keeps the service
  off the internet; the VPC connector gives the private route to StoreLink.
- **Alternative — GKE:** justified only if Korral already standardises on a
  shared GKE cluster (reuse its networking/IAM/runbooks). It carries cluster ops
  Cloud Run avoids; not worth it for a single pilot service. Cross-ref the
  network diagram in `architecture.md`.
- **Model:** Claude runs on **Vertex AI inside Korral's GCP** (in-region), so
  inference and customer data stay in the tenancy — nothing goes to
  `api.anthropic.com`.
  - ⚠️ **#1 day-1 confirmation:** that "Claude on Vertex (Google-operated
    regional endpoint, in Korral's project under their DPA)" satisfies Korral's
    definition of "no customer data leaves the tenancy." This **gates the runtime
    choice** — see `architecture.md` ("Vertex-in-GCP data residency").

## Transport

The server is **stdio today** (ideal for Claude Desktop / local). For in-GCP:

- **Recommended: co-locate as a stdio child process** of the Duvo agent — same
  container/pod, agent spawns `node dist/index.js` and speaks MCP over stdio.
- **Why:** zero network surface for the MCP link (nothing to firewall, no
  internal endpoint to auth), simplest deploy, and it matches the code as
  written. The only thing crossing the VPC is StoreLink REST + the audit POST.
- **Alternative — MCP Streamable HTTP on an internal-only endpoint:** needed only
  if the agent and server must scale or deploy independently. That adds an
  HTTP transport + auth on the MCP hop; defer until a concrete need appears.

## How it gets there

1. **Build** the image from this repo (build context = **repo root**; see the
   `Dockerfile` header).
2. **Push** to **Artifact Registry** in Korral's project/region, immutable
   tag = git SHA: `REGION-docker.pkg.dev/PROJECT/duvo/storelink-mcp:<sha>`.
3. **Deploy** that exact digest to the Cloud Run service (or update the agent
   pod that embeds it).

CI/CD outline: PR merge → CI builds + tests → builds image → pushes by SHA →
deploys to a staging revision → smoke test → promote to prod revision. Every
deploy is a new immutable revision; traffic is shifted, never mutated in place.

## Secrets

- Per-store keys in **GCP Secret Manager**, one secret per store:
  `korral-store-key-${storeId}`, **rotated weekly** by Korral IT (add new
  version, short overlap, disable old — see [`docs/secrets.md`](docs/secrets.md)).
- Loaded at runtime by the `SecretStore` / `GcpSecretManagerProvider` (always
  reads `…/versions/latest`); TTL + 401-reload pick up a rotation with no
  restart.
- Runtime **service account** gets **`roles/secretmanager.secretAccessor`** only
  (least privilege), scoped to the `korral-store-key-*` secrets.
- **Never bake a key into the image** — the `.dockerignore` drops `.env*`; keys
  resolve from Secret Manager at run time only.

## Who owns the pipeline

- **Recommended split: Duvo owns build/CI + the image; Korral owns the GCP
  project + the deploy.** Duvo produces a signed, SHA-tagged image and pushes to
  Korral's Artifact Registry; Korral grants Duvo a least-priv **deploy service
  account** (`run.developer` + `artifactregistry.writer`) and **approves
  releases** into prod.
- **Why:** Duvo iterates fast on the code it owns; Korral keeps control of its
  tenancy, secrets, and production gate — neither side is blocked on the other.
- **Alternative — Korral owns the whole pipeline:** maximal Korral control, but
  it bottlenecks the frequent updates the constraints demand and pushes
  app-build burden onto the data owner. Rejected for the pilot.

## The 11pm fix story

Command-level steps the on-call FDE follows: [`docs/runbook-fde.md`](docs/runbook-fde.md).
Ship fast **and** safely:

- **Immutable, versioned images** (tag = git SHA) → every deploy is a new Cloud
  Run revision; the last-good revision is still running and addressable.
- **Instant rollback:** `gcloud run services update-traffic <svc>
  --to-revisions <last-good>=100` flips traffic back in seconds — no rebuild.
- **On call:** the **Duvo FDE** (owns the code/image); Korral IT is paged only if
  the signal is a broken key rotation (`upstream_auth_failed`) or a private-route
  issue — both their domain.
- **Path:** read the FDE debug trace (STDERR → Cloud Logging: `trace_id`,
  upstream attempts, key **version**, `error_code` — see
  [`docs/observability.md`](docs/observability.md)) → fix → build SHA image →
  deploy as a new revision → **verify** on the trace/smoke test → if worse,
  **roll back traffic** to the last-good revision immediately.

## Day-1 confirmations with Korral IT

- [ ] **Vertex residency (gating):** does Claude-on-Vertex-in-GCP meet "no
      customer data leaves the tenancy"? (Confirm before committing the runtime.)
- [ ] **Private route to StoreLink:** the VPC/subnet + host for the Serverless
      VPC connector to reach StoreLink internally.
- [ ] **Secret Manager:** confirm the `korral-store-key-${storeId}` naming + grant
      `secretAccessor` to the runtime SA on those secrets.
- [ ] **Artifact Registry:** which project/region/repo to push to.
- [ ] **Egress policy** under limited networking: confirm the container may reach
      Vertex, Secret Manager, and the audit endpoint (and nothing else).
- [ ] **Deploy credentials:** who holds them — confirm the least-priv deploy SA
      for Duvo and the prod-release approval gate.
- [ ] **Audit endpoint:** the `KORRAL_AUDIT_URL` (internal) receiving endpoint for
      the buyer audit log (`docs/observability.md`), or use the STDERR fallback
      until it exists.
