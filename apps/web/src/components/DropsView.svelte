<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    deriveDropPhase,
    formatNoidCompact,
    NOIDIUM_NFTS_URL,
    type DropPhase,
    type DropSummary,
  } from "@pylon-launchpad/shared";
  import { DropsApiError, getMediaImageUrl, listDrops } from "../lib/api";
  import {
    computeClockOffsetMs,
    computeDropProgressPct,
    formatDropPriceShort,
    formatShortAddress,
    getAdjustedNowMs,
    getDropCountdownInfo,
    getDropEffectivePriceMicronoid,
    isFreeMintPrice,
  } from "../lib/drops";

  interface Props {
    onSelectDrop: (collectionId: string) => void;
    dropsConfigured?: boolean;
    active?: boolean;
  }

  let { onSelectDrop, dropsConfigured, active = true }: Props = $props();

  type PhaseFilter = "all" | DropPhase;
  type SortOption = "newest" | "ending_soon" | "price_asc" | "price_desc" | "most_sold";

  const PHASE_TABS: Array<{ id: PhaseFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "live", label: "Live" },
    { id: "allowlist", label: "Allowlist" },
    { id: "upcoming", label: "Upcoming" },
    { id: "completed", label: "Completed" },
    { id: "ended", label: "Ended" },
  ];

  const POLL_INTERVAL_MS = 20_000;

  let drops = $state<DropSummary[]>([]);
  let loading = $state(true);
  let refreshing = $state(false);
  let errorMessage = $state<string | null>(null);
  let notConfigured = $state(false);

  let phaseFilter = $state<PhaseFilter>("all");
  let searchQuery = $state("");
  let sortBy = $state<SortOption>("newest");

  let clockOffsetMs = $state(0);
  let currentHeight = $state<number | null>(null);
  let tickNowMs = $state(Date.now());
  let lastUpdatedAt = $state<string | null>(null);

  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let mounted = false;
  let destroyed = false;

  let adjustedNowMs = $derived(getAdjustedNowMs(clockOffsetMs, tickNowMs));

  let liveDrops = $derived(
    drops.map((drop) => ({
      ...drop,
      phase: deriveDropPhase(drop, adjustedNowMs, currentHeight),
    })),
  );

  let phaseCounts = $derived.by(() => {
    const counts: Record<PhaseFilter, number> = {
      all: liveDrops.length,
      live: 0,
      allowlist: 0,
      upcoming: 0,
      completed: 0,
      ended: 0,
    };
    for (const drop of liveDrops) {
      counts[drop.phase] = (counts[drop.phase] ?? 0) + 1;
    }
    return counts;
  });

  let filteredDrops = $derived.by(() => {
    const needle = searchQuery.trim().toLowerCase();
    const matched = liveDrops.filter((drop) => {
      if (phaseFilter !== "all" && drop.phase !== phaseFilter) {
        return false;
      }
      if (!needle) return true;
      return (
        drop.name.toLowerCase().includes(needle) ||
        (drop.description ?? "").toLowerCase().includes(needle) ||
        drop.collectionId.toLowerCase().includes(needle) ||
        drop.creatorAddress.toLowerCase().includes(needle)
      );
    });

    const sorted = [...matched];
    sorted.sort((a, b) => {
      switch (sortBy) {
        case "ending_soon": {
          const aEnd = a.endAt ? Date.parse(a.endAt) : Number.POSITIVE_INFINITY;
          const bEnd = b.endAt ? Date.parse(b.endAt) : Number.POSITIVE_INFINITY;
          return aEnd - bEnd || b.createdAt.localeCompare(a.createdAt);
        }
        case "price_asc": {
          const pa = BigInt(getDropEffectivePriceMicronoid(a));
          const pb = BigInt(getDropEffectivePriceMicronoid(b));
          return pa < pb ? -1 : pa > pb ? 1 : 0;
        }
        case "price_desc": {
          const pa = BigInt(getDropEffectivePriceMicronoid(a));
          const pb = BigInt(getDropEffectivePriceMicronoid(b));
          return pa > pb ? -1 : pa < pb ? 1 : 0;
        }
        case "most_sold":
          return b.soldCount - a.soldCount || b.listedCount - a.listedCount;
        case "newest":
        default:
          return b.createdAt.localeCompare(a.createdAt);
      }
    });
    return sorted;
  });

  let filteredDropCards = $derived(
    filteredDrops.map((drop) => {
      const effectivePrice = getDropEffectivePriceMicronoid(drop);
      return {
        drop,
        effectivePrice,
        isFree: isFreeMintPrice(effectivePrice),
        soldPct: computeDropProgressPct(drop.soldCount, drop.totalSupply),
        mintedPct: computeDropProgressPct(drop.mintedCount, drop.totalSupply),
        countdown: getDropCountdownInfo(drop, adjustedNowMs, currentHeight),
      };
    }),
  );

  async function loadDrops(isManual = false): Promise<void> {
    if (dropsConfigured === false) {
      loading = false;
      refreshing = false;
      notConfigured = true;
      return;
    }
    if (isManual) {
      refreshing = true;
    } else if (drops.length === 0) {
      loading = true;
    }
    errorMessage = null;
    try {
      const res = await listDrops({ phase: "all" });
      if (destroyed) return;
      drops = Array.isArray(res.items) ? res.items : [];
      clockOffsetMs = computeClockOffsetMs(res.serverNow);
      currentHeight = res.currentHeight ?? null;
      lastUpdatedAt = res.serverNow || new Date().toISOString();
      notConfigured = false;
    } catch (err: unknown) {
      if (destroyed) return;
      if (err instanceof DropsApiError && err.status === 503) {
        notConfigured = true;
        errorMessage = err.message;
      } else {
        errorMessage =
          err instanceof Error ? err.message : "Failed to load Launchpad drops.";
      }
    } finally {
      if (!destroyed) {
        loading = false;
        refreshing = false;
      }
    }
  }

  function phaseLabel(phase: DropPhase): string {
    switch (phase) {
      case "live":
        return "Live";
      case "allowlist":
        return "Allowlist";
      case "upcoming":
        return "Upcoming";
      case "completed":
        return "Completed";
      case "ended":
        return "Ended";
    }
  }

  function phaseBadgeClass(phase: DropPhase): string {
    switch (phase) {
      case "live":
        return "pill pill-ok";
      case "allowlist":
        return "pill pill-accent";
      case "upcoming":
        return "pill pill-info";
      case "completed":
        return "pill";
      case "ended":
        return "pill pill-err";
    }
  }

  function ctaLabel(phase: DropPhase): string {
    switch (phase) {
      case "live":
        return "View & Mint →";
      case "allowlist":
        return "Check Allowlist →";
      case "upcoming":
        return "View Countdown →";
      case "completed":
        return "View Collection →";
      case "ended":
        return "View Summary →";
    }
  }

  function stopTimers(): void {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startTimers(): void {
    stopTimers();
    tickTimer = setInterval(() => {
      tickNowMs = Date.now();
    }, 1000);
    pollTimer = setInterval(() => {
      if (
        active &&
        !notConfigured &&
        dropsConfigured !== false &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        void loadDrops(false);
      }
    }, POLL_INTERVAL_MS);
  }

  $effect(() => {
    if (mounted && active) {
      if (dropsConfigured === false) {
        loading = false;
        notConfigured = true;
      } else {
        void loadDrops(false);
      }
    }
  });

  onMount(() => {
    mounted = true;
    if (active) {
      void loadDrops(false);
    } else {
      loading = false;
    }
    startTimers();
    return () => stopTimers();
  });

  onDestroy(() => {
    destroyed = true;
    stopTimers();
  });
</script>

<div class="drops-root" data-testid="drops-directory">
  <section class="drops-header">
    <div class="drops-head-copy">
      <div class="drops-eyebrow mono">CURATED DROP REGISTRY · PARANO1D v2.1.0</div>
      <h2 class="drops-title">Launchpad Drops</h2>
      <p class="drops-sub">
        Discover collections launched exclusively through Pylon NFT Launchpad. Non-custodial
        <span class="mono">list_nft</span> / <span class="mono">buy_nft</span> drops with live
        supply progress and server-synced countdowns.
      </p>
    </div>

    <div class="drops-head-actions">
      {#if currentHeight !== null}
        <span class="pill mono" data-testid="drops-chain-height">
          Block #{currentHeight.toLocaleString("en-US")}
        </span>
      {/if}
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="drops-refresh-btn"
        disabled={loading || refreshing}
        onclick={() => void loadDrops(true)}
      >
        {refreshing ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  </section>

  {#if dropsConfigured === false || notConfigured}
    <div class="notice-card" role="status" data-testid="drops-unconfigured">
      <div class="notice-title">Drops registry is not configured on this server</div>
      <p class="notice-body">
        Configure <span class="mono">SUPABASE_URL</span> and
        <span class="mono">SUPABASE_SECRET_KEY</span> on <span class="mono">apps/server</span>
        to enable the curated Drops directory. Studio, Generate, and on-chain Launch continue to
        work independently.
      </p>
      {#if errorMessage}
        <p class="notice-detail mono">{errorMessage}</p>
      {/if}
    </div>
  {:else if errorMessage}
    <div class="alert-card" role="alert" data-testid="drops-error">
      <span class="alert-title">Could not load drops</span>
      <p class="alert-body">{errorMessage}</p>
    </div>
  {/if}

  <div class="toolbar">
    <div class="phase-tabs" role="tablist" aria-label="Filter drops by phase">
      {#each PHASE_TABS as tab (tab.id)}
        <button
          type="button"
          role="tab"
          class={["phase-tab", { active: phaseFilter === tab.id }]}
          aria-selected={phaseFilter === tab.id}
          data-testid={`drops-phase-tab-${tab.id}`}
          onclick={() => (phaseFilter = tab.id)}
        >
          <span>{tab.label}</span>
          <span class="tab-count mono">{phaseCounts[tab.id]}</span>
        </button>
      {/each}
    </div>

    <div class="toolbar-controls">
      <label class="search-wrap">
        <span class="visually-hidden">Search drops</span>
        <input
          type="search"
          class="control-input"
          placeholder="Search name, ID, creator…"
          bind:value={searchQuery}
          data-testid="drops-search-input"
        />
      </label>

      <label class="sort-wrap">
        <span class="visually-hidden">Sort drops</span>
        <select
          class="control-input"
          bind:value={sortBy}
          data-testid="drops-sort-select"
        >
          <option value="newest">Newest</option>
          <option value="ending_soon">Ending Soon</option>
          <option value="most_sold">Most Sold</option>
          <option value="price_asc">Price: Low → High</option>
          <option value="price_desc">Price: High → Low</option>
        </select>
      </label>
    </div>
  </div>

  {#if loading}
    <div class="empty-state" role="status">
      <p class="empty-title">Loading Launchpad drops…</p>
    </div>
  {:else if filteredDrops.length === 0}
    <div class="empty-state" data-testid="drops-empty">
      <p class="empty-title">
        {drops.length === 0
          ? "No collections launched here yet"
          : `No ${phaseFilter === "all" ? "" : phaseFilter + " "}drops match your filter`}
      </p>
      <p class="empty-body">
        {drops.length === 0
          ? "Finish a collection in Stage 3 (Launch) and enable Publish to Launchpad Drops to appear here."
          : "Try switching phase tabs or clearing your search query."}
      </p>
    </div>
  {:else}
    <div class="drops-grid" data-testid="drops-grid">
      {#each filteredDropCards as { drop, effectivePrice, isFree, soldPct, mintedPct, countdown } (drop.collectionId)}
        <article
          class="drop-card"
          data-testid="drop-card"
          data-collection-id={drop.collectionId}
          data-drop-phase={drop.phase}
        >
          <button
            type="button"
            class="drop-cover-btn"
            onclick={() => onSelectDrop(drop.collectionId)}
            aria-label={`Open ${drop.name}`}
          >
            {#if drop.coverImageHash}
              <img
                src={getMediaImageUrl(drop.coverImageHash)}
                alt={drop.name}
                class="drop-cover-img"
                loading="lazy"
              />
            {:else}
              <div class="drop-cover-placeholder" aria-hidden="true">
                <svg viewBox="0 0 64 64" width="44" height="44" fill="none">
                  <rect width="64" height="64" rx="12" fill="#171c24" stroke="#2f3948" />
                  <path d="M32 14L48 46H40L32 29L24 46H16L32 14Z" fill="#f59e0b" />
                </svg>
              </div>
            {/if}

            <div class="cover-badges">
              <span class={phaseBadgeClass(drop.phase)}>
                <span class="status-dot" aria-hidden="true"></span>
                {phaseLabel(drop.phase)}
              </span>
              {#if isFree}
                <span class="pill pill-accent mono">Free Mint</span>
              {/if}
            </div>
          </button>

          <div class="drop-body">
            <div class="drop-title-row">
              <h3 class="drop-name" title={drop.name}>{drop.name}</h3>
              <span class="drop-creator mono" title={drop.creatorAddress}>
                {formatShortAddress(drop.creatorAddress, 6, 4)}
              </span>
            </div>

            {#if drop.description}
              <p class="drop-desc">{drop.description}</p>
            {/if}

            <div class="price-box">
              <div class="price-main">
                <span class="price-label">
                  {drop.phase === "allowlist" ? "Allowlist Price" : "Drop Price"}
                </span>
                <span class="price-val mono">
                  {formatDropPriceShort(effectivePrice)}
                </span>
              </div>
              <span class="fee-note mono">
                {isFree ? "0.000001 NOID min · " : ""}+ 0.1 NOID fee credit
              </span>
            </div>

            <div class="cap-row">
              <span class="cap-pill mono">
                {drop.maxPerAddress === null
                  ? "Unlimited / wallet"
                  : `Max ${drop.maxPerAddress} / wallet`}
              </span>
              <span class="cap-pill mono">Max {drop.maxPerTx} / tx</span>
              {#if drop.allowlistEnabled}
                <span class="cap-pill cap-pill-accent">Allowlist</span>
              {/if}
            </div>

            <div class="progress-block">
              <div class="progress-meta mono">
                <span>
                  {drop.soldCount.toLocaleString("en-US")} / {drop.totalSupply.toLocaleString("en-US")} sold
                </span>
                <span>
                  {drop.remainingSupply.toLocaleString("en-US")} left
                </span>
              </div>
              <div
                class="progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={drop.totalSupply}
                aria-valuenow={drop.soldCount}
                aria-label={`${drop.name} sold progress`}
              >
                <div class="progress-minted" style:width={`${mintedPct}%`}></div>
                <div
                  class={["progress-sold", { done: drop.phase === "completed" }]}
                  style:width={`${soldPct}%`}
                ></div>
              </div>
              <div class="progress-sub mono">
                <span>{drop.mintedCount.toLocaleString("en-US")} minted</span>
                <span>{drop.listedCount.toLocaleString("en-US")} listed</span>
              </div>
            </div>

            {#if countdown}
              <div class="countdown-row" data-testid="drop-card-countdown">
                <span class="countdown-label">{countdown.label}</span>
                <span class="countdown-time mono">{countdown.formatted}</span>
              </div>
            {/if}

            <div class="drop-footer">
              <button
                type="button"
                class={["btn btn-sm drop-cta", drop.phase === "live" || drop.phase === "allowlist" ? "btn-primary" : "btn-ghost"]}
                data-testid="drop-card-open-btn"
                onclick={() => onSelectDrop(drop.collectionId)}
              >
                {ctaLabel(drop.phase)}
              </button>
              <a
                href={NOIDIUM_NFTS_URL}
                target="_blank"
                rel="noopener noreferrer"
                class="noidium-mini"
                title="View on Noidium"
              >
                Noidium ↗
              </a>
            </div>
          </div>
        </article>
      {/each}
    </div>
  {/if}

  {#if lastUpdatedAt}
    <p class="sync-note mono">
      Synced {new Date(lastUpdatedAt).toLocaleTimeString()} · Fee credit is
      {formatNoidCompact(100_000n)} NOID reimbursed to seller per v2.1.0 listing · Launchpad caps
      are app-layer enforced.
    </p>
  {/if}
</div>

<style>
  .drops-root {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .drops-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    padding: 1.1rem 1.2rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .drops-head-copy {
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
    max-width: 66ch;
  }

  .drops-eyebrow {
    font-size: 0.7rem;
    letter-spacing: 0.08em;
    color: var(--accent-strong);
  }

  .drops-title {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 650;
    letter-spacing: -0.02em;
    color: var(--text);
  }

  .drops-sub {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-muted);
    line-height: 1.48;
  }

  .drops-head-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .btn-sm {
    min-height: 2rem;
    padding: 0 0.72rem;
    font-size: 0.8rem;
  }

  .notice-card,
  .alert-card {
    padding: 0.9rem 1.05rem;
    border-radius: var(--radius-md);
    border: 1px solid var(--warn-border);
    background: var(--warn-dim);
  }

  .alert-card {
    border-color: var(--err-border);
    background: var(--err-dim);
  }

  .notice-title,
  .alert-title {
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--accent-strong);
  }

  .alert-title {
    color: #fca5a5;
  }

  .notice-body,
  .alert-body {
    margin: 0.25rem 0 0;
    font-size: 0.82rem;
    color: var(--text-muted);
  }

  .notice-detail {
    margin: 0.35rem 0 0;
    font-size: 0.74rem;
    color: var(--text-subtle);
  }

  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .phase-tabs {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    overflow-x: auto;
    padding-bottom: 2px;
  }

  .phase-tab {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.42rem 0.75rem;
    border-radius: var(--radius-pill);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-muted);
    font-size: 0.8rem;
    font-weight: 500;
    cursor: pointer;
    transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
  }

  .phase-tab:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }

  .phase-tab.active {
    background: var(--accent-dim);
    border-color: var(--accent);
    color: var(--accent-strong);
  }

  .tab-count {
    font-size: 0.72rem;
    opacity: 0.8;
  }

  .toolbar-controls {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .control-input {
    min-height: 2.1rem;
    padding: 0 0.65rem;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-strong);
    background: var(--surface-inset);
    color: var(--text);
    font-size: 0.82rem;
  }

  .search-wrap .control-input {
    width: min(100%, 230px);
  }

  .pill-info {
    background: var(--info-dim);
    border-color: var(--info-border);
    color: #7dd3fc;
  }

  .empty-state {
    padding: 2.6rem 1.25rem;
    text-align: center;
    background: var(--surface);
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-lg);
  }

  .empty-title {
    margin: 0;
    font-size: 0.98rem;
    font-weight: 600;
    color: var(--text);
  }

  .empty-body {
    margin: 0.35rem auto 0;
    max-width: 52ch;
    font-size: 0.84rem;
    color: var(--text-muted);
  }

  .drops-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
    gap: 1rem;
  }

  .drop-card {
    display: flex;
    flex-direction: column;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow: hidden;
    transition: border-color 140ms ease, transform 140ms ease;
  }

  .drop-card:hover {
    border-color: var(--accent-border);
    transform: translateY(-1px);
  }

  .drop-cover-btn {
    position: relative;
    display: block;
    width: 100%;
    padding: 0;
    border: 0;
    aspect-ratio: 1 / 1;
    background: var(--surface-inset);
    overflow: hidden;
    cursor: pointer;
    border-bottom: 1px solid var(--border);
  }

  .drop-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    image-rendering: pixelated;
  }

  .drop-cover-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .cover-badges {
    position: absolute;
    top: 0.65rem;
    left: 0.65rem;
    right: 0.65rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    flex-wrap: wrap;
    pointer-events: none;
  }

  .drop-body {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    padding: 0.95rem;
  }

  .drop-title-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .drop-name {
    margin: 0;
    font-size: 1rem;
    font-weight: 620;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .drop-creator {
    font-size: 0.7rem;
    color: var(--text-subtle);
    flex: none;
  }

  .drop-desc {
    margin: -0.25rem 0 0;
    font-size: 0.8rem;
    color: var(--text-muted);
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .price-box {
    padding: 0.55rem 0.68rem;
    border-radius: var(--radius-sm);
    background: var(--surface-inset);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .price-main {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .price-label {
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-subtle);
  }

  .price-val {
    font-size: 0.9rem;
    font-weight: 620;
    color: var(--text);
  }

  .fee-note {
    font-size: 0.68rem;
    color: var(--text-subtle);
  }

  .cap-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
  }

  .cap-pill {
    padding: 0.14rem 0.48rem;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--surface-elevated);
    font-size: 0.69rem;
    color: var(--text-muted);
  }

  .cap-pill-accent {
    border-color: var(--accent-border);
    background: var(--accent-dim);
    color: var(--accent-strong);
  }

  .progress-block {
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
  }

  .progress-meta,
  .progress-sub {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .progress-sub {
    font-size: 0.68rem;
    color: var(--text-subtle);
  }

  .progress-track {
    position: relative;
    height: 8px;
    border-radius: 999px;
    background: var(--surface-inset);
    border: 1px solid var(--border);
    overflow: hidden;
  }

  .progress-minted {
    position: absolute;
    inset: 0 auto 0 0;
    background: rgba(56, 189, 248, 0.25);
  }

  .progress-sold {
    position: absolute;
    inset: 0 auto 0 0;
    background: var(--accent);
    border-radius: 999px;
    transition: width 220ms ease;
  }

  .progress-sold.done {
    background: var(--ok);
  }

  .countdown-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.42rem 0.62rem;
    border-radius: var(--radius-sm);
    background: var(--surface-elevated);
    border: 1px solid var(--border-strong);
    font-size: 0.76rem;
  }

  .countdown-label {
    color: var(--text-muted);
  }

  .countdown-time {
    color: var(--accent-strong);
    font-weight: 600;
  }

  .drop-footer {
    margin-top: auto;
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding-top: 0.2rem;
  }

  .drop-cta {
    flex: 1;
  }

  .noidium-mini {
    font-size: 0.75rem;
    color: var(--text-subtle);
    white-space: nowrap;
  }

  .sync-note {
    margin: 0.2rem 0 0;
    font-size: 0.72rem;
    color: var(--text-subtle);
  }

  @media (max-width: 640px) {
    .toolbar-controls {
      width: 100%;
    }

    .search-wrap,
    .search-wrap .control-input,
    .sort-wrap,
    .sort-wrap .control-input {
      flex: 1;
      width: 100%;
    }
  }

  @media (max-width: 560px) {
    .toolbar-controls {
      flex-direction: column;
      align-items: stretch;
    }

    .search-wrap,
    .sort-wrap {
      flex: none;
      width: 100%;
    }

    .phase-tabs {
      flex-wrap: wrap;
      overflow-x: visible;
    }

    .phase-tab {
      padding: 0.36rem 0.62rem;
      font-size: 0.76rem;
    }
  }
</style>
