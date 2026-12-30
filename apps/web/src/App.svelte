<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    formatLaunchpadHash,
    MAX_IMAGE_BYTES,
    MAX_MANIFEST_BYTES,
    NOIDIUM_NFTS_URL,
    PARANO1D_PROTOCOL_VERSION,
    parseLaunchpadHash,
    type HealthResponse,
    type StudioProject,
  } from "@pylon-launchpad/shared";
  import type { SdkInfo } from "parano1d-prover-wasm";
  import DropDetailView from "./components/DropDetailView.svelte";
  import DropsView from "./components/DropsView.svelte";
  import GenerateView from "./components/GenerateView.svelte";
  import LaunchView from "./components/LaunchView.svelte";
  import StudioView from "./components/StudioView.svelte";
  import { fetchHealth } from "./lib/api";
  import type { GeneratedAssetPack } from "./lib/generator";
  import { disposeProverWorker, getProverInfo } from "./lib/prover";
  import {
    createDefaultStudioProject,
    type StudioLayerVisibility,
  } from "./lib/studio";

  type StageId = "studio" | "generate" | "launch" | "drops";

  interface StageDef {
    id: StageId;
    index: string;
    label: string;
  }

  const MAX_IMAGE_MIB = (MAX_IMAGE_BYTES / (1024 * 1024)).toFixed(0);
  const MAX_MANIFEST_FORMATTED = MAX_MANIFEST_BYTES.toLocaleString("en-US");
  const MINT_BATCH_LIMIT = "128";

  const stages: StageDef[] = [
    { id: "studio", index: "1", label: "Studio" },
    { id: "generate", index: "2", label: "Generate" },
    { id: "launch", index: "3", label: "Launch" },
    { id: "drops", index: "4", label: "Drops" },
  ];

  let activeStage = $state<StageId>("studio");
  let selectedDropCollectionId = $state<string | null>(null);
  let tabElements: Partial<Record<StageId, HTMLButtonElement | null>> = {};

  // Shared Studio project state hoisted for Phases 2 (Generate) and 3 (Launch).
  const initialProject = createDefaultStudioProject("freehand", 512);
  const initialVisibility: StudioLayerVisibility = {};
  const initialActiveVariants: Record<string, string | null> = {};
  for (const cat of initialProject.categories) {
    initialVisibility[cat.id] = true;
    initialActiveVariants[cat.id] = cat.variants[0]?.id ?? null;
  }

  let project = $state<StudioProject>(initialProject);
  let traitVisibility = $state<StudioLayerVisibility>(initialVisibility);
  let activeVariantByCategory = $state<Record<string, string | null>>(initialActiveVariants);
  let pngBytesByVariantId = $state<Record<string, Uint8Array>>({});
  let assetPack = $state<GeneratedAssetPack | null>(null);

  type HealthState =
    | { status: "loading" }
    | { status: "ready"; data: HealthResponse }
    | { status: "error"; message: string };

  let health = $state<HealthState>({ status: "loading" });

  type ProverState =
    | { status: "idle" }
    | { status: "probing" }
    | { status: "ready"; info: SdkInfo; elapsedMs: number }
    | { status: "error"; message: string };

  let prover = $state<ProverState>({ status: "idle" });

  let healthPill = $derived.by(() => {
    if (health.status === "loading") {
      return { cls: "pill", label: "Checking server…" };
    }
    if (health.status === "error") {
      return { cls: "pill pill-err", label: "Server offline" };
    }
    const { pylonConfigured, mediaConfigured } = health.data;
    if (pylonConfigured && mediaConfigured) {
      return { cls: "pill pill-ok", label: "All services ready" };
    }
    return { cls: "pill pill-warn", label: "API online · Setup needed" };
  });

  async function loadHealth(): Promise<void> {
    health = { status: "loading" };
    try {
      const data = await fetchHealth();
      health = { status: "ready", data };
    } catch (err: unknown) {
      health = {
        status: "error",
        message: err instanceof Error ? err.message : "Unable to reach /api/health",
      };
    }
  }

  async function handleProbeProver(): Promise<void> {
    prover = { status: "probing" };
    const started = performance.now();
    try {
      const info = await getProverInfo();
      const elapsedMs = Math.round(performance.now() - started);
      prover = { status: "ready", info, elapsedMs };
    } catch (err: unknown) {
      prover = {
        status: "error",
        message: err instanceof Error ? err.message : "Failed to initialize WASM prover worker",
      };
    }
  }

  function handleDisposeProver(): void {
    disposeProverWorker();
    prover = { status: "idle" };
  }

  function applyHashRoute(hash: string): void {
    const parsed = parseLaunchpadHash(hash);
    activeStage = parsed.stage;
    selectedDropCollectionId = parsed.stage === "drops" ? (parsed.collectionId ?? null) : null;
  }

  function updateHash(stage: StageId, collectionId: string | null = null): void {
    const nextHash = formatLaunchpadHash(
      stage === "drops" && collectionId ? { stage: "drops", collectionId } : { stage },
    );
    if (typeof window !== "undefined" && window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }

  function selectStage(stageId: StageId, focusTab = false, collectionId: string | null = null): void {
    activeStage = stageId;
    selectedDropCollectionId = stageId === "drops" ? collectionId : null;
    updateHash(stageId, selectedDropCollectionId);
    if (focusTab) {
      tabElements[stageId]?.focus();
    }
  }

  function selectDrop(collectionId: string): void {
    selectStage("drops", false, collectionId.toLowerCase());
  }

  function handleTabKeydown(event: KeyboardEvent, index: number): void {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % stages.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + stages.length) % stages.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = stages.length - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      const target = stages[nextIndex];
      if (target) {
        selectStage(target.id, true);
      }
    }
  }

  onMount(() => {
    if (typeof window !== "undefined" && window.location.hash) {
      applyHashRoute(window.location.hash);
    }
    const onHashChange = () => applyHashRoute(window.location.hash);
    window.addEventListener("hashchange", onHashChange);
    void loadHealth();
    return () => {
      window.removeEventListener("hashchange", onHashChange);
    };
  });

  onDestroy(() => {
    disposeProverWorker();
  });
