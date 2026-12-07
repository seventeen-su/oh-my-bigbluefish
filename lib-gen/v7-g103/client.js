/*! oh-my-bigbluefish v7.6.5 — 插件页浏览器半侧（scripts/build-v7.mjs 生成，勿手改）。入口 plugin/v7/client.ts */
"use strict";
(() => {
  // plugin/v7/client.ts
  var NS = "oh-my-bigbluefish";
  var EXPORT_ENDPOINT = "/omb/transfer/export";
  var IMPORT_ENDPOINT = "/omb/transfer/import";
  var MAX_FILE_BYTES = 60 * 1024 * 1024;
  var DICT = {
    zh: {
      title: "长期记忆迁移",
      hint: "导出只包含知识、属性、链、链接、证据与向量；会话、审计与看板不导出。导入前会先预览并以事务写入，不覆盖现有实体。",
      export: "导出数据库",
      import: "导入数据库",
      working: "处理中…",
      exportDone: "快照已开始下载。",
      previewTitle: "导入预览",
      target: "目标工作区",
      skip: "跳过",
      total: "实体",
      attributes: "属性",
      links: "链接",
      members: "链成员",
      evidence: "证据",
      embedding: "向量",
      reused: "复用",
      remapped: "重映射",
      skipped: "跳过",
      confirm: "确认导入",
      cancel: "取消",
      imported: "导入完成",
      backup: "导入前备份",
      noTarget: "没有可绑定的目标工作区；请先打开一次目标项目，或只导入全局记忆。",
      fileTooLarge: "文件超过 60 MiB（请求体上限 64 MiB，预留信封余量）。",
      invalidFile: "不是合法的 OMB 快照 JSON。",
      network: "请求失败，请确认插件页与 OMB 在同一 DSH 实例。"
    },
    en: {
      title: "Long-term memory transfer",
      hint: "The snapshot contains knowledge, attributes, chains, links, evidence and vectors only. Sessions, audits and boards are excluded. Import is previewed and transactional, and never overwrites existing entities.",
      export: "Export database",
      import: "Import database",
      working: "Working…",
      exportDone: "The snapshot download has started.",
      previewTitle: "Import preview",
      target: "Target workspace",
      skip: "Skip",
      total: "Entities",
      attributes: "Attributes",
      links: "Links",
      members: "Chain members",
      evidence: "Evidence",
      embedding: "Embeddings",
      reused: "Reused",
      remapped: "Remapped",
      skipped: "Skipped",
      confirm: "Confirm import",
      cancel: "Cancel",
      imported: "Import complete",
      backup: "Pre-import backup",
      noTarget: "No target workspace is available. Open the target project once, or import global memories only.",
      fileTooLarge: "The file exceeds 60 MiB (the request body caps at 64 MiB).",
      invalidFile: "The file is not a valid OMB snapshot JSON.",
      network: "The request failed. Make sure this page and OMB run in the same DSH instance."
    }
  };
  var STYLE = String.raw`
[data-omb-ui] {
  --omb-text: var(--dsw-alias-label-primary, #17181a);
  --omb-text-2: var(--dsw-alias-label-secondary, #51545a);
  --omb-text-3: var(--dsw-alias-label-tertiary, #6b6e75);
  --omb-border: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  --omb-border-strong: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  --omb-field: var(--dsw-alias-bg-layer-1, #ffffff);
  --omb-brand: var(--dsw-alias-brand-primary, #17181a);
  --omb-brand-ink: var(--dsw-alias-bg-base, #ffffff);
  --omb-hover: var(--dsw-alias-interactive-bg-hover, rgba(20, 22, 26, 0.06));
  --omb-danger: var(--dsw-alias-state-error-primary, #c62828);
  --omb-radius: 12px;
  --omb-radius-sm: 8px;
  --omb-ease: cubic-bezier(0.23, 1, 0.32, 1);
  --omb-fast: 120ms;
  color: var(--omb-text);
  font-family: var(--dsw-font-family, system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif);
  font-size: 0.8125rem;
  line-height: 1.5;
  text-align: start;
}
[data-omb-ui] *,
[data-omb-ui] *::before,
[data-omb-ui] *::after { box-sizing: border-box; }
[data-omb-ui].omb-settings { display: flex; flex-direction: column; gap: 1rem; min-inline-size: 0; padding-block-start: 1rem; }
[data-omb-ui] .omb-card { display: flex; flex-direction: column; gap: 0.75rem; min-inline-size: 0; padding: 0; border: 0; background: transparent; }
[data-omb-ui] .omb-card__title { margin: 0; color: var(--omb-text-2); font-size: 0.75rem; font-weight: 600; line-height: 1.125rem; letter-spacing: 0.04em; }
[data-omb-ui] .omb-hint { margin: 0; color: var(--omb-text-3); font-size: 0.75rem; line-height: 1.125rem; }
[data-omb-ui] .omb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
[data-omb-ui] .omb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  block-size: 1.875rem;
  padding: 0 0.625rem;
  border: 1px solid var(--omb-border);
  border-radius: var(--omb-radius-sm);
  background: var(--omb-field);
  color: var(--omb-text);
  font: inherit;
  font-size: 0.75rem;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--omb-fast) var(--omb-ease), border-color var(--omb-fast) var(--omb-ease),
    transform 100ms var(--omb-ease);
}
[data-omb-ui] .omb-btn:hover:not(:disabled) { border-color: var(--omb-border-strong); background: var(--omb-hover); }
[data-omb-ui] .omb-btn:active:not(:disabled) { transform: translateY(1px); }
[data-omb-ui] .omb-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--omb-brand)); outline-offset: 2px; }
[data-omb-ui] .omb-btn:disabled { cursor: not-allowed; opacity: 0.5; }
[data-omb-ui] .omb-btn--primary { border-color: transparent; background: var(--omb-brand); color: var(--omb-brand-ink); }
[data-omb-ui] .omb-btn--primary:hover:not(:disabled) { border-color: transparent; background: var(--dsw-alias-button-primary-hover, var(--omb-brand)); }
[data-omb-ui] .omb-btn--ghost { border-color: transparent; background: transparent; color: var(--omb-text-2); }
[data-omb-ui] .omb-btn--ghost:hover:not(:disabled) { background: var(--omb-hover); color: var(--omb-text); }
[data-omb-ui] .omb-btn--sm { block-size: 1.75rem; padding: 0 0.625rem; font-size: 0.75rem; }
[data-omb-ui] .omb-error { margin: 0; color: var(--omb-danger); font-size: 0.75rem; line-height: 1.5; }
[data-omb-ui] .omb-grid { display: flex; flex-direction: column; gap: 0.5rem; }
[data-omb-ui] .omb-row { display: flex; align-items: center; flex-wrap: wrap; gap: 0.5rem; }
[data-omb-ui] .omb-label { min-inline-size: 9rem; color: var(--omb-text-2); font-size: 0.75rem; }
[data-omb-ui] .omb-select { min-inline-size: 14rem; block-size: 1.75rem; padding: 0 0.5rem; border: 1px solid var(--omb-border); border-radius: var(--omb-radius-sm); background: var(--omb-field); color: var(--omb-text); font: inherit; font-size: 0.75rem; }
[data-omb-ui] .omb-summary { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; margin: 0; color: var(--omb-text-2); font-size: 0.75rem; }
[data-omb-ui] .omb-summary b { color: var(--omb-text); font-weight: 600; }
[data-omb-ui] .omb-backup { margin: 0; color: var(--omb-text-3); font-size: 0.75rem; overflow-wrap: anywhere; }
@media (prefers-reduced-motion: reduce) {
  [data-omb-ui] .omb-btn { transition: none; }
  [data-omb-ui] .omb-btn:active:not(:disabled) { transform: none; }
}
`;
  function errorText(value) {
    if (typeof value === "object" && value !== null) {
      const record = value;
      if (typeof record.error === "string" && record.error.length > 0) return record.error;
      if (typeof record.detail === "string" && record.detail.length > 0) return record.detail;
      return "请求失败";
    }
    return typeof value === "string" && value.length > 0 ? value : "请求失败";
  }
  function failureText(cause, fallback) {
    if (cause instanceof TypeError || typeof DOMException !== "undefined" && cause instanceof DOMException) return fallback;
    return cause instanceof Error && cause.message.length > 0 ? cause.message : fallback;
  }
  async function responseJson(response) {
    const text = await response.text();
    try {
      return text.length === 0 ? { error: response.statusText || `HTTP ${response.status}` } : JSON.parse(text);
    } catch {
      return { error: text };
    }
  }
  function createPanel(React, t) {
    const h = React.createElement;
    return function TransferPanel(props) {
      const [busy, setBusy] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [message, setMessage] = React.useState(null);
      const [preview, setPreview] = React.useState(null);
      const [result, setResult] = React.useState(null);
      const [mapping, setMapping] = React.useState({});
      const snapshotRef = React.useRef(null);
      const fileRef = React.useRef(null);
      const exportNow = async () => {
        setBusy("export");
        setError(null);
        setMessage(null);
        try {
          const response = await fetch(EXPORT_ENDPOINT, { method: "GET", credentials: "same-origin" });
          if (!response.ok) throw new Error(errorText(await responseJson(response)));
          const blob = await response.blob();
          const disposition = response.headers.get("content-disposition") ?? "";
          const match = /filename="([^"]+)"/u.exec(disposition);
          const name = match?.[1] ?? `omb-portable-${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}.json`;
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = name;
          anchor.style.display = "none";
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 1e3);
          setMessage(t("exportDone"));
        } catch (cause) {
          setError(failureText(cause, t("network")));
        } finally {
          setBusy(null);
        }
      };
      const pickFile = () => {
        setError(null);
        setMessage(null);
        setResult(null);
        fileRef.current?.click();
      };
      const previewFile = async (file) => {
        setPreview(null);
        setResult(null);
        setMapping({});
        if (file.size > MAX_FILE_BYTES) {
          setError(t("fileTooLarge"));
          return;
        }
        setBusy("preview");
        try {
          const text = await file.text();
          let snapshot;
          try {
            snapshot = JSON.parse(text);
          } catch {
            setError(t("invalidFile"));
            return;
          }
          snapshotRef.current = snapshot;
          const response = await fetch(IMPORT_ENDPOINT, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ snapshot, dryRun: true })
          });
          const body = await responseJson(response);
          if (!response.ok) throw new Error(errorText(body));
          const next = body;
          setPreview(next);
          const initial = {};
          for (const project of next.projects) initial[project.ref] = project.matchedWorkspaceId ?? "";
          setMapping(initial);
          setMessage(null);
        } catch (cause) {
          setError(failureText(cause, t("network")));
        } finally {
          setBusy(null);
        }
      };
      const applyImport = async () => {
        if (snapshotRef.current === null) return;
        setBusy("import");
        setError(null);
        try {
          const resolved = {};
          for (const [ref, value] of Object.entries(mapping)) resolved[ref] = value.length === 0 ? null : value;
          const response = await fetch(IMPORT_ENDPOINT, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ snapshot: snapshotRef.current, dryRun: false, mapping: resolved })
          });
          const body = await responseJson(response);
          if (!response.ok) throw new Error(errorText(body));
          setResult(body);
          setPreview(null);
          snapshotRef.current = null;
        } catch (cause) {
          setError(failureText(cause, t("network")));
        } finally {
          setBusy(null);
        }
      };
      const cancelPreview = () => {
        setPreview(null);
        setError(null);
        snapshotRef.current = null;
      };
      const actionButton = (label, onClick, disabled, primary = false) => h("button", {
        type: "button",
        className: primary ? "omb-btn omb-btn--sm omb-btn--primary" : "omb-btn omb-btn--sm",
        disabled,
        onClick
      }, label);
      const projectRows = preview === null ? [] : preview.projects.map((project) => h(
        "div",
        {
          key: project.ref,
          className: "omb-row"
        },
        h(
          "span",
          { className: "omb-label", title: project.projectId },
          `${project.rootHint} (${project.ref})`
        ),
        h(
          "select",
          {
            className: "omb-select",
            "aria-label": `${project.rootHint} (${project.ref})`,
            value: mapping[project.ref] ?? "",
            onChange: (event) => {
              setMapping((previous) => ({ ...previous, [project.ref]: event.target.value }));
            }
          },
          h("option", { value: "" }, t("skip")),
          preview.targetProjects.map((candidate) => h("option", {
            key: candidate.workspaceId,
            value: candidate.workspaceId
          }, `${candidate.rootHint} · ${candidate.projectId}`))
        )
      ));
      const summary = (counts) => h(
        "p",
        {
          className: "omb-summary",
          role: "status",
          "aria-live": "polite"
        },
        h("span", null, `${t("total")} `, h("b", null, String(counts.entities))),
        h("span", null, `${t("attributes")} `, h("b", null, String(counts.attributes))),
        h("span", null, `${t("links")} `, h("b", null, String(counts.links))),
        h("span", null, `${t("members")} `, h("b", null, String(counts.chainMembers))),
        h("span", null, `${t("evidence")} `, h("b", null, String(counts.evidence))),
        h("span", null, `${t("embedding")} `, h("b", null, String(counts.embeddings))),
        h("span", null, `${t("reused")} `, h("b", null, String(counts.reusedEntities))),
        h("span", null, `${t("remapped")} `, h("b", null, String(counts.remappedEntities))),
        h("span", null, `${t("skipped")} `, h("b", null, String(counts.skippedEntities)))
      );
      if (props.view === "summary") return null;
      return h(
        "div",
        { "data-omb-ui": "settings", "data-omb-settings": "1", className: "omb-settings" },
        h("style", null, STYLE),
        h(
          "section",
          { className: "omb-card" },
          h("h3", { className: "omb-card__title" }, t("title")),
          h("p", { className: "omb-hint" }, t("hint")),
          h(
            "div",
            { className: "omb-actions" },
            actionButton(busy === "export" ? t("working") : t("export"), () => {
              void exportNow();
            }, busy !== null),
            actionButton(busy === "preview" ? t("working") : t("import"), pickFile, busy !== null),
            h("input", {
              ref: fileRef,
              type: "file",
              accept: "application/json,.json",
              style: { display: "none" },
              onChange: (event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file !== void 0) void previewFile(file);
              }
            })
          ),
          error === null ? null : h("p", { className: "omb-error", role: "alert" }, error),
          message === null ? null : h("p", { className: "omb-hint", role: "status", "aria-live": "polite" }, message)
        ),
        preview === null ? null : h(
          "section",
          { className: "omb-card" },
          h("h3", { className: "omb-card__title" }, t("previewTitle")),
          summary(preview.counts),
          h("div", { className: "omb-grid" }, projectRows),
          preview.projects.some((project) => (mapping[project.ref] ?? "").length === 0) ? h("p", { className: "omb-hint" }, t("noTarget")) : null,
          preview.warnings.length === 0 ? null : h("p", { className: "omb-hint" }, preview.warnings.join("；")),
          h(
            "div",
            { className: "omb-actions" },
            actionButton(busy === "import" ? t("working") : t("confirm"), () => {
              void applyImport();
            }, busy !== null, true),
            h("button", { type: "button", className: "omb-btn omb-btn--sm omb-btn--ghost", disabled: busy !== null, onClick: cancelPreview }, t("cancel"))
          )
        ),
        result === null ? null : h(
          "section",
          { className: "omb-card" },
          h("h3", { className: "omb-card__title" }, t("imported")),
          summary(result.counts),
          result.warnings.length === 0 ? null : h("p", { className: "omb-hint" }, result.warnings.join("；")),
          result.backupPath === void 0 ? null : h("p", { className: "omb-backup" }, `${t("backup")}: ${result.backupPath}`)
        )
      );
    };
  }
  function applyClient(ctx, React) {
    const locale = ctx.locale;
    if (locale !== void 0) {
      ctx.effect(() => locale.register(NS, { zh: DICT.zh, en: DICT.en }), "oh-my-bigbluefish: transfer dictionaries");
    }
    const Panel = createPanel(React, (key) => {
      const translated = locale?.bind(NS)(key);
      return translated !== void 0 && translated !== key ? translated : DICT.zh[key];
    });
    ctx.effect(
      () => ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
        name: "plugins.bundle.config",
        key: "oh-my-bigbluefish",
        locale: NS
      }, Panel)),
      "oh-my-bigbluefish: transfer settings page"
    );
  }
  var loader = globalThis.__ModuleLoader__;
  if (loader === void 0) throw new Error("oh-my-bigbluefish: window.__ModuleLoader__ is missing");
  loader.load({
    id: "oh-my-bigbluefish",
    factory: (require2) => ({
      inject: ["slots", "locale"],
      apply: (ctx) => applyClient(ctx, require2("react"))
    })
  });
})();
