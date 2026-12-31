<script lang="ts" module>
  export interface TxApprovalRow {
    label: string;
    value: string;
    mono?: boolean;
    emphasis?: boolean;
    title?: string;
  }

  export interface TxApprovalStep {
    label: string;
    detail?: string;
    state?: "pending" | "active" | "done" | "error";
  }
</script>

<script lang="ts">
  interface Props {
    open: boolean;
    badge?: string;
    title: string;
    rows: TxApprovalRow[];
    steps?: TxApprovalStep[];
    note?: string;
    confirmLabel: string;
    cancelLabel?: string;
    busy?: boolean;
    statusText?: string | null;
    progressLines?: string[];
    error?: string | null;
    errorActionLabel?: string;
    done?: boolean;
    doneTitle?: string;
    doneLines?: string[];
    testId?: string;
    confirmTestId?: string;
    cancelTestId?: string;
    stopLabel?: string;
    stopDisabled?: boolean;
    stopTestId?: string;
    onStop?: () => void;
    onConfirm: () => void | Promise<void>;
    onCancel: () => void;
  }

  let {
    open,
    badge = "Review Transaction",
    title,
    rows,
    steps = [],
    note = undefined,
    confirmLabel,
    cancelLabel = "Cancel",
    busy = false,
    statusText = null,
    progressLines = [],
    error = null,
    errorActionLabel = undefined,
    done = false,
    doneTitle = undefined,
    doneLines = [],
    testId = "tx-approval-modal",
    confirmTestId = "tx-approval-confirm-btn",
    cancelTestId = "tx-approval-cancel-btn",
    stopLabel = undefined,
    stopDisabled = false,
    stopTestId = "tx-approval-stop-btn",
    onStop = undefined,
    onConfirm,
    onCancel,
  }: Props = $props();

  const uid = $props.id();
  const titleId = `${uid}-title`;

  let dialogEl: HTMLDialogElement | null = $state(null);
  let cardEl: HTMLDivElement | null = $state(null);
  let cancelBtnEl: HTMLButtonElement | null = $state(null);
  let doneBtnEl: HTMLButtonElement | null = $state(null);
  let pressedOutside = false;
  let lastFocused: HTMLElement | null = null;

  let headingText = $derived(done && doneTitle ? doneTitle : title);
  let effectiveConfirmLabel = $derived(
    error && !done && !busy && errorActionLabel ? errorActionLabel : confirmLabel,
  );
  let showSteps = $derived(!done && steps.length > 0);
  let showProgress = $derived(!done && progressLines.length > 0);
  let showStatus = $derived(!done && Boolean(statusText));
  let showError = $derived(!done && Boolean(error));

  // Sync native <dialog> modal lifecycle with the `open` prop.
  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;

    if (open && !dlg.open) {
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
        lastFocused = document.activeElement;
      } else {
        lastFocused = null;
      }
      dlg.showModal();
      // Place initial focus safely on Cancel (or Done if already completed) to prevent accidental Enter-confirm.
      const focusTarget = done ? doneBtnEl : cancelBtnEl;
      if (focusTarget && !focusTarget.disabled) {
        focusTarget.focus({ preventScroll: true });
      } else if (cardEl) {
        cardEl.focus({ preventScroll: true });
      }
    } else if (!open && dlg.open) {
      dlg.close();
      const target = lastFocused;
      lastFocused = null;
      if (target && target.isConnected && typeof target.focus === "function") {
        // Defer one frame in case the browser already restored focus or layout updated.
        requestAnimationFrame(() => {
          if (target.isConnected && (document.activeElement === document.body || !document.activeElement)) {
            target.focus({ preventScroll: true });
          }
        });
      }
    }
  });

  function isOutsideCard(event: PointerEvent): boolean {
    if (!cardEl) return false;
    const rect = cardEl.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  }

  function handleDialogCancel(event: Event): void {
    event.preventDefault();
    if (!busy) {
      onCancel();
    }
  }

  function handlePointerDown(event: PointerEvent): void {
    pressedOutside = isOutsideCard(event);
  }

  function handlePointerUp(event: PointerEvent): void {
    if (!busy && pressedOutside && isOutsideCard(event)) {
      onCancel();
    }
    pressedOutside = false;
  }

  function handleCloseClick(): void {
    if (!busy) {
      onCancel();
    }
  }

  function handleConfirmClick(): void {
    if (!busy) {
      void onConfirm();
    }
  }

  function stepState(step: TxApprovalStep): "pending" | "active" | "done" | "error" {
    return step.state ?? "pending";
  }
