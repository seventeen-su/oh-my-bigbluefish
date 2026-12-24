// Compact settings sections, ruled rows and status dots follow the settings layout.
export const STYLE = String.raw`
[data-omb-ui] {
  --omb-text: var(--dsw-alias-label-primary);
  --omb-muted: var(--dsw-alias-label-secondary);
  --omb-border: var(--dsw-alias-border-l2);
  --omb-field: var(--dsw-alias-bg-layer-1);
  --omb-primary: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
  --omb-ink: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base));
  --omb-focus: var(--dsw-alias-link, currentColor);
  --omb-ease: cubic-bezier(0.23, 1, 0.32, 1);
  color: var(--omb-text);
  font-size: 0.8125rem;
  line-height: 1.5;
  text-align: start;
  min-inline-size: 0;
}
[data-omb-ui] *, [data-omb-ui] *::before, [data-omb-ui] *::after { box-sizing: border-box; }
[data-omb-ui] .omb-card + .omb-card { margin-block-start: 1.25rem; }
[data-omb-ui] :is(.omb-title, .omb-section-title, .omb-row-title) { margin: 0; font-weight: 600; }
[data-omb-ui] .omb-title { font-size: 0.875rem; margin-block-end: 0.25rem; }
[data-omb-ui] .omb-section-title { font-size: 0.8125rem; margin-block-end: 0.375rem; }
[data-omb-ui] .omb-row-title { display: block; font-size: inherit; }
[data-omb-ui] .omb-note,
[data-omb-ui] .omb-feedback { margin: 0; color: var(--omb-muted); font-size: 0.75rem; overflow-wrap: anywhere; }
[data-omb-ui] .omb-note + .omb-note { margin-block-start: 0.25rem; }
[data-omb-ui] .omb-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.625rem;
  padding-block: 0.75rem;
  min-block-size: 3.75rem;
  border-block-end: 1px solid var(--omb-border);
}
[data-omb-ui] .omb-row__copy { flex: 1 1 10rem; min-inline-size: 0; overflow-wrap: anywhere; }
[data-omb-ui] .omb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; min-inline-size: 0; }
[data-omb-ui] .omb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  max-inline-size: 100%;
  padding: 0.25rem 0.625rem;
  border: 1px solid var(--omb-border);
  border-radius: 0.5rem;
  background: var(--omb-field);
  color: var(--omb-text);
  font: inherit;
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms var(--omb-ease), border-color 120ms var(--omb-ease), transform 100ms var(--omb-ease);
}
[data-omb-ui] .omb-btn--sm { min-block-size: 1.75rem; }
[data-omb-ui] .omb-btn--primary { border-color: transparent; background: var(--omb-primary); color: var(--omb-ink); }
[data-omb-ui] .omb-btn--ghost { border-color: transparent; background: transparent; color: var(--omb-muted); }
[data-omb-ui] :is(.omb-btn, .omb-select):not(:disabled, [aria-disabled="true"]):hover {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3, var(--omb-border));
}
[data-omb-ui] .omb-btn--primary:not([aria-disabled="true"]):hover {
  background: var(--dsw-alias-button-primary-hover, var(--omb-primary));
  border-color: transparent;
}
[data-omb-ui] .omb-btn:not([aria-disabled="true"]):active { transform: translateY(1px); }
[data-omb-ui] :is(.omb-btn, .omb-select):is(:disabled, [aria-disabled="true"]) { cursor: not-allowed; opacity: 0.55; }
[data-omb-ui] .omb-btn[aria-busy="true"] { cursor: progress; }
[data-omb-ui] :is(.omb-btn, .omb-select, .omb-disclosure > summary, .omb-section-title):focus-visible {
  outline: 2px solid var(--omb-focus);
  outline-offset: 2px;
}
[data-omb-ui] .omb-select {
  inline-size: min(100%, 19rem);
  min-inline-size: 0;
  min-block-size: 1.75rem;
  padding: 0.25rem 0.5rem;
  border: 1px solid var(--omb-border);
  border-radius: 0.5rem;
  background: var(--omb-field);
  color: var(--omb-text);
  font: inherit;
  font-size: 0.75rem;
}
body[data-ds-dark-theme] [data-omb-ui] .omb-select { color-scheme: dark; }
[data-omb-ui] .omb-counts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(7.5rem, 100%), 1fr));
  gap: 0.5rem;
  margin: 0.75rem 0;
}
[data-omb-ui] .omb-counts > div {
  min-inline-size: 0;
  overflow-wrap: anywhere;
  padding: 0.375rem 0.5rem;
  border-radius: 0.5rem;
  background: var(--dsw-alias-bg-module-platform);
}
[data-omb-ui] .omb-counts dt { color: var(--omb-muted); font-size: 0.75rem; }
[data-omb-ui] .omb-counts dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
[data-omb-ui] .omb-mapping { padding: 0; margin: 0.75rem 0; border: 0; min-inline-size: 0; }
[data-omb-ui] .omb-mapping legend { padding: 0; font-weight: 600; }
[data-omb-ui] .omb-disclosure { margin-block: 0.75rem; }
[data-omb-ui] .omb-disclosure > summary { cursor: pointer; font-weight: 600; }
[data-omb-ui] .omb-disclosure[open] > summary { margin-block-end: 0.5rem; }
[data-omb-ui] .omb-pagination { padding-block-start: 0.5rem; }
[data-omb-ui] .omb-warnings {
  border-inline-start: 2px solid var(--dsw-alias-state-warn-primary);
  margin-block: 0.75rem;
  padding-inline-start: 0.625rem;
}
[data-omb-ui] .omb-warnings ul { margin: 0.25rem 0; padding-inline-start: 1.125rem; }
[data-omb-ui] .omb-feedback:not(:empty) { margin-block: 0.5rem; }
[data-omb-ui] .omb-feedback:not(:empty)::before {
  content: "";
  display: inline-block;
  inline-size: 0.5rem;
  block-size: 0.5rem;
  margin-inline-end: 0.5rem;
  border-radius: 50%;
  background: var(--omb-muted);
}
[data-omb-ui] .omb-feedback[data-tone="good"]::before { background: var(--dsw-alias-state-success-primary); }
[data-omb-ui] .omb-feedback[data-tone="wait"]::before { background: var(--dsw-alias-state-warn-primary); }
[data-omb-ui] .omb-feedback[data-tone="error"]::before { background: var(--dsw-alias-state-error-primary); }
[data-omb-ui] .omb-notes { margin-block: 0.75rem; }
[data-omb-ui] .omb-notes bdi { overflow-wrap: anywhere; }
@media (prefers-reduced-motion: reduce) {
  [data-omb-ui] .omb-btn { transition: none; }
  [data-omb-ui] .omb-btn:not([aria-disabled="true"]):active { transform: none; }
}
`
