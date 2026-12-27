// 只影响 OMB 插槽。颜色跟随宿主主题，控件与插件管理页的小号按钮共用尺寸。
export const STYLE = String.raw`
[data-omb-ui="settings"] {
  --omb-text: var(--dsw-alias-label-primary);
  --omb-muted: var(--dsw-alias-label-secondary);
  --omb-rule: var(--dsw-alias-border-l2);
  --omb-line: var(--dsw-alias-border-l3, var(--omb-rule));
  --omb-field: var(--dsw-alias-bg-layer-1);
  --omb-subtle: var(--dsw-alias-bg-module-platform);
  --omb-primary: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
  --omb-focus: var(--dsw-alias-link, currentColor);
  --omb-radius: var(--dsw-radius-sm, 0.5rem);
  --omb-height: 1.75rem;
  container: omb-settings / inline-size;
  color: var(--omb-text);
  font-size: 0.8125rem;
  line-height: 1.5;
  text-align: start;
  min-inline-size: 0;
  overflow-wrap: anywhere;
}
[data-omb-ui] *, [data-omb-ui] *::before, [data-omb-ui] *::after { box-sizing: border-box; }
[data-omb-ui] .omb-card + .omb-card { margin-block-start: 1rem; }
[data-omb-ui] :is(.omb-title, .omb-section-title, .omb-row-title) { margin: 0; color: var(--omb-text); font-weight: 600; }
[data-omb-ui] .omb-title { font-size: 0.875rem; }
[data-omb-ui] .omb-section-title { font-size: 0.8125rem; }
[data-omb-ui] .omb-row-title { font-size: inherit; font-weight: 500; }
[data-omb-ui] :is(.omb-note, .omb-feedback, .omb-meta) { margin: 0; color: var(--omb-muted); font-size: 0.75rem; }
[data-omb-ui] .omb-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 1rem;
  padding-block: 0.625rem;
  border-block-end: 1px solid var(--omb-rule);
}
[data-omb-ui] .omb-db { padding-block-start: 0; }
[data-omb-ui] .omb-db .omb-title { flex: none; max-inline-size: 45%; }
[data-omb-ui] .omb-name, [data-omb-ui] .omb-meta {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-omb-ui] .omb-name { font-weight: 500; }
[data-omb-ui] .omb-row__copy, [data-omb-ui] .omb-actions, [data-omb-ui] .omb-filter {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-inline-size: 0;
}
[data-omb-ui] .omb-row__copy { flex: 1; }
[data-omb-ui] .omb-row__copy .omb-name { max-inline-size: 68%; flex-shrink: 0; }
[data-omb-ui] .omb-actions { flex-wrap: wrap; }
[data-omb-ui] .omb-confirm, [data-omb-ui] .omb-pagination { justify-content: end; padding-block-start: 0.5rem; }
[data-omb-ui] .omb-counter {
  display: inline-block;
  flex: none;
  min-inline-size: 1.25rem;
  padding-inline: 0.375rem;
  background: var(--omb-subtle);
  border-radius: 1rem;
  color: var(--omb-muted);
  text-align: center;
  font-weight: 500;
  font-size: 0.75rem;
  line-height: 1.25rem;
  font-variant-numeric: tabular-nums;
}
[data-omb-ui] :is(.omb-btn, .omb-select, .omb-input) {
  min-inline-size: 0;
  max-inline-size: 100%;
  min-block-size: var(--omb-height);
  padding: 0.1875rem 0.625rem;
  border: 1px solid var(--omb-line);
  border-radius: var(--omb-radius);
  background: var(--omb-field);
  color: var(--omb-text);
  font: inherit;
  font-size: 0.75rem;
  line-height: 1.125rem;
  cursor: pointer;
  transition: background-color 120ms ease-out, border-color 120ms ease-out, box-shadow 120ms ease-out;
}
[data-omb-ui] .omb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  font-weight: 500;
  background: transparent;
}
[data-omb-ui] .omb-btn--sm { flex: none; }
[data-omb-ui] .omb-btn > svg { flex: none; }
[data-omb-ui] .omb-btn--icon { inline-size: var(--omb-height); padding-inline: 0; font-size: 1.125rem; }
[data-omb-ui] .omb-btn--primary { border-color: transparent; background: var(--omb-primary); color: var(--dsw-alias-label-primary-foreground); }
[data-omb-ui] .omb-btn--ghost { border-color: transparent; color: var(--omb-muted); }
[data-omb-ui] .omb-card > .omb-row > .omb-btn { min-inline-size: min(7.125rem, 60%); }
@media (hover: hover) {
  [data-omb-ui] .omb-btn:not(:disabled, [aria-disabled="true"]):hover { background: var(--dsw-alias-interactive-bg-hover); }
  [data-omb-ui] .omb-btn--primary:not(:disabled, [aria-disabled="true"]):hover { background: var(--dsw-alias-button-primary-hover); }
  [data-omb-ui] :is(.omb-select, .omb-input):not(:disabled):hover { border-color: var(--omb-muted); }
  [data-omb-ui] .omb-disclosure > summary:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
[data-omb-ui] .omb-btn:not(:disabled, [aria-disabled="true"]):active { box-shadow: inset 0 0 0 2rem var(--dsw-alias-interactive-bg-active); }
[data-omb-ui] :is(.omb-btn, .omb-select, .omb-input):is(:disabled, [aria-disabled="true"]) { cursor: not-allowed; opacity: 0.52; }
[data-omb-ui] .omb-btn[aria-busy="true"] { cursor: progress; opacity: 0.8; }
[data-omb-ui] :is(.omb-btn, input, .omb-select, .omb-disclosure > summary, .omb-section-title):focus-visible {
  outline: 2px solid var(--omb-focus);
  outline-offset: 2px;
}
[data-omb-ui] .omb-picker {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.375rem;
  min-inline-size: 0;
  inline-size: min(100%, 18rem);
}
[data-omb-ui] .omb-mapped > .omb-actions { flex-wrap: nowrap; }
[data-omb-ui] .omb-filter { gap: 0.3125rem; }
[data-omb-ui] .omb-filter .omb-meta { flex: none; font-variant-numeric: tabular-nums; }
[data-omb-ui] .omb-input { flex: 1; inline-size: 0; cursor: text; }
[data-omb-ui] .omb-input::placeholder { color: var(--omb-muted); }
[data-omb-ui] .omb-select-wrap { position: relative; }
[data-omb-ui] .omb-select-wrap::after {
  content: "";
  position: absolute;
  pointer-events: none;
  inset-inline-end: 0.75rem;
  inset-block-start: 50%;
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-inline-end: 1.5px solid var(--omb-muted);
  border-block-end: 1.5px solid var(--omb-muted);
  transform: translateY(-75%) rotate(45deg);
}
[data-omb-ui] .omb-select-wrap:dir(rtl)::after { transform: translateY(-75%) rotate(-45deg); }
[data-omb-ui] .omb-select {
  appearance: none;
  display: block;
  inline-size: 100%;
  padding-inline-end: 2rem;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
[data-omb-ui] .omb-select[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
[data-omb-ui] .omb-select option { background-color: var(--omb-field); color: var(--omb-text); }
[data-omb-ui] .omb-select option:disabled { color: var(--omb-muted); }
body[data-ds-dark-theme] [data-omb-ui] :is(.omb-select, .omb-input, input[type="checkbox"]) { color-scheme: dark; }
[data-omb-ui] .omb-check { justify-content: start; cursor: pointer; }
[data-omb-ui] .omb-check input { margin: 0; flex: none; accent-color: var(--omb-primary); }
[data-omb-ui] .omb-check :is(.omb-name, .omb-meta) { white-space: normal; overflow-wrap: anywhere; }
[data-omb-ui] .omb-check .omb-meta { margin-inline-start: auto; }
[data-omb-ui] .omb-progress { display: block; inline-size: 100%; block-size: 0.25rem; accent-color: var(--omb-primary); }
[data-omb-ui] .omb-counts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(8rem, 100%), 1fr));
  gap: 0.375rem;
  margin: 0.75rem 0;
}
[data-omb-ui] .omb-counts > div {
  min-inline-size: 0;
  padding: 0.375rem 0.5rem;
  border-radius: var(--omb-radius);
  background: var(--omb-subtle);
}
[data-omb-ui] .omb-counts dt { color: var(--omb-muted); font-size: 0.75rem; }
[data-omb-ui] .omb-counts dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
[data-omb-ui] .omb-mapping { padding: 0; margin: 0.75rem 0; border: 0; min-inline-size: 0; }
[data-omb-ui] .omb-mapping legend { padding: 0; font-weight: 600; }
[data-omb-ui] .omb-disclosure { margin-block: 0.625rem; }
[data-omb-ui] .omb-disclosure > summary {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-block-size: var(--omb-height);
  padding-inline: 0.375rem;
  border-radius: var(--omb-radius);
  cursor: pointer;
  font-weight: 600;
  list-style: none;
}
[data-omb-ui] .omb-disclosure > summary::-webkit-details-marker { display: none; }
[data-omb-ui] .omb-disclosure > summary::after {
  content: "";
  margin-inline-start: auto;
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  flex: none;
  border-block-end: 1.5px solid var(--omb-muted);
  border-inline-end: 1.5px solid var(--omb-muted);
  transform: rotate(45deg);
}
[data-omb-ui] .omb-disclosure[open] > summary::after { transform: rotate(225deg); }
[data-omb-ui] .omb-disclosure[open] > summary { margin-block-end: 0.5rem; }
[data-omb-ui] .omb-waiting > summary { font-size: 0.875rem; }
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
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  margin-inline-end: 0.375rem;
  border-radius: 50%;
  background: var(--omb-muted);
}
[data-omb-ui] .omb-feedback[data-tone="good"]::before { background: var(--dsw-alias-state-success-primary); }
[data-omb-ui] .omb-feedback[data-tone="wait"]::before { background: var(--dsw-alias-state-warn-primary); }
[data-omb-ui] .omb-feedback[data-tone="error"]::before { background: var(--dsw-alias-state-error-primary); }
[data-omb-ui] .omb-status:not(:empty) { margin: 0; padding-block: 0.25rem; }
[data-omb-ui] .omb-status[data-tone="good"] { border-radius: 1rem; padding-inline: 0.625rem; background: var(--omb-subtle); color: var(--omb-text); }
[data-omb-ui] .omb-notes { margin-block: 0.75rem; }
@container omb-settings (max-width: 36rem) {
  [data-omb-ui] .omb-mapped { display: grid; grid-template-columns: minmax(0, 1fr); }
  [data-omb-ui] .omb-mapped .omb-picker { inline-size: 100%; }
  [data-omb-ui] .omb-mapped > .omb-actions { flex-wrap: wrap; }
  [data-omb-ui] .omb-mapped > .omb-actions .omb-picker { flex: 1 1 min(11rem, 100%); }
}
@media (pointer: coarse) {
  [data-omb-ui="settings"] { --omb-height: 2.5rem; }
  [data-omb-ui] :is(.omb-select, .omb-input) { font-size: 1rem; }
}
@media (forced-colors: active) {
  [data-omb-ui] .omb-select { appearance: auto; }
  [data-omb-ui] .omb-select-wrap::after { display: none; }
  [data-omb-ui] .omb-btn { border-color: currentColor; }
}
@media (prefers-reduced-motion: reduce) {
  [data-omb-ui] :is(.omb-btn, .omb-select, .omb-input) { transition: none; }
}
`