</script>

<dialog
  bind:this={dialogEl}
  class="tx-modal-dialog"
  data-testid={testId}
  aria-labelledby={titleId}
  aria-modal="true"
  aria-busy={busy ? "true" : undefined}
  oncancel={handleDialogCancel}
  onpointerdown={handlePointerDown}
  onpointerup={handlePointerUp}
>
  <div bind:this={cardEl} class="tx-modal-card" tabindex="-1">
    <header class="tx-modal-header">
      <div class="tx-modal-head-copy">
        <span class={["pill", done ? "pill-ok" : "pill-purple"]}>
          <span class="status-dot" aria-hidden="true"></span>
          {done ? "Confirmed" : badge}
        </span>
        <h2 id={titleId} class="tx-modal-title">{headingText}</h2>
      </div>
      <button
        type="button"
        class="btn icon-btn"
        aria-label={busy ? "Close dialog (locked while processing)" : "Close dialog"}
        disabled={busy}
        onclick={handleCloseClick}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
          <path
            d="M5 5l10 10M15 5L5 15"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </header>

    <div class="tx-modal-body">
      {#if done}
        <div class="done-card" role="status" aria-live="polite">
          <div class="done-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
              <path
                d="M5 12.5l4.5 4.5L19 7.5"
                stroke="currentColor"
                stroke-width="2.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </div>
          <div class="done-copy">
            {#if doneLines.length > 0}
              <ul class="done-lines">
                {#each doneLines as line, idx (`${idx}-${line}`)}
                  <li>{line}</li>
                {/each}
              </ul>
            {:else}
              <p class="done-fallback">Transaction confirmed on-chain.</p>
            {/if}
          </div>
        </div>
      {:else}
        {#if rows.length > 0}
          <dl class="kv-grid">
            {#each rows as row, idx (`${idx}-${row.label}`)}
              <div class={["kv-row", { "kv-total": Boolean(row.emphasis) }]}>
                <dt>{row.label}</dt>
                <dd class={["kv-val", { mono: Boolean(row.mono) }]} title={row.title}>
                  {row.value}
                </dd>
              </div>
            {/each}
          </dl>
        {/if}

        {#if showSteps}
          <section class="steps-section" aria-label="Transaction steps">
            <h3 class="section-label">Planned Steps</h3>
            <ol class="steps-list">
              {#each steps as step, idx (`${idx}-${step.label}`)}
                <li
                  class={["step-item", `step-${stepState(step)}`]}
                  aria-current={stepState(step) === "active" ? "step" : undefined}
                >
                  <span class={["step-badge", `step-badge-${stepState(step)}`]} aria-hidden="true">
                    {#if stepState(step) === "done"}
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                        <path
                          d="M3.2 8.2l3 3 6.6-6.6"
                          stroke="currentColor"
                          stroke-width="2.3"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    {:else if stepState(step) === "active"}
                      <span class="step-spinner"></span>
                    {:else if stepState(step) === "error"}
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                        <path
                          d="M4.5 4.5l7 7M11.5 4.5l-7 7"
                          stroke="currentColor"
                          stroke-width="2.2"
                          stroke-linecap="round"
                        />
                      </svg>
                    {:else}
                      {idx + 1}
                    {/if}
                  </span>
                  <div class="step-copy">
                    <span class="step-label">{step.label}</span>
                    {#if step.detail}
                      <span class="step-detail">{step.detail}</span>
                    {/if}
                  </div>
                </li>
              {/each}
            </ol>
          </section>
        {/if}

        {#if showStatus}
          <div class="proving-banner" role="status" aria-live="polite">
            {#if busy}
              <span class="spinner" aria-hidden="true"></span>
            {/if}
            <span>{statusText}</span>
          </div>
        {/if}

        {#if showProgress}
          <div class="progress-log mono" aria-label="Progress updates" aria-live="polite">
            {#each progressLines as line, idx (`${idx}-${line}`)}
              <div class="progress-line">{line}</div>
            {/each}
          </div>
        {/if}

        {#if showError}
          <div class="alert-box alert-err" role="alert">{error}</div>
        {/if}

        {#if note}
          <p class="privacy-note">{note}</p>
        {/if}
      {/if}
    </div>

    <footer class="tx-modal-footer">
      {#if done}
        <button
          bind:this={doneBtnEl}
          type="button"
          class="btn btn-primary full-width"
          data-testid={cancelTestId}
          onclick={handleCloseClick}
        >
          Done
        </button>
      {:else}
        <div class="action-pair">
          {#if busy && onStop && stopLabel}
            <button
              type="button"
              class="btn btn-stop"
              data-testid={stopTestId}
              disabled={stopDisabled}
              onclick={onStop}
            >
              {stopLabel}
            </button>
          {:else}
            <button
              bind:this={cancelBtnEl}
              type="button"
              class="btn"
              data-testid={cancelTestId}
              disabled={busy}
              onclick={handleCloseClick}
            >
              {cancelLabel}
            </button>
          {/if}
          <button
            type="button"
            class="btn btn-primary"
            data-testid={confirmTestId}
            disabled={busy}
            onclick={handleConfirmClick}
          >
            {#if busy}
              <span class="spinner" aria-hidden="true"></span>
              <span>Processing…</span>
            {:else}
              {effectiveConfirmLabel}
            {/if}
          </button>
        </div>
      {/if}
    </footer>
  </div>
</dialog>

<style>
  .tx-modal-dialog {
    inset: 0;
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    overflow: hidden;
  }

  .tx-modal-dialog:modal {
    overscroll-behavior: contain;
  }

  .tx-modal-dialog[open] {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.75rem;
  }

  .tx-modal-dialog::backdrop {
    background: rgba(24, 24, 27, 0.48);
    overflow: hidden;
    overscroll-behavior: contain;
  }

  .tx-modal-card {
    width: min(480px, 100%);
    max-height: calc(100vh - 1.5rem);
    max-height: calc(100dvh - 1.5rem);
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--surface);
    color: var(--text);
    border: 2px solid var(--ink);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-md);
    outline: none;
    opacity: 1;
    transform: translateY(0) scale(1);
    transition:
      opacity 140ms ease-out,
      transform 140ms ease-out;
  }

  @starting-style {
    .tx-modal-dialog[open] .tx-modal-card {
      opacity: 0;
      transform: translateY(6px) scale(0.985);
    }
  }

  .tx-modal-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 1rem 1.15rem 0.9rem;
    background: var(--surface-warm);
    border-bottom: 2px solid var(--ink);
    flex: none;
    min-width: 0;
  }

  .tx-modal-head-copy {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.45rem;
    min-width: 0;
    flex: 1 1 auto;
  }

  .tx-modal-title {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 800;
    line-height: 1.2;
    letter-spacing: -0.02em;
    color: var(--ink);
    overflow-wrap: anywhere;
  }

  .icon-btn {
    min-width: 2.15rem;
    min-height: 2.15rem;
    padding: 0;
    flex: none;
  }

  .tx-modal-body {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 1rem 1.15rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .kv-grid {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding: 0.8rem 0.85rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface-warm);
    min-width: 0;
  }

  .kv-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
    font-size: 0.84rem;
    min-width: 0;
  }

  .kv-row dt {
    color: var(--text-muted);
    font-weight: 600;
    flex: 0 0 auto;
  }

  .kv-val {
    margin: 0;
    font-weight: 700;
    color: var(--ink);
    text-align: right;
    min-width: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .kv-total {
    padding-top: 0.5rem;
    margin-top: 0.15rem;
    border-top: 1.5px solid var(--ink);
    font-size: 0.9rem;
  }

  .kv-total dt {
    color: var(--ink);
    font-weight: 800;
  }

  .steps-section {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    min-width: 0;
  }

  .section-label {
    margin: 0;
    font-size: 0.74rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
  }

  .steps-list {
    margin: 0;
    padding: 0.65rem 0.75rem;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface);
    min-width: 0;
  }

  .step-item {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    min-width: 0;
  }

  .step-badge {
    width: 22px;
    height: 22px;
    border-radius: 999px;
    border: 1.5px solid var(--ink);
    background: var(--surface-warm);
    color: var(--ink);
    font-size: 0.72rem;
    font-weight: 800;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    margin-top: 0.05rem;
  }

  .step-badge-done {
    background: var(--ok-dim);
    color: #15803d;
  }

  .step-badge-active {
    background: var(--purple-dim);
    color: #581c87;
  }

  .step-badge-error {
    background: var(--err-dim);
    color: #b91c1c;
  }

  .step-spinner {
    width: 11px;
    height: 11px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: tx-modal-spin 700ms linear infinite;
  }

  .step-copy {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
    flex: 1 1 auto;
  }

  .step-label {
    font-size: 0.83rem;
    font-weight: 700;
    color: var(--ink);
    line-height: 1.3;
    overflow-wrap: anywhere;
  }

  .step-pending .step-label {
    color: var(--text-muted);
    font-weight: 600;
  }

  .step-error .step-label {
    color: #991b1b;
  }

  .step-detail {
    font-size: 0.76rem;
    color: var(--text-muted);
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .proving-banner {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--purple-dim);
    color: #581c87;
    font-size: 0.82rem;
    font-weight: 700;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    flex: none;
    animation: tx-modal-spin 700ms linear infinite;
  }

  @keyframes tx-modal-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .progress-log {
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface-inset);
    font-size: 0.74rem;
    line-height: 1.45;
    color: var(--ink);
    max-height: 8.5rem;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }

  .progress-line {
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .alert-box {
    padding: 0.65rem 0.75rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    font-size: 0.82rem;
    font-weight: 600;
    line-height: 1.4;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .alert-err {
    background: var(--err-dim);
    color: #991b1b;
  }

  .privacy-note {
    margin: 0;
    padding: 0.65rem 0.8rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface-warm);
    font-size: 0.78rem;
    color: var(--text-muted);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .done-card {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 0.9rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--ok-dim);
    color: #14532d;
    min-width: 0;
  }

  .done-icon {
    width: 34px;
    height: 34px;
    border-radius: 999px;
    border: 2px solid var(--ink);
    background: var(--surface);
    color: #15803d;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }

  .done-copy {
    min-width: 0;
    flex: 1 1 auto;
  }

  .done-lines {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    font-size: 0.86rem;
    font-weight: 700;
    line-height: 1.4;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .done-fallback {
    margin: 0;
    font-size: 0.88rem;
    font-weight: 700;
    line-height: 1.4;
  }

  .tx-modal-footer {
    padding: 0.85rem 1.15rem 1rem;
    background: var(--surface-warm);
    border-top: 2px solid var(--ink);
    flex: none;
  }

  .action-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.6rem;
  }

  .full-width {
    width: 100%;
  }

  .btn-stop {
    background: var(--err-dim);
    color: #991b1b;
  }

  @media (max-width: 480px) {
    .tx-modal-dialog[open] {
      padding: 0.5rem;
    }

    .tx-modal-card {
      max-height: calc(100vh - 1rem);
      max-height: calc(100dvh - 1rem);
      border-radius: var(--radius-md);
    }

    .tx-modal-header {
      padding: 0.85rem 0.9rem 0.75rem;
    }

    .tx-modal-body {
      padding: 0.85rem 0.9rem;
    }

    .tx-modal-footer {
      padding: 0.75rem 0.9rem 0.85rem;
    }

    .tx-modal-title {
      font-size: 1.04rem;
    }

    .kv-row {
      flex-wrap: wrap;
      gap: 0.15rem 0.5rem;
    }

    .kv-val {
      text-align: left;
      margin-left: auto;
    }
  }
</style>
