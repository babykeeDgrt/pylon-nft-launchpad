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
        return "badge badge-live";
      case "allowlist":
        return "badge badge-allowlist";
      case "upcoming":
        return "badge badge-upcoming";
      case "completed":
        return "badge badge-completed";
      case "ended":
        return "badge badge-ended";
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

<div class="drops-layout" data-testid="drops-directory">
  <aside class="drops-sidebar" aria-label="Drops navigation and filters">
    <a href="#/studio" class="drops-btn drops-btn-primary sidebar-cta">
      <span aria-hidden="true">+</span>
      <span>Create Drop</span>
    </a>

    <div class="sidebar-section">
      <span class="sidebar-label">Browse</span>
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
            <span class="tab-label">{tab.label}</span>
            <span class="tab-count mono">{phaseCounts[tab.id]}</span>
          </button>
        {/each}
      </div>
    </div>

    <div class="sidebar-divider"></div>

    <div class="sidebar-section">
      <span class="sidebar-label">Filter &amp; Sort</span>
      <div class="sidebar-controls">
        <label class="sidebar-field">
          <span class="visually-hidden">Search drops</span>
          <input
            type="search"
            class="control-input"
            placeholder="Search name, ID, creator…"
            bind:value={searchQuery}
            data-testid="drops-search-input"
          />
        </label>

        <label class="sidebar-field">
          <span class="visually-hidden">Sort drops</span>
          <select
            class="control-input"
            bind:value={sortBy}
            data-testid="drops-sort-select"
          >
            <option value="newest">Sort: Newest</option>
            <option value="ending_soon">Sort: Ending Soon</option>
            <option value="most_sold">Sort: Most Sold</option>
            <option value="price_asc">Price: Low → High</option>
            <option value="price_desc">Price: High → Low</option>
          </select>
        </label>
      </div>
    </div>

    <div class="sidebar-divider"></div>

    <div class="sidebar-section">
      <span class="sidebar-label">Actions</span>
      <div class="sidebar-actions">
        <button
          type="button"
          class="drops-btn drops-btn-secondary drops-btn-sm sidebar-refresh-btn"
          data-testid="drops-refresh-btn"
          disabled={loading || refreshing}
          onclick={() => void loadDrops(true)}
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>

        {#if currentHeight !== null}
          <span class="meta-chip mono" data-testid="drops-chain-height">
            Block #{currentHeight.toLocaleString("en-US")}
          </span>
        {/if}
      </div>
    </div>

    <div class="sidebar-footer">
      <div class="sidebar-stats mono">
        <span>{phaseCounts.all} {phaseCounts.all === 1 ? "drop" : "drops"}</span>
        <span aria-hidden="true">·</span>
        <span>{phaseCounts.live} live</span>
      </div>
      <a
        href={NOIDIUM_NFTS_URL}
        target="_blank"
        rel="noopener noreferrer"
        class="sidebar-ext-link"
      >
        Explore on Noidium ↗
      </a>
    </div>
  </aside>

  <div class="drops-main">
    <section class="drops-header">
      <div class="drops-head-copy">
        <div class="drops-eyebrow-row">
          <span class="badge badge-zk">ZK-Verified Drops</span>
          <span class="badge badge-sun">Non-Custodial</span>
        </div>
        <h2 class="drops-title">Launchpad Drops</h2>
        <p class="drops-sub">
          Discover original collections launched exclusively on Pylon Launchpad with live supply
          progress, fair mint caps, and synced countdowns.
        </p>
      </div>
    </section>

    {#if dropsConfigured === false || notConfigured}
      <div class="notice-card" role="status" data-testid="drops-unconfigured">
        <div class="notice-icon" aria-hidden="true">✦</div>
        <div class="notice-copy">
          <div class="notice-title">Drops showcase isn’t open yet</div>
          <p class="notice-body">
            Public drop listings are not enabled here right now. You can still design artwork in
            Studio, generate your collection, and launch on-chain anytime.
          </p>
        </div>
      </div>
    {:else if errorMessage}
      <div class="alert-card" role="alert" data-testid="drops-error">
        <span class="alert-title">Could not load drops</span>
        <p class="alert-body">{errorMessage}</p>
      </div>
    {/if}

    {#if loading}
      <div class="empty-state" role="status">
        <p class="empty-title">Loading Launchpad drops…</p>
      </div>
    {:else if filteredDrops.length === 0 && !notConfigured && dropsConfigured !== false}
      <div class="empty-state" data-testid="drops-empty">
        <p class="empty-title">
          {drops.length === 0
            ? "No collections launched here yet"
            : `No ${phaseFilter === "all" ? "" : phaseFilter + " "}drops match your filter`}
        </p>
        <p class="empty-body">
          {drops.length === 0
            ? "Finish a collection in Launch and publish it to Drops to showcase it here."
            : "Try switching phase tabs or clearing your search query."}
        </p>
      </div>
    {:else if filteredDrops.length > 0}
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
                <svg viewBox="0 0 64 64" width="52" height="52" fill="none">
                  <rect
                    x="2"
                    y="2"
                    width="60"
                    height="60"
                    rx="12"
                    fill="#FFF8E7"
                    stroke="#18181B"
                    stroke-width="3"
                  />
                  <path
                    d="M32 14L48 46H40L32 29L24 46H16L32 14Z"
                    fill="#FF5A5F"
                    stroke="#18181B"
                    stroke-width="2.5"
                    stroke-linejoin="round"
                  />
                </svg>
              </div>
            {/if}

            <div class="cover-badges">
              <span class={phaseBadgeClass(drop.phase)}>
                <span class="badge-dot" aria-hidden="true"></span>
                {phaseLabel(drop.phase)}
              </span>
              {#if isFree}
                <span class="badge badge-zk mono">Free Mint</span>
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
                class={[
                  "drops-btn drops-btn-sm drop-cta",
                  drop.phase === "live" || drop.phase === "allowlist"
                    ? "drops-btn-primary"
                    : "drops-btn-secondary",
                ]}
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
      <p class="sync-note">
        Synced <span class="mono">{new Date(lastUpdatedAt).toLocaleTimeString()}</span> · Fee credit
        is <span class="mono">{formatNoidCompact(100_000n)} NOID</span> reimbursed to seller per
        listing · Drop caps are enforced at checkout.
      </p>
    {/if}
  </div>
</div>

<style>
  .drops-layout {
    display: grid;
    grid-template-columns: 248px minmax(0, 1fr);
    gap: 1.25rem;
    align-items: start;
    min-width: 0;
    color: #18181b;
  }

  /* Sticky left sidebar */
  .drops-sidebar {
    position: sticky;
    top: 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 1rem;
    background: #fff8e7;
    border: 2px solid #18181b;
    border-radius: 16px;
    box-shadow: 3px 3px 0 #18181b;
    min-width: 0;
  }

  .sidebar-cta {
    width: 100%;
    text-decoration: none;
    min-height: 2.5rem;
    font-size: 0.9rem;
  }

  .sidebar-section {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    min-width: 0;
  }

  .sidebar-label {
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #52525b;
    padding: 0 0.15rem;
  }

  .sidebar-divider {
    height: 2px;
    background: rgba(24, 24, 27, 0.12);
    border-radius: 999px;
  }

  .sidebar-controls {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    min-width: 0;
  }

  .sidebar-field {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .sidebar-actions {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .sidebar-refresh-btn {
    width: 100%;
  }

  .sidebar-footer {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding-top: 0.65rem;
    border-top: 2px dashed rgba(24, 24, 27, 0.18);
  }

  .sidebar-stats {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.74rem;
    font-weight: 600;
    color: #52525b;
  }

  .sidebar-ext-link {
    font-size: 0.78rem;
    font-weight: 700;
    color: #0284c7;
    text-decoration: none;
  }

  .sidebar-ext-link:hover {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .drops-main {
    display: flex;
    flex-direction: column;
    gap: 1.05rem;
    min-width: 0;
  }

  /* Hero card with subtle soft dot-grid texture */
  .drops-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    padding: 1.15rem 1.35rem;
    background-color: #ffffff;
    background-image: radial-gradient(rgba(24, 24, 27, 0.09) 1px, transparent 1px);
    background-size: 16px 16px;
    border: 2px solid #18181b;
    border-radius: 16px;
    box-shadow: 3px 3px 0 #18181b;
  }

  .drops-head-copy {
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
    max-width: 62ch;
    min-width: 0;
  }

  .drops-eyebrow-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
  }

  .drops-title {
    margin: 0;
    font-size: clamp(1.35rem, 2.4vw, 1.75rem);
    font-weight: 800;
    letter-spacing: -0.025em;
    line-height: 1.15;
    color: #18181b;
  }

  .drops-sub {
    margin: 0;
    font-size: 0.89rem;
    color: #52525b;
    line-height: 1.48;
  }

  /* Sunny Pixel Studio badges */
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.22rem 0.62rem;
    border-radius: 999px;
    border: 2px solid #18181b;
    font-size: 0.72rem;
    font-weight: 700;
    line-height: 1.2;
    white-space: nowrap;
  }

  .badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }

  .badge-live,
  .badge-sun {
    background: #facc15;
    color: #18181b;
  }

  .badge-allowlist,
  .badge-zk {
    background: #b026ff;
    color: #ffffff;
  }

  .badge-upcoming {
    background: #38bdf8;
    color: #18181b;
  }

  .badge-completed {
    background: #ffffff;
    color: #18181b;
  }

  .badge-ended {
    background: #ffe4e6;
    color: #9f1239;
  }

  .meta-chip {
    display: inline-flex;
    align-items: center;
    padding: 0.28rem 0.65rem;
    border-radius: 999px;
    border: 2px solid #18181b;
    background: #ffffff;
    color: #18181b;
    font-size: 0.74rem;
    font-weight: 600;
    white-space: nowrap;
  }

  /* Buttons */
  .drops-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    min-height: 2.3rem;
    padding: 0 0.95rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    font-size: 0.85rem;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 2px 2px 0 #18181b;
    transition: transform 110ms ease, box-shadow 110ms ease, background-color 120ms ease;
    white-space: nowrap;
  }

  .drops-btn:hover:not(:disabled) {
    transform: translate(-1px, -1px);
    box-shadow: 3px 3px 0 #18181b;
  }

  .drops-btn:active:not(:disabled) {
    transform: translate(1px, 1px);
    box-shadow: 1px 1px 0 #18181b;
  }

  .drops-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
    box-shadow: none;
  }

  .drops-btn-sm {
    min-height: 2.05rem;
    padding: 0 0.8rem;
    font-size: 0.8rem;
  }

  .drops-btn-primary {
    background: #ff5a5f;
    color: #ffffff;
  }

  .drops-btn-primary:hover:not(:disabled) {
    background: #e6484d;
  }

  .drops-btn-secondary {
    background: #ffffff;
    color: #18181b;
  }

  .drops-btn-secondary:hover:not(:disabled) {
    background: #fff8e7;
  }

  /* Friendly empty / notice / error cards */
  .notice-card,
  .alert-card {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    padding: 1.05rem 1.2rem;
    border-radius: 14px;
    border: 2px solid #18181b;
    box-shadow: 3px 3px 0 #18181b;
  }

  .notice-card {
    background: #fff8e7;
  }

  .notice-icon {
    flex: none;
    width: 2.2rem;
    height: 2.2rem;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #facc15;
    color: #18181b;
    font-size: 1rem;
    font-weight: 800;
  }

  .notice-copy {
    min-width: 0;
  }

  .alert-card {
    flex-direction: column;
    gap: 0.25rem;
    background: #fef2f2;
  }

  .notice-title,
  .alert-title {
    font-size: 0.94rem;
    font-weight: 800;
    color: #18181b;
  }

  .alert-title {
    color: #991b1b;
  }

  .notice-body,
  .alert-body {
    margin: 0.22rem 0 0;
    font-size: 0.85rem;
    color: #52525b;
    line-height: 1.48;
  }

  .alert-body {
    color: #7f1d1d;
  }

  /* Phase filter list inside sidebar */
  .phase-tabs {
    display: flex;
    flex-direction: column;
    gap: 0.32rem;
    min-width: 0;
  }

  .phase-tab {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.46rem 0.72rem;
    border-radius: 10px;
    border: 2px solid transparent;
    background: transparent;
    color: #18181b;
    font-size: 0.83rem;
    font-weight: 700;
    cursor: pointer;
    text-align: left;
    transition:
      background-color 120ms ease,
      border-color 120ms ease,
      transform 110ms ease,
      box-shadow 110ms ease;
  }

  .phase-tab:hover {
    background: #ffffff;
    border-color: #18181b;
  }

  .phase-tab.active {
    background: #38bdf8;
    border-color: #18181b;
    color: #18181b;
    box-shadow: 2px 2px 0 #18181b;
  }

  .tab-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tab-count {
    font-size: 0.72rem;
    padding: 0.08rem 0.42rem;
    border-radius: 999px;
    background: rgba(24, 24, 27, 0.08);
    flex: none;
  }

  .phase-tab.active .tab-count {
    background: rgba(255, 255, 255, 0.75);
  }

  .control-input {
    width: 100%;
    min-width: 0;
    min-height: 2.2rem;
    padding: 0 0.68rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #ffffff;
    color: #18181b;
    font-size: 0.82rem;
    font-weight: 500;
  }

  .control-input::placeholder {
    color: #52525b;
  }

  /* Empty state */
  .empty-state {
    padding: 2.8rem 1.35rem;
    text-align: center;
    background: #fff8e7;
    border: 2px dashed #18181b;
    border-radius: 16px;
  }

  .empty-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 800;
    color: #18181b;
  }

  .empty-body {
    margin: 0.4rem auto 0;
    max-width: 50ch;
    font-size: 0.88rem;
    color: #52525b;
  }

  /* Drops grid & cards */
  .drops-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 275px), 1fr));
    gap: 1.05rem;
    min-width: 0;
  }

  .drop-card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: #ffffff;
    border: 2px solid #18181b;
    border-radius: 16px;
    box-shadow: 3px 3px 0 #18181b;
    overflow: hidden;
    transition: transform 130ms ease, box-shadow 130ms ease;
  }

  .drop-card:hover {
    transform: translate(-1px, -2px);
    box-shadow: 4px 5px 0 #18181b;
  }

  .drop-cover-btn {
    position: relative;
    display: block;
    width: 100%;
    padding: 0;
    border: 0;
    border-bottom: 2px solid #18181b;
    aspect-ratio: 1 / 1;
    background: #fff8e7;
    overflow: hidden;
    cursor: pointer;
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
    background-color: #fff8e7;
    background-image: radial-gradient(rgba(24, 24, 27, 0.08) 1px, transparent 1px);
    background-size: 14px 14px;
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
    min-width: 0;
  }

  .drop-title-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
    min-width: 0;
  }

  .drop-name {
    margin: 0;
    font-size: 1.02rem;
    font-weight: 800;
    color: #18181b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .drop-creator {
    font-size: 0.7rem;
    color: #52525b;
    flex: none;
  }

  .drop-desc {
    margin: -0.2rem 0 0;
    font-size: 0.82rem;
    color: #52525b;
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .price-box {
    padding: 0.58rem 0.72rem;
    border-radius: 10px;
    background: #fff8e7;
    border: 2px solid #18181b;
    display: flex;
    flex-direction: column;
    gap: 0.16rem;
  }

  .price-main {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .price-label {
    font-size: 0.68rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #52525b;
  }

  .price-val {
    font-size: 0.92rem;
    font-weight: 700;
    color: #18181b;
  }

  .fee-note {
    font-size: 0.69rem;
    color: #52525b;
  }

  .cap-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.32rem;
  }

  .cap-pill {
    padding: 0.16rem 0.5rem;
    border-radius: 6px;
    border: 1.5px solid #18181b;
    background: #fffdf7;
    font-size: 0.69rem;
    font-weight: 600;
    color: #18181b;
  }

  .cap-pill-accent {
    background: #b026ff;
    color: #ffffff;
  }

  .progress-block {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .progress-meta,
  .progress-sub {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.73rem;
    color: #18181b;
    font-weight: 600;
  }

  .progress-sub {
    font-size: 0.69rem;
    font-weight: 500;
    color: #52525b;
  }

  .progress-track {
    position: relative;
    height: 10px;
    border-radius: 999px;
    background: #fff8e7;
    border: 2px solid #18181b;
    overflow: hidden;
  }

  .progress-minted {
    position: absolute;
    inset: 0 auto 0 0;
    background: #bae6fd;
  }

  .progress-sold {
    position: absolute;
    inset: 0 auto 0 0;
    background: #ff5a5f;
    border-radius: 999px;
    transition: width 220ms ease;
  }

  .progress-sold.done {
    background: #0284c7;
  }

  .countdown-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.42rem 0.65rem;
    border-radius: 10px;
    background: #e0f2fe;
    border: 2px solid #18181b;
    font-size: 0.76rem;
  }

  .countdown-label {
    font-weight: 600;
    color: #18181b;
  }

  .countdown-time {
    color: #0369a1;
    font-weight: 700;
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
    min-width: 0;
  }

  .noidium-mini {
    font-size: 0.76rem;
    font-weight: 700;
    color: #0284c7;
    white-space: nowrap;
  }

  .noidium-mini:hover {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .sync-note {
    margin: 0.2rem 0 0;
    font-size: 0.74rem;
    color: #52525b;
  }

  @media (max-width: 900px) {
    .drops-layout {
      grid-template-columns: 1fr;
    }

    .drops-sidebar {
      position: static;
      gap: 0.75rem;
      padding: 0.9rem;
    }

    .phase-tabs {
      flex-direction: row;
      flex-wrap: wrap;
      gap: 0.35rem;
    }

    .phase-tab {
      width: auto;
      border-color: #18181b;
      background: #ffffff;
      border-radius: 999px;
      padding: 0.34rem 0.68rem;
      font-size: 0.77rem;
    }

    .sidebar-controls {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.5rem;
    }

    .sidebar-actions {
      flex-direction: row;
      align-items: center;
      flex-wrap: wrap;
    }

    .sidebar-refresh-btn {
      width: auto;
    }

    .sidebar-footer {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
  }

  @media (max-width: 560px) {
    .drops-header {
      padding: 1rem;
    }

    .sidebar-controls {
      grid-template-columns: 1fr;
    }

    .phase-tab {
      padding: 0.32rem 0.58rem;
      font-size: 0.74rem;
    }
  }
</style>