</script>

<div class="shell">
  <header class="topbar">
    <div class="brand-group">
      <div class="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" width="28" height="28" fill="none">
          <rect width="32" height="32" rx="7" fill="#171c24" stroke="#2f3948" stroke-width="1" />
          <path d="M16 5.5L25.5 24.5H20.9L16 14.4L11.1 24.5H6.5L16 5.5Z" fill="#f59e0b" />
          <rect x="13.5" y="20.5" width="5" height="4" rx="1" fill="#edf1f7" />
        </svg>
      </div>
      <div class="brand-copy">
        <h1 class="brand-title">Pylon NFT Launchpad</h1>
        <span class="pill pill-accent mono">parano1d v{PARANO1D_PROTOCOL_VERSION}</span>
      </div>
    </div>

    <div class="topbar-status">
      <span class={healthPill.cls} role="status" aria-live="polite">
        <span class="status-dot" aria-hidden="true"></span>
        {healthPill.label}
      </span>
      <button
        type="button"
        class="btn btn-ghost refresh-btn"
        onclick={loadHealth}
        disabled={health.status === "loading"}
      >
        Refresh
      </button>
    </div>
  </header>

  <main class="content">
    <section class="intro" aria-label="Launchpad overview">
      <p class="intro-eyebrow mono">CREATOR WORKBENCH · CLIENT-SIDE ZK PROVING</p>
      <p class="intro-text">
        Build native Parano1d v{PARANO1D_PROTOCOL_VERSION} NFT collections from layered artwork to
        verified on-chain mint batches. Secrets remain strictly inside your browser Web Worker;
        API credentials stay strictly on the server.
      </p>
    </section>

    <div class="tabs-shell">
      <div class="tablist" role="tablist" aria-label="Launchpad workflow stages">
        {#each stages as stage, index (stage.id)}
          <button
            type="button"
            role="tab"
            id={`tab-${stage.id}`}
            class="tab-btn"
            aria-selected={activeStage === stage.id}
            tabindex={activeStage === stage.id ? 0 : -1}
            bind:this={tabElements[stage.id]}
            onclick={() => selectStage(stage.id)}
            onkeydown={(e) => handleTabKeydown(e, index)}
          >
            <span class="tab-index mono">{stage.index}</span>
            <span class="tab-sep" aria-hidden="true">·</span>
            <span>{stage.label}</span>
          </button>
        {/each}
      </div>

      {#each stages as stage (stage.id)}
        <div
          role="tabpanel"
          id={`panel-${stage.id}`}
          aria-labelledby={`tab-${stage.id}`}
          hidden={activeStage !== stage.id}
          tabindex={activeStage === stage.id ? 0 : -1}
        >
          {#if stage.id === "studio"}
            <StudioView
              bind:project
              bind:traitVisibility
              bind:activeVariantByCategory
              bind:pngBytesByVariantId
            />
          {:else if stage.id === "generate"}
            <GenerateView
              bind:project
              {pngBytesByVariantId}
              bind:assetPack
              onProceedToLaunch={() => selectStage("launch", true)}
            />
          {:else if stage.id === "launch"}
            <LaunchView
              {assetPack}
              onGoToGenerate={() => selectStage("generate", true)}
              onRestoreAssetPack={(restored) => {
                assetPack = restored;
              }}
            />
          {:else if selectedDropCollectionId}
            {#key selectedDropCollectionId}
              <DropDetailView
                collectionId={selectedDropCollectionId}
                active={activeStage === "drops"}
                onBack={() => selectStage("drops", false, null)}
              />
            {/key}
          {:else}
            <DropsView
              active={activeStage === "drops"}
              dropsConfigured={health.status === "ready" ? health.data.dropsConfigured : undefined}
              onSelectDrop={selectDrop}
            />
          {/if}
        </div>
      {/each}
    </div>

    <section class="diagnostics-grid" aria-label="Environment readiness">
      <article class="diag-card">
        <div class="diag-head">
          <div>
            <h2 class="diag-title">Server Health</h2>
            <p class="diag-sub mono">GET /api/health</p>
          </div>
          {#if health.status === "ready"}
            <span class="pill pill-ok">200 OK</span>
          {:else if health.status === "loading"}
            <span class="pill">Checking</span>
          {:else}
            <span class="pill pill-err">Unavailable</span>
          {/if}
        </div>

        {#if health.status === "loading"}
          <p class="diag-note">Querying launchpad server readiness flags…</p>
        {:else if health.status === "error"}
          <div class="diag-alert" role="alert">
            <span class="diag-alert-title">Could not reach the launchpad proxy</span>
            <p class="diag-alert-body">{health.message}</p>
            <p class="diag-hint">
              Start the backend server on port <span class="mono">3001</span> (<span class="mono"
                >pnpm dev</span
              >) and click Refresh.
            </p>
          </div>
        {:else}
          <dl class="kv-list">
            <div class="kv-row">
              <dt>Service</dt>
              <dd class="mono">{health.data.service}</dd>
            </div>
            <div class="kv-row">
              <dt>Protocol</dt>
              <dd class="mono">v{health.data.protocolVersion}</dd>
            </div>
            <div class="kv-row">
              <dt>Pylon RPC proxy</dt>
              <dd class={health.data.pylonConfigured ? "state-ok" : "state-warn"}>
                {health.data.pylonConfigured ? "Configured" : "Not configured"}
              </dd>
            </div>
            <div class="kv-row">
              <dt>parano1d-media</dt>
              <dd class={health.data.mediaConfigured ? "state-ok" : "state-warn"}>
                {health.data.mediaConfigured ? "Configured" : "Not configured"}
              </dd>
            </div>
            {#if health.data.mediaOrigin}
              <div class="kv-row">
                <dt>Media origin</dt>
                <dd class="mono">{health.data.mediaOrigin}</dd>
              </div>
            {/if}
          </dl>
        {/if}
      </article>

      <article class="diag-card">
        <div class="diag-head">
          <div>
            <h2 class="diag-title">Client WASM Prover</h2>
            <p class="diag-sub mono">parano1d-prover-wasm · Web Worker</p>
          </div>
          {#if prover.status === "ready"}
            <span class="pill pill-ok mono">{prover.elapsedMs} ms</span>
          {:else if prover.status === "probing"}
            <span class="pill pill-warn">Loading</span>
          {:else if prover.status === "error"}
            <span class="pill pill-err">Error</span>
          {:else}
            <span class="pill">Lazy · Idle</span>
          {/if}
        </div>

        {#if prover.status === "idle"}
          <p class="diag-note">
            The prover module stays unloaded until requested. Probe initializes the ES module Web
            Worker and reads runtime protocol metadata without touching any key.
          </p>
        {:else if prover.status === "probing"}
          <p class="diag-note">Initializing Web Worker and loading WASM binary…</p>
        {:else if prover.status === "error"}
          <div class="diag-alert" role="alert">
            <span class="diag-alert-title">Prover initialization failed</span>
            <p class="diag-alert-body">{prover.message}</p>
          </div>
        {:else}
          <dl class="kv-list">
            <div class="kv-row">
              <dt>SDK crate</dt>
              <dd class="mono">v{prover.info.crate_version}</dd>
            </div>
            <div class="kv-row">
              <dt>protocol_version</dt>
              <dd class="mono">{prover.info.protocol_version}</dd>
            </div>
            <div class="kv-row">
              <dt>owner_authorization_version</dt>
              <dd class="mono">v{prover.info.owner_authorization_version}</dd>
            </div>
            <div class="kv-row">
              <dt>Runtime</dt>
              <dd class="mono">
                simd128: {prover.info.simd128 ? "on" : "off"} · threads: {prover.info.threads}
              </dd>
            </div>
            <div class="kv-row">
              <dt>Upstream commit</dt>
              <dd class="mono" title={prover.info.upstream_commit}>
                {prover.info.upstream_commit.slice(0, 12)}
              </dd>
            </div>
          </dl>
        {/if}

        <div class="diag-actions">
          <button
            type="button"
            class="btn btn-primary"
            onclick={handleProbeProver}
            disabled={prover.status === "probing"}
          >
            {prover.status === "ready" ? "Re-probe WASM Prover" : "Probe WASM Prover"}
          </button>
          {#if prover.status === "ready" || prover.status === "error"}
            <button type="button" class="btn btn-ghost" onclick={handleDisposeProver}>
              Dispose Worker
            </button>
          {/if}
        </div>
      </article>
    </section>

    <section class="limits-strip" aria-label="Verified protocol limits">
      <div class="limit-item">
        <span class="limit-label">Max PNG</span>
        <span class="limit-value mono">{MAX_IMAGE_MIB} MiB</span>
      </div>
      <div class="limit-item">
        <span class="limit-label">Max Manifest</span>
        <span class="limit-value mono">{MAX_MANIFEST_FORMATTED} B</span>
      </div>
      <div class="limit-item">
        <span class="limit-label">mint_nfts Batch</span>
        <span class="limit-value mono">{MINT_BATCH_LIMIT} max</span>
      </div>
      <div class="limit-item">
        <span class="limit-label">Proving Mode</span>
        <span class="limit-value">Client-only Worker</span>
      </div>
      <div class="limit-item">
        <span class="limit-label">Explorer</span>
        <a
          class="limit-link"
          href={NOIDIUM_NFTS_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          noidium.com/#/nfts
        </a>
      </div>
    </section>
  </main>

  <footer class="footer">
    <span>Pylon NFT Launchpad · Parano1d v{PARANO1D_PROTOCOL_VERSION}</span>
    <span class="mono">No secrets stored in browser</span>
  </footer>
</div>

<style>
  .shell {
    max-width: 1240px;
    margin: 0 auto;
    padding: 0 1.25rem 2.5rem;
    min-height: 100svh;
    display: flex;
    flex-direction: column;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 1.1rem 0;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }

  .brand-group {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
  }

  .brand-mark {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }

  .brand-copy {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .brand-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 650;
    letter-spacing: -0.02em;
    color: var(--text);
  }

  .topbar-status {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
  }

  .refresh-btn {
    min-height: 1.95rem;
    padding: 0 0.7rem;
    font-size: 0.8rem;
  }

  .content {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1.35rem;
    padding-top: 1.65rem;
  }

  .intro {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    max-width: 72ch;
  }

  .intro-eyebrow {
    margin: 0;
    font-size: 0.72rem;
    letter-spacing: 0.08em;
    color: var(--accent-strong);
  }

  .intro-text {
    margin: 0;
    color: var(--text-muted);
    font-size: 0.95rem;
    line-height: 1.55;
  }

  .tabs-shell {
    display: flex;
    flex-direction: column;
    gap: 0.95rem;
  }

  .tablist {
    display: flex;
    align-items: stretch;
    gap: 0.25rem;
    overflow-x: auto;
    border-bottom: 1px solid var(--border);
    scroll-snap-type: inline proximity;
  }

  .tab-btn {
    position: relative;
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.75rem 1.05rem;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font-size: 0.9rem;
    font-weight: 500;
    letter-spacing: -0.01em;
    cursor: pointer;
    scroll-snap-align: start;
    white-space: nowrap;
    transition: color 140ms ease;
  }

  .tab-btn:hover {
    color: var(--text);
  }

  .tab-btn[aria-selected="true"] {
    color: var(--text);
  }

  .tab-btn[aria-selected="true"]::after {
    content: "";
    position: absolute;
    inset: auto 0 0;
    border-block-end: 2px solid var(--accent);
  }

  .tab-index {
    font-size: 0.78rem;
    color: var(--text-subtle);
  }

  .tab-btn[aria-selected="true"] .tab-index {
    color: var(--accent-strong);
  }

  .tab-sep {
    color: var(--border-strong);
  }

  .diagnostics-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  .diag-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.95rem;
  }

  .diag-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .diag-title {
    margin: 0;
    font-size: 0.98rem;
    font-weight: 600;
    letter-spacing: -0.015em;
  }

  .diag-sub {
    margin: 0.15rem 0 0;
    font-size: 0.75rem;
    color: var(--text-subtle);
  }

  .diag-note {
    margin: 0;
    font-size: 0.86rem;
    line-height: 1.5;
    color: var(--text-muted);
  }

  .diag-alert {
    background: var(--err-dim);
    border: 1px solid var(--err-border);
    border-radius: var(--radius-sm);
    padding: 0.75rem 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .diag-alert-title {
    font-size: 0.84rem;
    font-weight: 600;
    color: #fca5a5;
  }

  .diag-alert-body {
    margin: 0;
    font-size: 0.8rem;
    color: #fecaca;
    word-break: break-word;
  }

  .diag-hint {
    margin: 0.15rem 0 0;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .kv-list {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .kv-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 1rem;
    padding-bottom: 0.45rem;
    border-bottom: 1px solid var(--border);
    font-size: 0.84rem;
  }

  .kv-row:last-child {
    border-bottom: 0;
    padding-bottom: 0;
  }

  .kv-row dt {
    color: var(--text-muted);
    flex: none;
  }

  .kv-row dd {
    margin: 0;
    color: var(--text);
    text-align: right;
    word-break: break-all;
  }

  .state-ok {
    color: #4ade80;
    font-weight: 500;
  }

  .state-warn {
    color: var(--accent-strong);
    font-weight: 500;
  }

  .diag-actions {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
    margin-top: auto;
    padding-top: 0.25rem;
  }

  .limits-strip {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 0.75rem;
    padding: 0.9rem 1.1rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
  }

  .limit-item {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }

  .limit-label {
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-subtle);
  }

  .limit-value {
    font-size: 0.84rem;
    font-weight: 550;
    color: var(--text);
  }

  .limit-link {
    font-size: 0.84rem;
    font-weight: 550;
    color: var(--accent-strong);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .footer {
    margin-top: 1.75rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    font-size: 0.78rem;
    color: var(--text-subtle);
  }

  @media (max-width: 860px) {
    .diagnostics-grid {
      grid-template-columns: 1fr;
    }

    .limits-strip {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 560px) {
    .tablist {
      flex-wrap: wrap;
      overflow-x: visible;
      gap: 0.15rem;
    }

    .tab-btn {
      padding: 0.6rem 0.7rem;
      font-size: 0.84rem;
    }
  }
</style>
