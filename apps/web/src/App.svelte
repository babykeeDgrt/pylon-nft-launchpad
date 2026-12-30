<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    formatLaunchpadHash,
    NOIDIUM_NFTS_URL,
    parseLaunchpadHash,
    type StudioProject,
  } from "@pylon-launchpad/shared";
  import DropDetailView from "./components/DropDetailView.svelte";
  import DropsView from "./components/DropsView.svelte";
  import GenerateView from "./components/GenerateView.svelte";
  import LaunchView from "./components/LaunchView.svelte";
  import StudioView from "./components/StudioView.svelte";
  import WalletDrawer from "./components/WalletDrawer.svelte";
  import { fetchHealth } from "./lib/api";
  import type { GeneratedAssetPack } from "./lib/generator";
  import { disposeProverWorker } from "./lib/prover";
  import { walletStore } from "./lib/wallet";
  import {
    clearStudioDraft,
    createDefaultStudioProject,
    loadStudioDraft,
    saveStudioDraft,
    type StudioLayerVisibility,
  } from "./lib/studio";

  type StageId = "drops" | "studio" | "generate" | "launch";
  type CreatorStageId = "studio" | "generate" | "launch";

  interface CreatorStepDef {
    id: CreatorStageId;
    index: string;
    label: string;
  }

  const creatorSteps: CreatorStepDef[] = [
    { id: "studio", index: "1", label: "Studio" },
    { id: "generate", index: "2", label: "Generate" },
    { id: "launch", index: "3", label: "Launch" },
  ];

  let activeStage = $state<StageId>("drops");
  let selectedDropCollectionId = $state<string | null>(null);
  let dropsConfigured = $state<boolean | undefined>(undefined);
  let healthProbed = $state(false);
  let logoFailed = $state(false);
  let stepElements: Partial<Record<CreatorStageId, HTMLButtonElement | null>> = {};

  // Shared Studio project state hoisted for Generate and Launch workflows.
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

  const initialUpdatedAt = initialProject.updatedAt;
  const STUDIO_SAVE_DEBOUNCE_MS = 300;
  let hydrated = $state(false);
  let studioHydrationVersion = $state(0);
  let suppressNextAutoSave = false;
  let userClearedDuringLoad = false;
  let hasPendingSave = false;
  let saveTimer: number | null = null;
  let writeGeneration = 0;
  let writeChain: Promise<void> = Promise.resolve();

  function clearSaveTimer(): void {
    if (saveTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function snapshotStudioDraft() {
    return {
      project,
      traitVisibility,
      activeVariantByCategory,
      pngBytesByVariantId,
    };
  }

  function enqueueSave(): void {
    const gen = writeGeneration;
    const payload = snapshotStudioDraft();
    writeChain = writeChain.then(async () => {
      if (gen !== writeGeneration) return;
      try {
        await saveStudioDraft(payload);
      } catch {
        // Ignore storage errors silently.
      }
    });
  }

  function flushPendingSave(): void {
    if (!hydrated || !hasPendingSave) return;
    clearSaveTimer();
    hasPendingSave = false;
    enqueueSave();
  }

  function scheduleAutoSave(): void {
    hasPendingSave = true;
    clearSaveTimer();
    if (typeof window === "undefined") {
      hasPendingSave = false;
      enqueueSave();
      return;
    }
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      if (!hydrated || !hasPendingSave) return;
      hasPendingSave = false;
      enqueueSave();
    }, STUDIO_SAVE_DEBOUNCE_MS);
  }

  function handleClearStudioDraft(): void {
    userClearedDuringLoad = true;
    writeGeneration += 1;
    clearSaveTimer();
    hasPendingSave = false;
    suppressNextAutoSave = true;
    const gen = writeGeneration;
    writeChain = writeChain.then(async () => {
      if (gen !== writeGeneration) return;
      try {
        await clearStudioDraft();
      } catch {
        // Ignore storage errors silently.
      }
    });
  }

  async function hydrateStudioDraft(): Promise<void> {
    try {
      const draft = await loadStudioDraft();
      if (draft && !userClearedDuringLoad && project.updatedAt === initialUpdatedAt) {
        suppressNextAutoSave = true;
        project = draft.project;
        traitVisibility = draft.traitVisibility;
        activeVariantByCategory = draft.activeVariantByCategory;
        pngBytesByVariantId = draft.pngBytesByVariantId;
        studioHydrationVersion += 1;
      }
    } catch {
      // Ignore storage errors silently.
    } finally {
      if (!userClearedDuringLoad && project.updatedAt === initialUpdatedAt) {
        suppressNextAutoSave = true;
      }
      hydrated = true;
    }
  }

  $effect(() => {
    // Explicitly track all Studio draft fields that should trigger persistence.
    void project.updatedAt;
    void project.config.name;
    void project.config.mode;
    void project.config.canvasWidth;
    void project.config.canvasHeight;
    for (const cat of project.categories) {
      void cat.id;
      void cat.zIndex;
      void traitVisibility[cat.id];
      void activeVariantByCategory[cat.id];
      for (const variant of cat.variants) {
        void variant.id;
        void variant.name;
        void variant.dataUrl.length;
        void pngBytesByVariantId[variant.id];
      }
    }
    for (const key of Object.keys(pngBytesByVariantId)) {
      void pngBytesByVariantId[key];
    }

    if (!hydrated) return;
    if (suppressNextAutoSave) {
      suppressNextAutoSave = false;
      return;
    }
    scheduleAutoSave();
  });

  let isCreateWorkflow = $derived(activeStage !== "drops");
  let activeCreatorIndex = $derived(
    creatorSteps.findIndex((step) => step.id === activeStage),
  );

  async function probeDropsFlagSilently(): Promise<void> {
    try {
      const data = await fetchHealth();
      dropsConfigured = data.dropsConfigured;
    } catch {
      dropsConfigured = undefined;
    } finally {
      healthProbed = true;
    }
  }

  function applyHashRoute(hash: string): void {
    const parsed = parseLaunchpadHash(hash);
    activeStage = parsed.stage;
    selectedDropCollectionId =
      parsed.stage === "drops" ? (parsed.collectionId ?? null) : null;
  }

  function updateHash(stage: StageId, collectionId: string | null = null): void {
    const nextHash = formatLaunchpadHash(
      stage === "drops" && collectionId
        ? { stage: "drops", collectionId }
        : { stage },
    );
    if (typeof window !== "undefined" && window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }

  function selectStage(
    stageId: StageId,
    focusTab = false,
    collectionId: string | null = null,
  ): void {
    activeStage = stageId;
    selectedDropCollectionId = stageId === "drops" ? collectionId : null;
    updateHash(stageId, selectedDropCollectionId);
    if (focusTab && stageId !== "drops") {
      stepElements[stageId]?.focus();
    }
  }

  function selectDrop(collectionId: string): void {
    selectStage("drops", false, collectionId.toLowerCase());
  }

  function handleStepKeydown(event: KeyboardEvent, index: number): void {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % creatorSteps.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + creatorSteps.length) % creatorSteps.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = creatorSteps.length - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      const target = creatorSteps[nextIndex];
      if (target) {
        selectStage(target.id, true);
      }
    }
  }

  onMount(() => {
    applyHashRoute(typeof window !== "undefined" ? window.location.hash : "");
    const onHashChange = () => applyHashRoute(window.location.hash);
    const onPageHide = () => flushPendingSave();
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushPendingSave();
      }
    };
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    void probeDropsFlagSilently();
    void hydrateStudioDraft();
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearSaveTimer();
    };
  });

  onDestroy(() => {
    clearSaveTimer();
    disposeProverWorker();
  });
</script>

<div class="shell">
  <header class="topbar">
    <a
      class="brand-link"
      href="#/drops"
      onclick={(event) => {
        event.preventDefault();
        selectStage("drops", false, null);
      }}
    >
      <span class="brand-mark" aria-hidden="true">
        {#if !logoFailed}
          <img
            src="/logo.png"
            alt=""
            width="34"
            height="34"
            class="brand-logo-img"
            onerror={() => {
              logoFailed = true;
            }}
          />
        {:else}
          <svg viewBox="0 0 32 32" width="34" height="34" fill="none">
            <rect
              x="1"
              y="1"
              width="30"
              height="30"
              rx="8"
              fill="#FACC15"
              stroke="#18181B"
              stroke-width="2"
            />
            <path
              d="M16 6L25 24H20.6L16 14.4L11.4 24H7L16 6Z"
              fill="#FF5A5F"
              stroke="#18181B"
              stroke-width="1.5"
              stroke-linejoin="round"
            />
            <rect
              x="13.5"
              y="20.5"
              width="5"
              height="4"
              rx="1"
              fill="#FFFFFF"
              stroke="#18181B"
              stroke-width="1.2"
            />
          </svg>
        {/if}
      </span>
      <span class="brand-title">Pylon Launchpad</span>
    </a>

    <nav class="topbar-nav" aria-label="Primary navigation">
      <a
        href="#/drops"
        class={["nav-link", { "nav-link-active": activeStage === "drops" }]}
        aria-current={activeStage === "drops" ? "page" : undefined}
        onclick={(event) => {
          event.preventDefault();
          selectStage("drops", false, null);
        }}
      >
        Drops
      </a>

      <a
        href="#/studio"
        class="btn btn-primary create-cta"
        aria-current={isCreateWorkflow ? "page" : undefined}
        onclick={(event) => {
          event.preventDefault();
          selectStage("studio");
        }}
      >
        + Create
      </a>

      <button
        type="button"
        class={["btn wallet-nav-btn", { "wallet-nav-unlocked": walletStore.unlocked }]}
        data-testid="wallet-nav-btn"
        aria-haspopup="dialog"
        aria-expanded={walletStore.open}
        onclick={() => walletStore.openWallet()}
      >
        {#if walletStore.unlocked}
          <span class="wallet-dot" aria-hidden="true"></span>
          <span class="mono">{walletStore.shortAddress}</span>
        {:else}
          Wallet
        {/if}
      </button>

      <a
        class="nav-external"
        href={NOIDIUM_NFTS_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        Noidium <span aria-hidden="true">↗</span>
      </a>
    </nav>
  </header>

  <main class="content">
    {#if isCreateWorkflow}
      <nav class="stepper-shell" aria-label="Creator workflow steps">
        <div class="stepper" role="tablist" aria-label="Create collection steps">
          {#each creatorSteps as step, index (step.id)}
            {#if index > 0}
              <span class="step-arrow" aria-hidden="true">→</span>
            {/if}
            <button
              type="button"
              role="tab"
              id={`tab-${step.id}`}
              class={[
                "step-btn",
                {
                  "step-btn-active": activeStage === step.id,
                  "step-btn-done": activeCreatorIndex > index,
                },
              ]}
              aria-selected={activeStage === step.id}
              tabindex={activeStage === step.id ? 0 : -1}
              bind:this={stepElements[step.id]}
              onclick={() => selectStage(step.id)}
              onkeydown={(e) => handleStepKeydown(e, index)}
            >
              <span class="step-num mono">{step.index}.</span>
              <span>{step.label}</span>
            </button>
          {/each}
        </div>
      </nav>
    {/if}

    <div
      role="tabpanel"
      id="panel-studio"
      aria-labelledby="tab-studio"
      hidden={activeStage !== "studio"}
    >
      <StudioView
        bind:project
        bind:traitVisibility
        bind:activeVariantByCategory
        bind:pngBytesByVariantId
        hydrationVersion={studioHydrationVersion}
        onClearProject={handleClearStudioDraft}
      />
    </div>

    <div
      role="tabpanel"
      id="panel-generate"
      aria-labelledby="tab-generate"
      hidden={activeStage !== "generate"}
    >
      <GenerateView
        bind:project
        {pngBytesByVariantId}
        bind:assetPack
        onProceedToLaunch={() => selectStage("launch", true)}
      />
    </div>

    <div
      role="tabpanel"
      id="panel-launch"
      aria-labelledby="tab-launch"
      hidden={activeStage !== "launch"}
    >
      <LaunchView
        {assetPack}
        onGoToGenerate={() => selectStage("generate", true)}
        onRestoreAssetPack={(restored) => {
          assetPack = restored;
        }}
      />
    </div>

    <div
      role="region"
      id="panel-drops"
      aria-label="Drops directory"
      hidden={activeStage !== "drops"}
    >
      {#if selectedDropCollectionId}
        {#key selectedDropCollectionId}
          <DropDetailView
            collectionId={selectedDropCollectionId}
            active={activeStage === "drops"}
            onBack={() => selectStage("drops", false, null)}
          />
        {/key}
      {:else}
        <DropsView
          active={healthProbed && activeStage === "drops"}
          {dropsConfigured}
          onSelectDrop={selectDrop}
        />
      {/if}
    </div>
  </main>

  <footer class="footer">
    <span class="footer-brand">Pylon Launchpad</span>
    <span class="footer-note">Built on Parano1d</span>
  </footer>
</div>

<WalletDrawer />

<style>
  .shell {
    max-width: 1280px;
    margin: 0 auto;
    padding: 0 1.25rem 2rem;
    min-height: 100svh;
    display: flex;
    flex-direction: column;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.85rem 0;
    border-bottom: 2px solid var(--border);
    flex-wrap: wrap;
  }

  .brand-link {
    display: inline-flex;
    align-items: center;
    gap: 0.65rem;
    color: var(--text);
    text-decoration: none;
    min-width: 0;
  }

  .brand-link:hover {
    text-decoration: none;
  }

  .brand-mark {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: 9px;
    overflow: hidden;
    flex: none;
    box-shadow: var(--shadow-sm);
  }

  .brand-logo-img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .brand-title {
    font-size: 1.15rem;
    font-weight: 800;
    letter-spacing: -0.025em;
    color: var(--text);
    white-space: nowrap;
  }

  .topbar-nav {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .nav-link {
    display: inline-flex;
    align-items: center;
    min-height: 2.35rem;
    padding: 0 0.85rem;
    border-radius: var(--radius-sm);
    border: 2px solid transparent;
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-muted);
    text-decoration: none;
    transition:
      background-color 120ms ease,
      color 120ms ease,
      border-color 120ms ease;
  }

  .nav-link:hover {
    color: var(--text);
    background: var(--surface-warm);
    text-decoration: none;
  }

  .nav-link-active {
    background: var(--sky-dim);
    border-color: var(--ink);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }

  .create-cta {
    text-decoration: none;
    min-height: 2.35rem;
    padding: 0 1rem;
    font-size: 0.9rem;
  }

  .create-cta:hover {
    text-decoration: none;
  }

  .wallet-nav-btn {
    min-height: 2.35rem;
    padding: 0 0.85rem;
    font-size: 0.86rem;
    background: var(--surface-warm);
    white-space: nowrap;
  }

  .wallet-nav-unlocked {
    background: var(--ok-dim);
    color: #14532d;
  }

  .wallet-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--ok);
    border: 1.5px solid var(--ink);
    flex: none;
  }

  .nav-external {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0 0.45rem;
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-muted);
    text-decoration: none;
    white-space: nowrap;
  }

  .nav-external:hover {
    color: var(--sky-strong);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .content {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding-top: 1.1rem;
    min-width: 0;
  }

  .stepper-shell {
    display: flex;
    align-items: center;
    justify-content: flex-start;
  }

  .stepper {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.3rem;
    background: var(--surface-warm);
    border: 2px solid var(--ink);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
    overflow-x: auto;
    max-width: 100%;
  }

  .step-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.45rem 0.9rem;
    border-radius: var(--radius-sm);
    border: 2px solid transparent;
    background: transparent;
    color: var(--text-muted);
    font-size: 0.88rem;
    font-weight: 700;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 120ms ease,
      color 120ms ease,
      border-color 120ms ease;
  }

  .step-btn:hover {
    color: var(--text);
    background: var(--surface);
  }

  .step-btn-active {
    background: var(--yellow);
    border-color: var(--ink);
    color: var(--ink);
    box-shadow: 2px 2px 0 var(--ink);
  }

  .step-btn-done {
    color: var(--ink);
    background: var(--sky-dim);
  }

  .step-num {
    font-weight: 700;
  }

  .step-arrow {
    color: var(--text-muted);
    font-weight: 700;
    user-select: none;
    padding: 0 0.1rem;
  }

  .footer {
    margin-top: 2rem;
    padding-top: 1rem;
    border-top: 2px solid var(--border-subtle);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .footer-brand {
    font-weight: 700;
    color: var(--text);
  }

  .footer-note {
    font-weight: 500;
  }

  @media (max-width: 600px) {
    .shell {
      padding: 0 0.85rem 1.5rem;
    }

    .topbar {
      padding: 0.7rem 0;
      gap: 0.65rem;
    }

    .brand-title {
      font-size: 1.02rem;
    }

    .topbar-nav {
      gap: 0.45rem;
    }

    .nav-link {
      padding: 0 0.65rem;
      min-height: 2.15rem;
      font-size: 0.84rem;
    }

    .create-cta {
      padding: 0 0.75rem;
      min-height: 2.15rem;
      font-size: 0.84rem;
    }

    .wallet-nav-btn {
      padding: 0 0.65rem;
      min-height: 2.15rem;
      font-size: 0.8rem;
    }

    .nav-external {
      font-size: 0.8rem;
      padding: 0 0.2rem;
    }

    .step-btn {
      padding: 0.4rem 0.65rem;
      font-size: 0.82rem;
    }
  }
</style>
