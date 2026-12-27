/*! oh-my-bigbluefish v7.10.4 — 插件页浏览器半侧（scripts/build-v7.mjs 生成，勿手改）。入口 plugin/v7/client.ts */
"use strict";
(() => {
  // plugin/v7/client/copy.ts
  var zh = {
    databaseTitle: "数据库结构",
    databaseChecking: "检查中…",
    databaseReady: "已就绪",
    eventsOffline: "实时更新已断开。网络恢复或返回本页时将重新连接。",
    databasePending: "有待应用的数据库迁移，请查看 OMB 状态了解进度。",
    databaseWaitingAgents: "有 Agent 正在运行或即将运行。它们会继续工作，OMB 会在宿主空闲后自动升级数据库。",
    databaseWaitingHost: "暂不能确认 Agent 全部空闲，OMB 尚未执行升级。",
    databaseUpgradeRetrying: "数据库暂时忙，OMB 会在空闲时自动重试。",
    databaseUpgradeRunning: "OMB 正在后台升级数据库，完成并通过校验后将恢复记忆服务。",
    databaseUpgradeFailed: "OMB 未能自动完成数据库升级，请查看 OMB 状态中的原因。",
    databaseUpgradeNotConfigured: "宿主缺少独立的迁移连接，OMB 无法自动升级此数据库。",
    databasePermissionsMissing: "数据库结构已就绪，但运行角色缺少必要的读写权限。",
    databasePendingFiles: "待应用的迁移",
    databaseConflict: "数据库结构或迁移记录与此版本不一致。请联系管理员核对目标数据库、权限和 OMB 版本。",
    databaseUnavailable: "宿主无法检查数据库结构。请检查数据库配置、连接和权限。",
    databaseStatusUnknown: "无法取得数据库状态，请检查 OMB 是否已启用、宿主是否可访问。",
    databaseVersionMismatch: "此页面的 OMB 版本与宿主不一致。请重新加载页面后再检查。",
    title: "记忆快照",
    exportTitle: "导出快照",
    downloadButton: "下载 JSON",
    importTitle: "导入快照",
    chooseFile: "选择 JSON",
    findTarget: "搜索工作区或 ID",
    targetMatches: "{count} 项",
    download: "正在准备下载…",
    reading: "正在读取快照…",
    previewing: "正在计算只读导入预览…",
    importing: "正在备份并处理导入，请等待结果…",
    exportDone: "快照已开始下载。文件包含记忆正文，请妥善保管。",
    previewTitle: "导入预览",
    previewReady: "预览已就绪",
    previewChanged: "部分目标不可用，请重新选择。",
    previewRechecked: "计划已重新核验，请核对目标和数量后再确认。",
    changedPages: "目标有变化的页码：{pages}",
    destinations: "目标工作区",
    destinationFor: "{project} 的目标工作区",
    noDestinations: "没有可用的目标工作区。请先打开目标项目。",
    waitForWorkspace: "等待匹配工作区",
    skipProject: "跳过该项目",
    legacySkipHint: "当前宿主不支持等待迁移。未分配工作区的项目会跳过。",
    reviewRequired: "正在核对所选目标…",
    confirmImport: "确认导入",
    confirmRecovery: "确认恢复迁移",
    cancelPreview: "取消预览",
    previewCancelled: "已关闭预览。",
    resultTitle: "导入结果",
    importDone: "导入已处理完毕。",
    importQueued: "导入已处理，有记忆正在等待工作区。",
    queuedSubset: "进入等待的实体计入新增实体，但分配工作区之前不参与正常召回。",
    viewWaiting: "查看等待迁移",
    backup: "宿主上的导入前备份：",
    warnings: "注意事项",
    newEntities: "新增实体",
    reusedEntities: "复用实体",
    remappedEntities: "重映射实体",
    skippedEntities: "跳过实体",
    queuedEntities: "进入等待的实体",
    recoveredEntities: "恢复迁移的实体",
    attributes: "属性",
    links: "链接",
    chainMembers: "链成员",
    evidence: "证据",
    embeddings: "向量",
    skippedLinks: "跳过链接",
    skippedEvidence: "跳过证据",
    page: "第 {page} / {total} 页",
    previousPage: "上一页",
    nextPage: "下一页",
    waitingTitle: "等待迁移",
    legacyTitle: "核对旧版导入记录",
    legacyChoose: "选择当时的工作区",
    legacyInspect: "查看候选",
    legacyLoading: "正在核对旧版导入记录…",
    legacySaving: "正在备份并移入等待区…",
    legacyEmpty: "这一页没有可核验的旧记录。其他记录保持原样。",
    legacyWarning: "旧导入证据不能证明归属。只勾选同一项目的记录，确认后将先备份，再移出原工作区并暂停召回。",
    legacyConfirm: "确认移入等待区",
    legacyQueued: "已移入等待区，请为新批次保存目标。",
    legacyBatch: "刚核对的批次",
    manualTarget: "等待手动指定",
    waitingStale: "列表暂不可写，重新展开后将再次核对。",
    migrationBusy: "宿主目前忙碌，后台任务将在空闲时处理。",
    migrationDisabled: "当前宿主未启用自动分配任务。",
    migrationUnavailable: "当前宿主无法判断是否空闲，后台任务暂不分配。",
    waitingEmpty: "没有等待工作区的项目。",
    waitingLoading: "正在读取等待列表…",
    waitingSaving: "正在保存目标工作区…",
    waitingSaved: "目标已保存。",
    waitingConflict: "目标或剩余条数已变化。已撤下冲突的选择，请核对后重新选择。",
    pendingMemoryCount: "{count} 个等待中的实体",
    automaticTarget: "自动匹配",
    savedTargetMissing: "已指定的工作区当前不可选（{id}）",
    saveDestination: "保存目标",
    saveDestinationFor: "保存目标（{project}）",
    recoveryTitle: "恢复早先的迁移（高级）",
    recoveryWorkspace: "之前误导入的工作区",
    standardImport: "不恢复，执行常规导入",
    recoveryActive: "恢复来源：{workspace}。符合条件的记忆进入等待后，分配之前不参与原工作区的普通召回。",
    recoveryEmpty: "未找到符合条件的未改动实体，没有可恢复的记录。",
    fileTooLarge: "文件超过 64 MiB 的上传限制。",
    fileUnreadable: "无法读取所选文件。请检查文件是否仍可访问，然后重新选择。",
    invalidFile: "所选内容不是有效的 OMB 快照。",
    unsupportedFormat: "当前 OMB 不支持这个快照格式。",
    ownerRequired: "需要使用已认证的 DSH 所有者身份执行迁移。",
    originMismatch: "请求与当前 DSH 实例的来源不一致。",
    schemaMismatch: "目标数据库的迁移与快照不兼容。请先核对两端的 OMB 版本与数据库迁移。",
    concurrentConflict: "目标数据库已变更，本次未提交。",
    planChanged: "迁移计划已变更，本次未提交。",
    destinationUnavailable: "所选工作区已不可用或不适用于此迁移，请重新选择。",
    waitingGroupAbsent: "等待项目已变更或已处理，本次未保存。",
    snapshotTooLarge: "快照超过宿主可处理的上限。",
    exportTooLarge: "快照超过宿主的下载上限，未生成下载。",
    backupTooLarge: "导入前备份超过宿主限制，未执行导入。",
    transferUnavailable: "当前宿主未提供 OMB 迁移接口。请检查插件与数据库是否已就绪。",
    waitingUnavailable: "当前宿主不提供等待列表。请检查是否已升级并启用待迁移功能。",
    requestFailed: "无法完成请求。请检查网络和当前 DSH 实例是否可用。",
    requestRejected: "宿主拒绝了此请求。",
    transferBusy: "其他迁移操作正在进行，请稍后再试。",
    invalidResponse: "宿主返回的内容不是预期的 OMB 响应。",
    importUnknown: "未能确认导入结果，宿主可能仍在处理或已写入。请先核对等待区和现有记录，再重新选择文件。",
    assignmentUnknown: "未能确认操作是否已提交。请核对等待区后再操作。"
  };
  var en = {
    databaseTitle: "Database schema",
    databaseChecking: "Checking…",
    databaseReady: "Ready",
    eventsOffline: "Live updates disconnected. Reconnecting when online or when you return to this page.",
    databasePending: "Database migrations are pending. See OMB status for progress.",
    databaseWaitingAgents: "Agents are running or about to run. They can keep working; OMB will upgrade the database when the host is idle.",
    databaseWaitingHost: "OMB could not verify that all Agents were idle, so it has not started the upgrade.",
    databaseUpgradeRetrying: "The database is temporarily busy. OMB will retry while the host is idle.",
    databaseUpgradeRunning: "OMB is upgrading the database in the background. Memory service will resume after verification.",
    databaseUpgradeFailed: "OMB could not complete the automatic upgrade. See OMB status for the reason.",
    databaseUpgradeNotConfigured: "This host has no separate migration connection, so OMB cannot upgrade this database automatically.",
    databasePermissionsMissing: "The database schema is ready, but the runtime role lacks required access.",
    databasePendingFiles: "Pending migrations",
    databaseConflict: "The database schema or migration history does not match this version. Ask an administrator to verify the database, permissions, and OMB version.",
    databaseUnavailable: "The host could not check the database schema. Check the database settings, connection, and permissions.",
    databaseStatusUnknown: "Could not verify database status. Check that OMB is enabled and the host is reachable.",
    databaseVersionMismatch: "The OMB version on this page does not match the host. Reload the page before checking again.",
    title: "Memory snapshots",
    exportTitle: "Export a snapshot",
    downloadButton: "Download JSON",
    importTitle: "Import a snapshot",
    chooseFile: "Choose JSON",
    findTarget: "Search workspaces or IDs",
    targetMatches: "{count} found",
    download: "Preparing the download…",
    reading: "Reading the snapshot…",
    previewing: "Preparing a read-only import preview…",
    importing: "Backing up and processing the import. Wait here for the result…",
    exportDone: "Download started. Keep the file safe: it contains your memories.",
    previewTitle: "Import preview",
    previewReady: "Preview ready",
    previewChanged: "Some destinations are unavailable. Select them again.",
    previewRechecked: "Plan rechecked. Review the destinations and counts before confirming.",
    changedPages: "Destinations changed on pages: {pages}",
    destinations: "Destination workspaces",
    destinationFor: "Destination workspace for {project}",
    noDestinations: "No destination workspaces available. Open the target project first.",
    waitForWorkspace: "Wait for a matching workspace",
    skipProject: "Skip this project",
    legacySkipHint: "This host does not queue migrations. Projects without a destination workspace will be skipped.",
    reviewRequired: "Checking destinations…",
    confirmImport: "Confirm import",
    confirmRecovery: "Confirm migration recovery",
    cancelPreview: "Cancel preview",
    previewCancelled: "Preview dismissed.",
    resultTitle: "Import result",
    importDone: "The import has been processed.",
    importQueued: "The import has been processed. Some memories are waiting for a workspace.",
    queuedSubset: "The new entity count includes newly queued entities. Those entities are not available for normal recall until assigned.",
    viewWaiting: "View waiting migrations",
    backup: "Pre-import backup on the host:",
    warnings: "Things to review",
    newEntities: "New entities",
    reusedEntities: "Reused entities",
    remappedEntities: "Remapped entities",
    skippedEntities: "Skipped entities",
    queuedEntities: "Newly queued entities",
    recoveredEntities: "Entities recovered for migration",
    attributes: "Attributes",
    links: "Links",
    chainMembers: "Chain members",
    evidence: "Evidence",
    embeddings: "Embeddings",
    skippedLinks: "Skipped links",
    skippedEvidence: "Skipped evidence",
    page: "Page {page} of {total}",
    previousPage: "Previous page",
    nextPage: "Next page",
    waitingTitle: "Waiting migrations",
    legacyTitle: "Review earlier imports",
    legacyChoose: "Select the previous workspace",
    legacyInspect: "Review candidates",
    legacyLoading: "Checking earlier imports…",
    legacySaving: "Backing up and moving memories to the waiting list…",
    legacyEmpty: "No verifiable records on this page. Other records remain unchanged.",
    legacyWarning: "Import evidence does not prove ownership. Select only memories that belong together. After a backup, selected items leave the old workspace and stop appearing in recall.",
    legacyConfirm: "Confirm move to waiting list",
    legacyQueued: "Memories moved to the waiting list. Save a destination for the new batch.",
    legacyBatch: "Last reviewed batch",
    manualTarget: "Awaiting manual assignment",
    waitingStale: "Changes are disabled. Reopen the list to check again.",
    migrationBusy: "The host is busy. The background job runs when the host is idle.",
    migrationDisabled: "Automatic assignment is disabled on this host.",
    migrationUnavailable: "The host cannot currently determine when it is idle. Background assignment is paused.",
    waitingEmpty: "No projects are waiting for a workspace.",
    waitingLoading: "Loading waiting migrations…",
    waitingSaving: "Saving the destination workspace…",
    waitingSaved: "Destination saved.",
    waitingConflict: "Destinations or counts changed. Conflicting selections were cleared. Review and choose again.",
    pendingMemoryCount: "{count} waiting entities",
    automaticTarget: "Match automatically",
    savedTargetMissing: "Previously selected workspace is unavailable ({id})",
    saveDestination: "Save destination",
    saveDestinationFor: "Save destination for {project}",
    recoveryTitle: "Recover an earlier migration (advanced)",
    recoveryWorkspace: "Workspace that received the earlier import",
    standardImport: "Standard import (no recovery)",
    recoveryActive: "Recovery source: {workspace}. While waiting for assignment, matching memories are unavailable to normal recall in this workspace.",
    recoveryEmpty: "No eligible unchanged entities matched the snapshot. There is nothing to recover.",
    fileTooLarge: "The file exceeds the 64 MiB upload limit.",
    fileUnreadable: "The selected file could not be read. Check that it is still accessible, then select it again.",
    invalidFile: "The selected content is not a valid OMB snapshot.",
    unsupportedFormat: "This version of OMB does not support that snapshot format.",
    ownerRequired: "Sign in as the authenticated DSH owner to transfer memories.",
    originMismatch: "The request does not originate from this DSH instance.",
    schemaMismatch: "The target database does not support this snapshot. Check both OMB versions and their database migrations.",
    concurrentConflict: "The target database changed. Nothing was committed.",
    planChanged: "The migration plan changed. Nothing was committed.",
    destinationUnavailable: "The selected workspace is unavailable or ineligible. Choose another workspace.",
    waitingGroupAbsent: "This project changed or was already assigned. Nothing was saved.",
    snapshotTooLarge: "The snapshot exceeds the host limit.",
    exportTooLarge: "The snapshot exceeds the host download limit. No download was created.",
    backupTooLarge: "The pre-import backup exceeds the host limit. The import did not run.",
    transferUnavailable: "The OMB transfer endpoint is not available. Check that the plugin and database are ready.",
    waitingUnavailable: "This host does not provide a waiting list. Check that OMB is up to date and enabled.",
    requestFailed: "The request could not be completed. Check your connection and this DSH instance.",
    requestRejected: "The host rejected the request.",
    transferBusy: "Another transfer is in progress. Try again shortly.",
    invalidResponse: "The host did not return the expected OMB response.",
    importUnknown: "The import may still be running or may have committed. Check the waiting list and existing records before selecting the file again.",
    assignmentUnknown: "Could not confirm the change. Check the waiting list before trying again."
  };
  var DICT = { zh, en };
  function translator(translate) {
    return (key, params) => {
      const result = translate?.(key, params);
      return result !== void 0 && result !== key ? result : DICT.zh[key].replace(/\{(\w+)\}/gu, (match, name) => String(params?.[name] ?? match));
    };
  }

  // packages/v7/src/version.ts
  var OMB_VERSION = "7.10.4";

  // plugin/v7/client/database-status.ts
  async function readDatabaseStatus(signal, fetcher = fetch) {
    try {
      const response = await fetcher("/omb/transfer/database", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { accept: "application/json" },
        signal
      });
      if (!response.ok || response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return { kind: "unknown" };
      }
      const body = await response.json();
      if (typeof body !== "object" || body === null || Array.isArray(body)) return { kind: "unknown" };
      const { ok, version, state, pending, upgrade, permissions } = body;
      if (ok !== true || typeof version !== "string") return { kind: "unknown" };
      if (version !== OMB_VERSION) return { kind: "version-mismatch" };
      if (state !== "ready" && state !== "pending" && state !== "conflict" && state !== "unavailable" || !Array.isArray(pending) || !pending.every((name) => typeof name === "string" && /^\d{3,}_[a-z0-9_]+\.sql$/u.test(name)) || state === "ready" && pending.length !== 0 || state === "pending" && pending.length === 0) return { kind: "unknown" };
      const knownUpgrade = upgrade === "waiting-agents" || upgrade === "waiting-host" || upgrade === "retrying" || upgrade === "running" || upgrade === "failed" || upgrade === "not-configured" ? upgrade : void 0;
      return {
        kind: "verified",
        state,
        pending,
        ...knownUpgrade === void 0 ? {} : { upgrade: knownUpgrade },
        ...permissions === "missing" ? { missingPermissions: true } : {}
      };
    } catch {
      return { kind: "unknown" };
    }
  }
  var INITIAL = { kind: "checking" };
  function createDatabaseCheck(read = readDatabaseStatus) {
    let snapshot = INITIAL;
    let current;
    const listeners = /* @__PURE__ */ new Set();
    const update = (value) => {
      if (value === snapshot) return;
      snapshot = value;
      for (const listener of listeners) listener();
    };
    return {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async refresh(background = false) {
        current?.abort();
        const controller = new AbortController();
        current = controller;
        if (!background) update(INITIAL);
        let result;
        try {
          result = await read(controller.signal);
        } catch {
          result = { kind: "unknown" };
        }
        if (current !== controller) return;
        current = void 0;
        if (snapshot.kind === "verified" && result.kind === "verified" && result.state === snapshot.state && result.upgrade === snapshot.upgrade && result.missingPermissions === snapshot.missingPermissions && result.pending.join(",") === snapshot.pending.join(",")) return;
        update(result);
      },
      dispose() {
        current?.abort();
        current = void 0;
        snapshot = INITIAL;
      }
    };
  }
  function databaseCheckLabel(check) {
    if (check.kind === "checking") return { label: "databaseChecking" };
    if (check.kind === "unknown") return { label: "databaseStatusUnknown", tone: "wait" };
    if (check.kind === "version-mismatch") return { label: "databaseVersionMismatch", tone: "wait" };
    switch (check.state) {
      case "ready":
        return check.missingPermissions ? { label: "databasePermissionsMissing", tone: "error" } : { label: "databaseReady", tone: "good" };
      case "pending": {
        const labels = {
          "waiting-agents": "databaseWaitingAgents",
          "waiting-host": "databaseWaitingHost",
          retrying: "databaseUpgradeRetrying",
          running: "databaseUpgradeRunning",
          failed: "databaseUpgradeFailed",
          "not-configured": "databaseUpgradeNotConfigured"
        };
        return { label: check.upgrade === void 0 ? "databasePending" : labels[check.upgrade], tone: "wait" };
      }
      case "conflict":
        return { label: "databaseConflict", tone: "error" };
      case "unavailable":
        return { label: "databaseUnavailable", tone: "wait" };
    }
  }

  // plugin/v7/client/events.ts
  var RETRIES = [1e3, 4e3, 15e3];
  function watchPanelEvents(database, session, disconnected, env = {
    page: document,
    display: window,
    visible: () => !document.hidden,
    online: () => navigator.onLine !== false,
    connect: (url) => new EventSource(url)
  }) {
    let active = true;
    let live;
    let checking;
    let fallback;
    let retry;
    let failures = 0;
    let needsSync = true;
    let connected = false;
    let lastSync = -Infinity;
    const events = new AbortController();
    function check() {
      if (checking !== void 0) return;
      checking = setTimeout(() => {
        checking = void 0;
        const previous = database.getSnapshot();
        void database.refresh(true).then(() => {
          if (!active || !env.visible()) return;
          const current = database.getSnapshot();
          if (previous.kind !== "checking" && (previous.kind !== "verified" || previous.state !== "ready" || previous.missingPermissions) && current.kind === "verified" && current.state === "ready" && !current.missingPermissions) session.invalidateWaiting(true);
        });
      }, 60);
    }
    function sync() {
      needsSync = false;
      lastSync = Date.now();
      session.reconcile();
      check();
    }
    function close() {
      clearTimeout(fallback);
      clearTimeout(retry);
      const source = live;
      live = void 0;
      connected = false;
      source?.close();
    }
    function failed() {
      const wasConnected = connected;
      close();
      disconnected(true);
      const delay = RETRIES[failures++];
      if (wasConnected) session.markWaitingStale();
      if (needsSync || wasConnected && delay === void 0) sync();
      else if (wasConnected) needsSync = true;
      if (delay !== void 0 && env.online() && env.visible()) retry = setTimeout(connect, delay);
    }
    function connect() {
      if (!active || !env.visible() || live !== void 0) return;
      if (!env.online()) {
        disconnected(true);
        return;
      }
      try {
        const source = env.connect("/omb/transfer/events");
        live = source;
        fallback = setTimeout(() => {
          if (source === live && !connected) failed();
        }, 2500);
        source.addEventListener("open", () => {
          if (source !== live) return;
          connected = true;
          clearTimeout(fallback);
          disconnected(false);
          sync();
        });
        source.addEventListener("error", () => {
          if (source !== live) return;
          if (connected && Date.now() - lastSync > 15e3) failures = 0;
          failed();
        });
        source.addEventListener("message", (event) => {
          if (source !== live) return;
          const value = event.data;
          switch (value) {
            case "database":
              check();
              break;
            case "targets":
              session.targetsChanged();
              break;
            case "waiting":
              session.invalidateWaiting();
              break;
            case "activity:idle":
              session.setActivity("idle");
              break;
            case "activity:busy":
              session.setActivity("busy");
              break;
            case "activity:disabled":
              session.setActivity("disabled");
              break;
            case "activity:unavailable":
              session.setActivity("unavailable");
              break;
          }
        });
      } catch {
        failed();
      }
    }
    function pause() {
      close();
      clearTimeout(checking);
      checking = void 0;
      session.markWaitingStale();
    }
    function resume() {
      if (!env.visible()) return;
      if (live === void 0) {
        clearTimeout(retry);
        failures = 0;
        needsSync = true;
        connect();
      } else if (connected && Date.now() - lastSync > 1e3) {
        lastSync = Date.now();
        session.reconcile(true);
        check();
      }
    }
    const options = { signal: events.signal };
    env.page.addEventListener("visibilitychange", () => env.visible() ? resume() : pause(), options);
    env.display.addEventListener("pagehide", pause, options);
    env.display.addEventListener("offline", () => {
      pause();
      disconnected(true);
    }, options);
    for (const name of ["pageshow", "online", "focus"]) env.display.addEventListener(name, resume, options);
    queueMicrotask(connect);
    return () => {
      active = false;
      events.abort();
      close();
      clearTimeout(checking);
    };
  }

  // plugin/v7/client/styles.ts
  var STYLE = String.raw`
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
`;

  // packages/v7/src/transfer/types.ts
  var PORTABLE_FORMAT = "omb-portable";
  var MAX_PORTABLE_SNAPSHOT_BYTES = 64 * 1024 * 1024;

  // plugin/v7/client/transport.ts
  var TRANSFER = "/omb/transfer";
  var issueByCode = {
    "owner-required": "ownerRequired",
    "origin-mismatch": "originMismatch",
    "invalid-snapshot": "invalidFile",
    "unsupported-format": "unsupportedFormat",
    "snapshot-too-large": "snapshotTooLarge",
    "export-too-large": "exportTooLarge",
    "backup-too-large": "backupTooLarge",
    "schema-mismatch": "schemaMismatch",
    "concurrent-conflict": "concurrentConflict",
    "preview-changed": "planChanged",
    "transfer-busy": "transferBusy",
    "invalid-mapping": "destinationUnavailable",
    "waiting-group-absent": "waitingGroupAbsent"
  };
  var TransferIssue = class extends Error {
    constructor(label, detail) {
      super(label);
      this.label = label;
      this.detail = detail;
    }
  };
  var COUNT_KEYS = [
    "entities",
    "attributes",
    "links",
    "chainMembers",
    "evidence",
    "embeddings",
    "views",
    "stateBoard",
    "reusedEntities",
    "remappedEntities",
    "skippedEntities",
    "skippedLinks",
    "skippedEvidence"
  ];
  function recordOf(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
  function countOf(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }
  function isResult(value) {
    if (!recordOf(value) || value.ok !== true || !recordOf(value.counts)) return false;
    const counts = value.counts;
    return COUNT_KEYS.every((key) => countOf(counts[key])) && (counts.queuedEntities === void 0 || countOf(counts.queuedEntities)) && (counts.recoveredEntities === void 0 || countOf(counts.recoveredEntities)) && Array.isArray(value.warnings) && value.warnings.every((warning) => typeof warning === "string") && (value.backupPath === void 0 || typeof value.backupPath === "string");
  }
  function isWorkspace(value) {
    return recordOf(value) && typeof value.workspaceId === "string" && value.workspaceId.length > 0 && typeof value.projectId === "string" && typeof value.rootHint === "string" && (value.title === void 0 || typeof value.title === "string");
  }
  function isPreview(value) {
    if (!recordOf(value)) return false;
    const { projects, targetProjects } = value;
    return isResult(value) && Array.isArray(targetProjects) && targetProjects.every(isWorkspace) && (value.planToken === void 0 || typeof value.planToken === "string" && /^[0-9a-f]{64}$/iu.test(value.planToken)) && Array.isArray(projects) && projects.every((project) => recordOf(project) && typeof project.ref === "string" && typeof project.projectId === "string" && typeof project.rootHint === "string" && (project.matchedWorkspaceId === void 0 || typeof project.matchedWorkspaceId === "string"));
  }
  function isWaitingList(value) {
    return recordOf(value) && value.ok === true && (value.activity === void 0 || value.activity === "idle" || value.activity === "busy" || value.activity === "disabled" || value.activity === "unavailable") && Array.isArray(value.targetProjects) && value.targetProjects.every(isWorkspace) && (value.legacyReview === void 0 || typeof value.legacyReview === "boolean") && Array.isArray(value.groups) && value.groups.every((group) => recordOf(group) && typeof group.id === "string" && typeof group.projectId === "string" && typeof group.rootHint === "string" && countOf(group.entities) && (group.requestedWorkspaceId === void 0 || typeof group.requestedWorkspaceId === "string") && (group.sourceWorkspaceId === void 0 || typeof group.sourceWorkspaceId === "string"));
  }
  async function readSnapshot(file) {
    if (file.size > MAX_PORTABLE_SNAPSHOT_BYTES) throw new TransferIssue("fileTooLarge");
    let text;
    try {
      text = await file.text();
    } catch {
      throw new TransferIssue("fileUnreadable");
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new TransferIssue("invalidFile");
    }
    if (!recordOf(value) || value.format !== PORTABLE_FORMAT) throw new TransferIssue("invalidFile");
    return text;
  }
  function isJson(response) {
    return response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
  }
  async function jsonOf(response) {
    if (!isJson(response)) return void 0;
    try {
      return await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) return void 0;
      throw error;
    }
  }
  function reject(response, body, waiting = false) {
    const code = recordOf(body) ? body.code : void 0;
    if (response.status === 404 && code !== "waiting-group-absent") throw new TransferIssue(waiting ? "waitingUnavailable" : "transferUnavailable");
    if (response.status === 401 || response.status === 403 && code !== "origin-mismatch") {
      throw new TransferIssue("ownerRequired");
    }
    if (response.status >= 500) throw new TransferIssue("requestFailed");
    const detail = recordOf(body) && typeof body.error === "string" ? body.error.trim().slice(0, 512) : void 0;
    const key = typeof code === "string" && Object.hasOwn(issueByCode, code) ? issueByCode[code] : "requestRejected";
    throw new TransferIssue(key, detail || void 0);
  }
  function createTransferTransport(fetcher = (input, init) => fetch(input, init)) {
    const request = (path, signal, body) => fetcher(`${TRANSFER}/${path}`, {
      signal,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      method: body === void 0 ? "GET" : "POST",
      headers: body === void 0 ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
      body
    });
    const requestJson = async (path, signal, body) => {
      const response = await request(path, signal, body);
      const value = await jsonOf(response);
      if (!response.ok) reject(response, value, path === "waiting" || path.startsWith("waiting?"));
      return value;
    };
    const importBody = (json, dryRun, selection, expectedPlanToken) => {
      const recoverFromWorkspaceId = selection?.recoverFromWorkspaceId;
      const params = JSON.stringify({
        dryRun,
        ...selection === void 0 ? {} : { mapping: selection.mapping },
        ...typeof recoverFromWorkspaceId === "string" ? { recoverFromWorkspaceId } : {},
        ...expectedPlanToken === void 0 ? {} : { expectedPlanToken }
      });
      return `{"snapshot":${json},${params.slice(1)}`;
    };
    return {
      async download(signal) {
        const response = await request("export", signal);
        if (!response.ok) reject(response, await jsonOf(response));
        if (!isJson(response)) throw new TransferIssue("invalidResponse");
        const blob = await response.blob();
        if (blob.size === 0) throw new TransferIssue("invalidResponse");
        const disposition = response.headers.get("content-disposition") ?? "";
        const filename = /filename="(omb-portable-[a-z0-9_-]+\.json)"/iu.exec(disposition)?.[1] ?? `omb-portable-${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}.json`;
        return { blob, filename };
      },
      async preview(json, signal, selection) {
        const value = await requestJson("import", signal, importBody(json, true, selection));
        if (!isPreview(value)) throw new TransferIssue("invalidResponse");
        return value;
      },
      async apply(json, signal, selection, expectedPlanToken) {
        const value = await requestJson("import", signal, importBody(json, false, selection, expectedPlanToken));
        if (!isResult(value) || typeof selection?.recoverFromWorkspaceId === "string" && value.counts.recoveredEntities === void 0) {
          throw new TransferIssue("importUnknown");
        }
        return value;
      },
      async loadTargets(signal) {
        const response = await requestJson("waiting?targets=only", signal);
        if (!recordOf(response) || response.ok !== true || !Array.isArray(response.targetProjects) || !response.targetProjects.every(isWorkspace)) throw new TransferIssue("invalidResponse");
        return response.targetProjects;
      },
      async loadWaiting(signal, targets) {
        const response = await requestJson(targets === void 0 ? "waiting" : "waiting?targets=0", signal);
        const value = targets !== void 0 && recordOf(response) && response.targetsOmitted === true && response.targetProjects === void 0 ? { ...response, targetProjects: targets } : response;
        if (!isWaitingList(value)) throw new TransferIssue("invalidResponse");
        return value;
      },
      async previewLegacy(workspaceId, after, signal) {
        const value = await requestJson("waiting", signal, JSON.stringify({ action: "legacy-preview", workspaceId, after }));
        const page = recordOf(value) && value.ok === true ? value.page : void 0;
        if (!recordOf(page) || page.workspaceId !== workspaceId || page.after !== after || typeof page.more !== "boolean" || typeof page.token !== "string" || !/^[a-f0-9]{64}$/u.test(page.token) || !Array.isArray(page.items) || page.items.length > 24 || !page.items.every((row) => recordOf(row) && typeof row.id === "string" && typeof row.label === "string")) {
          throw new TransferIssue("invalidResponse");
        }
        return { workspaceId, after, token: page.token, items: page.items, more: page.more };
      },
      async queueLegacy(page, ids, signal) {
        const { workspaceId, after, token } = page;
        const value = await requestJson("waiting", signal, JSON.stringify({ action: "legacy-queue", workspaceId, after, token, ids }));
        if (!recordOf(value) || value.ok !== true || typeof value.backupPath !== "string" || typeof value.groupId !== "string" || !/^[a-f0-9]{40}$/u.test(value.groupId)) throw new TransferIssue("assignmentUnknown");
        return { backupPath: value.backupPath, groupId: value.groupId };
      },
      async assignWaiting(groupId, workspaceId, signal, expected) {
        const value = await requestJson("waiting", signal, JSON.stringify({ groupId, workspaceId, expected }));
        if (!recordOf(value) || value.ok !== true) throw new TransferIssue("assignmentUnknown");
      }
    };
  }

  // plugin/v7/client/transfer-model.ts
  var PER_PAGE = 8;
  var INITIAL2 = {
    phase: null,
    draft: null,
    result: null,
    waiting: null,
    waitingFresh: false,
    legacy: null,
    legacyBackup: null,
    waitingLoading: false,
    waitingIssue: null,
    waitingEdits: /* @__PURE__ */ new Map(),
    transfer: null,
    reviewFeedback: null,
    waitingFeedback: null
  };
  var browserTransport = createTransferTransport();
  function destinationOf(mapping, ref) {
    return Object.hasOwn(mapping, ref) ? mapping[ref] : void 0;
  }
  function sameMapping(a, b) {
    if (a === b) return true;
    const entries = Object.entries(a);
    return entries.length === Object.keys(b).length && entries.every(([ref, id]) => Object.hasOwn(b, ref) && b[ref] === id);
  }
  function isReviewed(draft) {
    return !draft.uncertain && draft.reviewed !== null && draft.selection.recoverFromWorkspaceId === draft.reviewed.recoverFromWorkspaceId && sameMapping(draft.selection.mapping, draft.reviewed.mapping);
  }
  function canConfirm(draft) {
    return isReviewed(draft) && (draft.selection.recoverFromWorkspaceId === null || (draft.preview.counts.recoveredEntities ?? 0) > 0);
  }
  function draftFrom(fileName, json, preview, requested) {
    const recoverFromWorkspaceId = requested?.recoverFromWorkspaceId ?? null;
    const destinations = new Set(preview.targetProjects.map((workspace) => workspace.workspaceId));
    let verified = recoverFromWorkspaceId === null || preview.counts.recoveredEntities !== void 0 && destinations.has(recoverFromWorkspaceId);
    const mapping = Object.fromEntries(preview.projects.flatMap((project) => {
      const match = project.matchedWorkspaceId;
      const expected = requested === void 0 ? void 0 : destinationOf(requested.mapping, project.ref);
      if (match !== void 0 && (match === recoverFromWorkspaceId || !destinations.has(match) || expected === null)) {
        verified = false;
        return [[project.ref, null]];
      }
      if (typeof expected === "string" && match !== expected) {
        verified = false;
        return [[project.ref, expected]];
      }
      if (match !== void 0) return [[project.ref, match]];
      return expected === null ? [[project.ref, null]] : [];
    }));
    const selection = { mapping, recoverFromWorkspaceId };
    return { fileName, json, preview, selection, reviewed: verified ? selection : null, requestSelection: requested };
  }
  var REVIEW_DELAY = 240;
  var LIST_DELAY = 80;
  function reconcileEdits(state, list) {
    if (state.waitingEdits.size === 0) return {};
    const groups = new Map(list.groups.map((group) => [group.id, group]));
    const targets = new Map(list.targetProjects.map((item) => [item.workspaceId, item.projectId]));
    const edits = new Map(state.waitingEdits);
    let conflict = false;
    for (const [id, { target, projectId, expected }] of edits) {
      const group = groups.get(id);
      const saved = group?.requestedWorkspaceId ?? null;
      if (group !== void 0 && saved === target) edits.delete(id);
      else if (group?.entities !== expected.entities || saved !== expected.destination || target !== null && targets.get(target) !== projectId) {
        conflict = true;
        edits.delete(id);
      }
    }
    if (edits.size === state.waitingEdits.size) return {};
    if (conflict && !(state.waitingFeedback && "issue" in state.waitingFeedback)) {
      return { waitingEdits: edits, waitingFeedback: { notice: "waitingConflict" } };
    }
    return { waitingEdits: edits };
  }
  function writing(phase) {
    return phase === "waitingSaving" || phase === "legacySaving" || phase === "importing";
  }
  function createTransferSession(transport = browserTransport) {
    let state = INITIAL2;
    let pending = null;
    let reviewTimer;
    let reviewQueued = false;
    let suspended = false;
    let waitingOpen = false;
    let waitingTimer;
    let waitingRead;
    let waitingDirty = false;
    let needTargets = true;
    let compareTargets = false;
    let fileTargetsChanged = false;
    let activity;
    const listeners = /* @__PURE__ */ new Set();
    const update = (next) => {
      state = { ...state, ...next };
      for (const notify of listeners) notify();
    };
    function scheduleWaiting() {
      if (suspended || !waitingOpen && !compareTargets || !waitingDirty || waitingTimer !== void 0 || waitingRead !== void 0 || writing(state.phase)) return;
      waitingTimer = setTimeout(() => {
        waitingTimer = void 0;
        if (!writing(state.phase)) void loadWaiting();
      }, LIST_DELAY);
    }
    function invalidateWaiting(full = false) {
      needTargets ||= full;
      waitingDirty = true;
      if (state.waitingFresh) update({ waitingFresh: false });
      scheduleWaiting();
    }
    async function loadWaiting() {
      if (waitingRead !== void 0) return;
      clearTimeout(waitingTimer);
      waitingTimer = void 0;
      waitingDirty = false;
      const controller = new AbortController();
      const targets = needTargets ? void 0 : state.waiting?.targetProjects;
      const checkOnly = compareTargets && !waitingOpen;
      waitingRead = controller;
      activity = void 0;
      if (!checkOnly) update({ waitingLoading: true, waitingFresh: false, waitingIssue: null });
      try {
        const list = checkOnly ? void 0 : await transport.loadWaiting(controller.signal, targets);
        const projects = list?.targetProjects ?? await transport.loadTargets(controller.signal);
        if (waitingRead !== controller || waitingDirty) return;
        if (compareTargets && state.draft !== null) {
          const old = state.draft.preview.targetProjects;
          if (old.length !== projects.length || old.some((target, i) => {
            const current = projects[i];
            return current?.workspaceId !== target.workspaceId || current.projectId !== target.projectId || current.title !== target.title || current.rootHint !== target.rootHint;
          })) invalidatePreview();
        }
        compareTargets = false;
        if (list === void 0) return;
        needTargets = false;
        const waiting = activity === void 0 ? list : { ...list, activity };
        const source = state.legacy?.workspaceId;
        const legacy = list.legacyReview && list.targetProjects.some((row) => row.workspaceId === source) ? state.legacy : null;
        update({ ...reconcileEdits(state, waiting), waiting, waitingFresh: true, legacy, waitingLoading: false });
      } catch (error) {
        if (waitingRead !== controller || waitingDirty) return;
        compareTargets = false;
        if (checkOnly) return;
        const issue = error instanceof TransferIssue ? error : new TransferIssue("requestFailed");
        update({ waitingIssue: issue, waitingLoading: false, waitingFresh: false });
      } finally {
        if (waitingRead === controller) {
          waitingRead = void 0;
          scheduleWaiting();
        }
      }
    }
    function stopWaitingRead() {
      clearTimeout(waitingTimer);
      waitingTimer = void 0;
      waitingRead?.abort();
      waitingRead = void 0;
      waitingDirty = false;
      needTargets = true;
      compareTargets = false;
    }
    function cancelReviewTimer() {
      clearTimeout(reviewTimer);
      reviewTimer = void 0;
      reviewQueued = false;
    }
    function scheduleReview() {
      cancelReviewTimer();
      if (state.draft === null || state.draft.uncertain || isReviewed(state.draft)) return;
      if (suspended) {
        reviewQueued = true;
        return;
      }
      reviewTimer = setTimeout(() => {
        reviewTimer = void 0;
        if (pending !== null) reviewQueued = true;
        else void refreshPreview();
      }, REVIEW_DELAY);
    }
    function invalidatePreview() {
      if (state.phase === "importing" || state.draft?.uncertain) return;
      if (state.draft !== null) {
        update({ draft: { ...state.draft, reviewed: null } });
        scheduleReview();
      } else if (state.phase === "previewing" || state.phase === "reading") fileTargetsChanged = true;
    }
    function refreshPreview() {
      const { draft, reviewFeedback } = state;
      if (draft === null || draft.uncertain || pending !== null) return Promise.resolve();
      cancelReviewTimer();
      return run("previewing", "reviewFeedback", async (signal) => {
        const preview = await transport.preview(draft.json, signal, draft.selection);
        const refreshed = draftFrom(draft.fileName, draft.json, preview, draft.selection);
        const changes = new Set(draft.changedPages);
        preview.projects.forEach(({ ref, matchedWorkspaceId }, index) => {
          if ((destinationOf(draft.selection.mapping, ref) ?? null) !== (matchedWorkspaceId ?? null)) {
            changes.add(Math.floor(index / PER_PAGE) + 1);
          }
        });
        const changed = changes.size > 0 || preview.planToken !== draft.preview.planToken || JSON.stringify(preview.counts) !== JSON.stringify(draft.preview.counts) || reviewFeedback !== null && ("issue" in reviewFeedback || reviewFeedback.notice === "previewRechecked");
        const notice = refreshed.reviewed === null ? "previewChanged" : changed ? "previewRechecked" : "previewReady";
        return { draft: { ...refreshed, changedPages: [...changes].sort((a, b) => a - b) }, reviewFeedback: { notice } };
      }, { transfer: null });
    }
    const run = async (phase, area, task, next) => {
      if (pending !== null) return;
      const controller = new AbortController();
      const reviewing = phase === "previewing" ? state.draft : void 0;
      pending = controller;
      update({ ...next, phase, [area]: null });
      try {
        const result = await task(controller.signal);
        if (pending !== controller) return;
        if (reviewing !== void 0 && reviewing !== state.draft) return update({ phase: null });
        update({ ...result, phase: null });
        if (phase === "reading" && fileTargetsChanged) invalidatePreview();
        if (area === "waitingFeedback" && writing(phase) && waitingOpen) invalidateWaiting();
        if (phase === "importing" && (result.result?.counts.queuedEntities ?? 0) > 0) invalidateWaiting();
      } catch (error) {
        if (pending !== controller) return;
        if (reviewing !== void 0 && reviewing !== state.draft) return update({ phase: null });
        const issue = error instanceof TransferIssue && error.label !== "requestFailed" ? error : new TransferIssue(
          phase === "importing" ? "importUnknown" : writing(phase) ? "assignmentUnknown" : "requestFailed"
        );
        update({
          phase: null,
          [area]: { issue },
          // 只读重试无法证明先前的写入结果。结果未知时锁住本次预览，直到重新选文件。
          ...area === "reviewFeedback" && state.draft !== null ? { draft: { ...state.draft, reviewed: null, uncertain: issue.label === "importUnknown" } } : {},
          ...area === "waitingFeedback" && writing(phase) ? { waitingFresh: false } : {}
        });
        if (area === "waitingFeedback" && writing(phase)) invalidateWaiting(true);
        if (phase === "importing" && ["planChanged", "concurrentConflict", "destinationUnavailable"].includes(issue.label)) scheduleReview();
      } finally {
        if (pending === controller) {
          pending = null;
          scheduleWaiting();
          if (reviewQueued && !suspended) void refreshPreview();
        }
      }
    };
    return {
      getSnapshot: () => state,
      subscribe: (notify) => {
        listeners.add(notify);
        return () => {
          listeners.delete(notify);
        };
      },
      dispose() {
        cancelReviewTimer();
        stopWaitingRead();
        suspended = false;
        waitingOpen = false;
        const controller = pending;
        pending = null;
        controller?.abort();
        state = INITIAL2;
      },
      download(save) {
        return run("download", "transfer", async (signal) => {
          const file = await transport.download(signal);
          signal.throwIfAborted();
          save(file);
          return { transfer: { notice: "exportDone" } };
        });
      },
      previewFile(file) {
        if (pending !== null) return Promise.resolve();
        cancelReviewTimer();
        fileTargetsChanged = false;
        return run("reading", "transfer", async (signal) => {
          const json = await readSnapshot(file);
          signal.throwIfAborted();
          update({ phase: "previewing" });
          const preview = await transport.preview(json, signal);
          const draft = draftFrom(file.name, json, preview);
          return { draft, transfer: { notice: draft.reviewed === null ? "previewChanged" : "previewReady" } };
        }, { draft: null, result: null, reviewFeedback: null });
      },
      setDestination(ref, workspaceId) {
        const { draft } = state;
        if (pending !== null && state.phase !== "previewing" || draft === null || draft.uncertain || !draft.preview.projects.some((project) => project.ref === ref)) return;
        if (destinationOf(draft.selection.mapping, ref) === workspaceId && draft.reviewed !== null) return;
        if (workspaceId !== null && (workspaceId === draft.selection.recoverFromWorkspaceId || !draft.preview.targetProjects.some((target) => target.workspaceId === workspaceId))) return;
        const selection = { ...draft.selection, mapping: { ...draft.selection.mapping, [ref]: workspaceId } };
        update({ draft: { ...draft, selection }, transfer: null, reviewFeedback: null });
        scheduleReview();
      },
      setRecovery(workspaceId) {
        const { draft } = state;
        if (pending !== null && state.phase !== "previewing" || draft === null || draft.uncertain || workspaceId === draft.selection.recoverFromWorkspaceId) return;
        if (workspaceId !== null && (draft.preview.counts.recoveredEntities === void 0 || !draft.preview.targetProjects.some((target) => target.workspaceId === workspaceId))) return;
        update({
          draft: { ...draft, selection: { mapping: {}, recoverFromWorkspaceId: workspaceId }, reviewed: null, changedPages: void 0 },
          transfer: null,
          reviewFeedback: null
        });
        scheduleReview();
      },
      refreshPreview,
      apply() {
        const { draft } = state;
        if (draft === null || !canConfirm(draft)) return Promise.resolve();
        const token = draft.preview.planToken;
        const mapping = Object.fromEntries(draft.preview.projects.map(({ ref }) => [ref, destinationOf(draft.selection.mapping, ref) ?? null]));
        return run("importing", "reviewFeedback", async (signal) => {
          const result = token === void 0 ? await transport.apply(draft.json, signal, { ...draft.selection, mapping }) : await transport.apply(draft.json, signal, draft.requestSelection, token);
          const queued = (result.counts.queuedEntities ?? 0) > 0;
          return {
            draft: null,
            result,
            transfer: { notice: queued ? "importQueued" : "importDone" },
            ...queued ? { waitingFresh: false, waitingFeedback: null } : {}
          };
        }, { transfer: null });
      },
      cancelPreview() {
        if (pending !== null && state.phase !== "previewing" || state.draft === null) return false;
        cancelReviewTimer();
        if (pending !== null) {
          pending.abort();
          pending = null;
        }
        update({ phase: null, draft: null, transfer: { notice: "previewCancelled" }, reviewFeedback: null });
        return true;
      },
      markWaitingStale() {
        suspended = true;
        if (reviewTimer !== void 0) {
          clearTimeout(reviewTimer);
          reviewTimer = void 0;
          reviewQueued = true;
        }
        stopWaitingRead();
        if (state.waitingFresh || state.waitingLoading) update({ waitingFresh: false, waitingLoading: false });
      },
      loadWaiting,
      invalidateWaiting,
      setWaitingOpen(open) {
        if (waitingOpen === open) return;
        waitingOpen = open;
        if (open) invalidateWaiting(true);
        else {
          stopWaitingRead();
          update({ waitingLoading: false, waitingFresh: false });
        }
      },
      targetsChanged() {
        invalidateWaiting(true);
        invalidatePreview();
      },
      reconcile(onlyFailures = false) {
        if (!onlyFailures) suspended = false;
        const feedback = state.reviewFeedback;
        const retry = reviewQueued || feedback !== null && "issue" in feedback && ["requestFailed", "transferBusy"].includes(feedback.issue.label);
        if (retry) scheduleReview();
        if (onlyFailures && (!waitingOpen || state.waitingIssue === null)) return;
        compareTargets = state.draft !== null && !state.draft.uncertain && !retry;
        invalidateWaiting(true);
      },
      setActivity(next) {
        activity = next;
        if (state.waiting !== null && state.waiting.activity !== next) update({ waiting: { ...state.waiting, activity: next } });
      },
      previewLegacy(workspaceId, after = "") {
        if (!state.waitingFresh || !state.waiting?.legacyReview || !state.waiting.targetProjects.some((item) => item.workspaceId === workspaceId)) return Promise.resolve();
        return run("legacyLoading", "waitingFeedback", async (signal) => ({
          legacy: await transport.previewLegacy(workspaceId, after, signal)
        }), { legacy: null });
      },
      queueLegacy(page, ids) {
        if (!state.waitingFresh || !state.waiting?.legacyReview || state.legacy !== page || ids.length === 0 || new Set(ids).size !== ids.length || !ids.every((id) => page.items.some((item) => item.id === id))) return Promise.resolve();
        return run("legacySaving", "waitingFeedback", async (signal) => ({
          legacyBackup: await transport.queueLegacy(page, ids, signal),
          legacy: null,
          waitingFresh: false,
          waitingFeedback: { notice: "legacyQueued" }
        }), { legacyBackup: null });
      },
      editWaiting(groupId, workspaceId) {
        const { waiting, waitingFresh, waitingEdits } = state;
        const group = waiting?.groups.find((item) => item.id === groupId);
        if (pending !== null || waiting === null || !waitingFresh || group === void 0) return;
        const destination = group.requestedWorkspaceId ?? null;
        const projectId = waiting.targetProjects.find((row) => row.workspaceId === workspaceId)?.projectId;
        if (workspaceId !== null && projectId === void 0) return;
        const edits = new Map(waitingEdits);
        if (workspaceId === destination) edits.delete(groupId);
        else edits.set(groupId, { target: workspaceId, projectId, expected: { destination, entities: group.entities } });
        update({ waitingEdits: edits, waitingFeedback: null });
      },
      saveWaiting(groupId) {
        const { waiting, waitingFresh, waitingEdits } = state;
        const edit = waitingEdits.get(groupId);
        if (waiting === null || !waitingFresh || edit === void 0) return Promise.resolve();
        return run("waitingSaving", "waitingFeedback", async (signal) => {
          await transport.assignWaiting(groupId, edit.target, signal, edit.expected);
          const edits = new Map(waitingEdits);
          edits.delete(groupId);
          const groups = waiting.groups.map((group) => group.id === groupId ? { ...group, requestedWorkspaceId: edit.target ?? void 0 } : group);
          return { waiting: { ...state.waiting ?? waiting, groups }, waitingEdits: edits, waitingFeedback: { notice: "waitingSaved" } };
        });
      }
    };
  }

  // plugin/v7/client/workspaces.ts
  var PAGE_SIZE = 40;
  function displayName(target) {
    return (target.title?.trim() || target.rootHint.trim() || target.workspaceId).replace(/\s+/gu, " ");
  }
  function workspaceLabel(target) {
    return `${displayName(target)} · ${target.projectId} (${target.workspaceId})`;
  }
  function workspaceIndex(rows) {
    const byId = /* @__PURE__ */ new Map();
    const names = /* @__PURE__ */ new Map();
    for (const row of rows) {
      const key = displayName(row);
      names.set(key, (names.get(key) ?? 0) + 1);
    }
    for (const row of rows) {
      const title = displayName(row);
      const identity = workspaceLabel(row);
      const label = names.get(title) === 1 ? title : `${title} · ${row.workspaceId}`;
      byId.set(row.workspaceId, { label, identity, search: `${identity} ${row.rootHint}`.toLowerCase() });
    }
    return { byId, ids: [...byId.keys()] };
  }
  function workspacePage(index, query, page, selected) {
    const words = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
    const matches = words.length === 0 ? index.ids : index.ids.filter((id) => {
      const text = index.byId.get(id).search;
      return words.every((word) => text.includes(word));
    });
    const count = matches.length;
    const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
    if (page >= pages || page < 0) page = 0;
    const entries = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    if (selected && index.byId.has(selected) && !entries.includes(selected)) entries.unshift(selected);
    return { page, pages, count, entries };
  }
  function createWorkspacePicker(React) {
    const h = React.createElement;
    return function WorkspacePicker({ id, index, value, disabled, unset, label, t, onChange }) {
      const [query, setQuery] = React.useState("");
      const [page, setPage] = React.useState(0);
      const searchable = index.ids.length > PAGE_SIZE;
      const selected = value ?? "";
      const current = index.byId.get(selected);
      const missing = selected !== "" && current === void 0;
      const results = React.useMemo(
        () => workspacePage(index, searchable ? query : "", searchable ? page : 0, selected),
        [index, searchable, query, page, selected]
      );
      const searchId = `${id}-search`;
      return h(
        "div",
        { className: "omb-picker" },
        searchable ? h(
          "div",
          { className: "omb-filter" },
          h("input", {
            type: "search",
            id: searchId,
            className: "omb-input",
            value: query,
            autoComplete: "off",
            placeholder: t("findTarget"),
            "aria-label": `${label} · ${t("findTarget")}`,
            "aria-controls": id,
            onChange: (event) => {
              setQuery(event.currentTarget.value);
              setPage(0);
            }
          }),
          h("span", { role: "status", className: "omb-meta" }, results.pages === 1 ? t("targetMatches", { count: results.count }) : `${results.page + 1}/${results.pages}`),
          results.pages === 1 ? null : [-1, 1].map((direction) => {
            const next = results.page + direction;
            return h("button", {
              key: direction,
              className: "omb-btn omb-btn--sm omb-btn--icon",
              type: "button",
              disabled: next < 0 || next >= results.pages,
              "aria-controls": id,
              "aria-label": `${label} · ${t(direction < 0 ? "previousPage" : "nextPage")}`,
              onClick: () => setPage(next)
            }, direction < 0 ? "‹" : "›");
          })
        ) : null,
        h(
          "div",
          { className: "omb-select-wrap" },
          h(
            "select",
            {
              id,
              className: "omb-select",
              value: selected,
              disabled,
              "aria-label": label,
              title: current?.identity ?? (missing ? t("savedTargetMissing", { id: selected }) : unset),
              "aria-invalid": missing || void 0,
              onChange: (event) => onChange(event.currentTarget.value || null)
            },
            h("option", { value: "" }, unset),
            missing ? h("option", { value: selected, disabled: true }, t("savedTargetMissing", { id: selected })) : null,
            ...results.entries.map((key) => {
              const item = index.byId.get(key);
              return h("option", { key, value: key, title: item.identity, "aria-label": item.identity }, item.label);
            })
          )
        )
      );
    };
  }

  // plugin/v7/client/panel.ts
  var COUNTS = [
    ["entities", "newEntities"],
    ["reusedEntities", "reusedEntities"],
    ["remappedEntities", "remappedEntities"],
    ["queuedEntities", "queuedEntities"],
    ["recoveredEntities", "recoveredEntities"],
    ["skippedEntities", "skippedEntities"],
    ["attributes", "attributes"],
    ["links", "links"],
    ["chainMembers", "chainMembers"],
    ["evidence", "evidence"],
    ["embeddings", "embeddings"],
    ["skippedLinks", "skippedLinks"],
    ["skippedEvidence", "skippedEvidence"]
  ];
  function createPanel(React, fallback) {
    const h = React.createElement;
    const WorkspacePicker = createWorkspacePicker(React);
    function transferIcon(download) {
      return h(
        "svg",
        {
          width: 15,
          height: 15,
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true
        },
        h("path", { d: "M2 10v2.5A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V10" }),
        h("path", { d: download ? "M8 2v8m-3-3 3 3 3-3" : "M8 10V2M5 5l3-3 3 3" })
      );
    }
    function Page(props) {
      const t = translator(props.t ?? fallback);
      const id = React.useId();
      const [session] = React.useState(createTransferSession);
      const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot);
      const [database] = React.useState(createDatabaseCheck);
      const check = React.useSyncExternalStore(database.subscribe, database.getSnapshot);
      const [disconnected, setDisconnected] = React.useState(false);
      const [projectPage, setProjectPage] = React.useState(0);
      const [waitingPage, setWaitingPage] = React.useState(0);
      const [waitingOpen, setWaitingOpen] = React.useState(false);
      const [legacySource, setLegacySource] = React.useState(null);
      const [selectedIds, setSelectedIds] = React.useState([]);
      const [warningPage, setWarningPage] = React.useState(0);
      const root = React.useRef(null);
      const picker = React.useRef(null);
      const chooseButton = React.useRef(null);
      const downloadLink = React.useRef(null);
      const previewTitle = React.useRef(null);
      const resultTitle = React.useRef(null);
      const waitingSection = React.useRef(null);
      const waitingSummary = React.useRef(null);
      const downloads = React.useRef(/* @__PURE__ */ new Map());
      const { phase, draft, result, waiting, waitingFresh } = state;
      const recoveryId = draft?.selection.recoverFromWorkspaceId;
      const recovery = typeof recoveryId === "string";
      const targets = draft?.preview.targetProjects;
      const allTargets = React.useMemo(() => workspaceIndex(targets ?? []), [targets]);
      const destinations = React.useMemo(() => !recovery ? allTargets : workspaceIndex(targets?.filter((target) => target.workspaceId !== recoveryId) ?? []), [targets, allTargets, recoveryId, recovery]);
      const waitingTargets = React.useMemo(() => workspaceIndex(waiting?.targetProjects ?? []), [waiting?.targetProjects]);
      const groups = waiting?.groups;
      const latest = state.legacyBackup?.groupId;
      const ordered = React.useMemo(() => {
        if (groups === void 0) return [];
        const index = latest === void 0 ? -1 : groups.findIndex((group) => group.id === latest);
        return index <= 0 ? groups : [groups[index], ...groups.slice(0, index), ...groups.slice(index + 1)];
      }, [groups, latest]);
      const unavailable = check.kind === "version-mismatch" || check.kind === "verified" && (check.state !== "ready" || check.missingPermissions === true);
      const busy = phase !== null;
      const editing = phase === "previewing" && draft !== null;
      const phaseArea = phase === "legacyLoading" || phase === "legacySaving" || phase === "waitingSaving" ? "waitingFeedback" : editing || phase === "importing" ? "reviewFeedback" : "transfer";
      React.useEffect(() => {
        const off = watchPanelEvents(database, session, setDisconnected);
        return () => {
          off();
          database.dispose();
          session.dispose();
          for (const [timer, url] of downloads.current) {
            window.clearTimeout(timer);
            URL.revokeObjectURL(url);
          }
          downloads.current.clear();
        };
      }, [database, session]);
      const hasPreview = draft !== null;
      React.useEffect(() => {
        if (document.activeElement !== document.body && !root.current?.contains(document.activeElement)) return;
        if (hasPreview) previewTitle.current?.focus();
        else if (result !== null) resultTitle.current?.focus();
      }, [hasPreview, result]);
      React.useEffect(() => {
        setWarningPage(0);
      }, [draft?.preview.warnings, result]);
      function databaseSection() {
        const { label, tone } = databaseCheckLabel(check);
        const names = check.kind === "verified" && check.state === "pending" ? check.pending : [];
        return h(
          "section",
          { className: "omb-card", "aria-labelledby": `${id}-db` },
          h(
            "div",
            { className: "omb-row omb-db" },
            h("h4", { className: "omb-title", id: `${id}-db` }, t("databaseTitle")),
            h("span", { className: "omb-feedback omb-status", role: "status", "aria-atomic": true, "data-tone": tone }, t(label))
          ),
          names.length === 0 ? null : h(
            "details",
            { className: "omb-disclosure" },
            h("summary", null, t("databasePendingFiles")),
            h("ul", { className: "omb-note" }, ...names.map((name) => h("li", { key: name }, h("code", null, name))))
          ),
          disconnected ? h("p", { className: "omb-feedback", "data-tone": "wait", role: "status" }, t("eventsOffline")) : null
        );
      }
      function saveDownload({ blob, filename }) {
        const anchor = downloadLink.current;
        if (anchor === null) return;
        const url = URL.createObjectURL(blob);
        try {
          anchor.href = url;
          anchor.download = filename;
          anchor.click();
        } finally {
          anchor.removeAttribute("href");
          const timer = window.setTimeout(() => {
            URL.revokeObjectURL(url);
            downloads.current.delete(timer);
          }, 1e3);
          downloads.current.set(timer, url);
        }
      }
      function button(label, onClick, options = {}) {
        const inactive = options.disabled === true || !options.local && (unavailable || busy);
        return h("button", {
          type: "button",
          ref: options.ref,
          className: `omb-btn omb-btn--sm${options.variant === void 0 ? "" : ` omb-btn--${options.variant}`}`,
          "aria-label": options.label,
          "aria-disabled": inactive || void 0,
          "aria-busy": phase !== null && phase === options.phase || void 0,
          onClick: () => {
            if (!inactive && (options.local || session.getSnapshot().phase === null)) onClick();
          }
        }, options.icon, t(label));
      }
      function feedback(area = "transfer") {
        const message = state[area];
        const issue = message !== null && "issue" in message ? message.issue : void 0;
        const notice = message !== null && "notice" in message ? message.notice : void 0;
        const progress = phase !== null && phaseArea === area ? phase : void 0;
        const label = progress ?? notice;
        return h(
          "div",
          null,
          h("p", {
            className: "omb-feedback",
            role: "status",
            "aria-atomic": true,
            "data-tone": notice === "importQueued" || notice === "previewChanged" || notice === "previewRechecked" || notice === "waitingConflict" ? "wait" : notice === void 0 ? void 0 : "good"
          }, label === void 0 || label === "previewReady" ? null : t(label)),
          progress === "importing" || progress === "legacySaving" || progress === "download" ? h("progress", { className: "omb-progress", "aria-label": t(progress) }) : null,
          h(
            "p",
            { className: "omb-feedback", role: "alert", "aria-atomic": true, "data-tone": "error" },
            issue === void 0 ? null : t(issue.label),
            issue?.detail === void 0 ? null : ` ${issue.detail}`
          )
        );
      }
      function metrics(counts) {
        const queuedSubset = (counts.queuedEntities ?? 0) > 0 && (counts.recoveredEntities ?? 0) === 0;
        return h(
          "div",
          null,
          h("dl", { className: "omb-counts" }, ...COUNTS.map(([field, label]) => counts[field] === void 0 ? null : h("div", { key: field }, h("dt", null, t(label)), h("dd", null, String(counts[field]))))),
          queuedSubset ? h("p", { className: "omb-note omb-notes" }, t("queuedSubset")) : null
        );
      }
      function warnings(list) {
        if (list.length === 0) return null;
        const visible = pageOf(list, warningPage, setWarningPage);
        return h(
          "div",
          { className: "omb-warnings" },
          h("strong", null, t("warnings")),
          h("ul", { className: "omb-note" }, ...visible.rows.map((warning, index) => h("li", { key: index }, warning))),
          visible.navigation
        );
      }
      function pageOf(rows, desired, change) {
        const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE));
        const index = Math.min(desired, pages - 1);
        return {
          rows: rows.slice(index * PER_PAGE, (index + 1) * PER_PAGE),
          navigation: pages === 1 ? null : h(
            "div",
            { className: "omb-actions omb-pagination" },
            button("previousPage", () => change(index - 1), { local: true, disabled: index === 0 }),
            h("span", { className: "omb-note", "aria-live": "polite" }, t("page", { page: index + 1, total: pages })),
            button("nextPage", () => change(index + 1), { local: true, disabled: index + 1 === pages })
          )
        };
      }
      function projectSelection() {
        if (draft === null || draft.preview.projects.length === 0) return null;
        const queued = draft.preview.counts.queuedEntities !== void 0;
        const projects = pageOf(draft.preview.projects, projectPage, setProjectPage);
        return h(
          "fieldset",
          { className: "omb-mapping" },
          h("legend", null, t("destinations")),
          destinations.ids.length > 0 ? null : h("p", { className: "omb-note" }, t("noDestinations")),
          !queued && draft.preview.projects.some((row) => !destinationOf(draft.selection.mapping, row.ref)) ? h("p", { className: "omb-warnings" }, t("legacySkipHint")) : null,
          ...projects.rows.map((project, index) => {
            const inputId = `${id}-project-${index}`;
            const source = project.rootHint || project.ref;
            const identity = `${project.projectId} · ${project.ref}`;
            return h(
              "div",
              { key: project.ref, className: "omb-row omb-mapped" },
              h(
                "label",
                { htmlFor: inputId, className: "omb-row__copy", title: identity },
                h("bdi", { className: "omb-name" }, source),
                h("bdi", { className: "omb-meta" }, identity)
              ),
              h(WorkspacePicker, {
                id: inputId,
                t,
                index: destinations,
                disabled: unavailable || draft.uncertain || busy && !editing,
                label: t("destinationFor", { project: `${source} · ${identity}` }),
                value: destinationOf(draft.selection.mapping, project.ref),
                unset: t(queued ? "waitForWorkspace" : "skipProject"),
                onChange: (target) => session.setDestination(project.ref, target)
              })
            );
          }),
          projects.navigation
        );
      }
      function recoveryOptions() {
        if (draft === null || draft.preview.projects.length === 0) return null;
        const supported = draft.preview.counts.recoveredEntities !== void 0;
        if (!supported && !recovery) return null;
        const inputId = `${id}-recovery`;
        return h(
          "details",
          { className: "omb-disclosure" },
          h("summary", null, t("recoveryTitle")),
          h(
            "div",
            { className: "omb-row omb-mapped" },
            h("label", { htmlFor: inputId, className: "omb-row-title" }, t("recoveryWorkspace")),
            h(WorkspacePicker, {
              id: inputId,
              index: supported ? allTargets : workspaceIndex([]),
              t,
              value: recoveryId,
              label: t("recoveryWorkspace"),
              disabled: unavailable || draft.uncertain || busy && !editing,
              unset: t("standardImport"),
              onChange: session.setRecovery
            })
          )
        );
      }
      function openWaiting() {
        if (waitingSection.current !== null) waitingSection.current.open = true;
        waitingSummary.current?.focus();
      }
      function legacyReview() {
        if (!waiting?.legacyReview) return null;
        const page = state.legacy?.workspaceId === legacySource ? state.legacy : null;
        const inspect = (after = "") => {
          setSelectedIds([]);
          if (legacySource !== null) void session.previewLegacy(legacySource, after);
        };
        const inputId = `${id}-legacy`;
        const canCheck = waitingFresh && legacySource !== null && waitingTargets.byId.has(legacySource);
        return h(
          "details",
          { className: "omb-disclosure" },
          h("summary", null, t("legacyTitle")),
          h(
            "div",
            { className: "omb-actions" },
            h(WorkspacePicker, {
              id: inputId,
              t,
              index: waitingTargets,
              value: legacySource,
              disabled: busy || unavailable,
              label: t("legacyChoose"),
              unset: t("legacyChoose"),
              onChange: (value) => {
                setSelectedIds([]);
                setLegacySource(value);
              }
            }),
            button("legacyInspect", () => inspect(), { disabled: !canCheck, phase: "legacyLoading" })
          ),
          page === null ? null : page.items.length === 0 ? h("p", { className: "omb-note omb-notes" }, t("legacyEmpty")) : h(
            "fieldset",
            { className: "omb-mapping" },
            h("legend", { className: "omb-warnings" }, t("legacyWarning")),
            ...page.items.map((item) => h(
              "label",
              { className: "omb-row omb-check", key: item.id },
              h("input", {
                type: "checkbox",
                disabled: busy || unavailable,
                checked: selectedIds.includes(item.id),
                onChange: () => setSelectedIds((previous) => previous.includes(item.id) ? previous.filter((value) => value !== item.id) : [...previous, item.id])
              }),
              h("bdi", { className: "omb-name" }, item.label),
              h("bdi", { className: "omb-meta", title: item.id }, item.id)
            )),
            h(
              "div",
              { className: "omb-actions" },
              button(
                "legacyConfirm",
                () => {
                  setWaitingPage(0);
                  void session.queueLegacy(page, selectedIds);
                },
                { disabled: !canCheck || selectedIds.length === 0, phase: "legacySaving", variant: "primary" }
              ),
              page.more ? button("nextPage", () => inspect(page.items.at(-1)?.id), { disabled: !canCheck || selectedIds.length > 0 }) : null
            )
          )
        );
      }
      function waitingMigrations() {
        const page = pageOf(ordered, waitingPage, setWaitingPage);
        const activity = waiting?.activity;
        const activityLabel = activity === "busy" ? "migrationBusy" : activity === "disabled" ? "migrationDisabled" : activity === "unavailable" ? "migrationUnavailable" : void 0;
        return h(
          "details",
          {
            ref: waitingSection,
            className: "omb-card omb-disclosure omb-waiting",
            onToggle: (event) => {
              const open = event.currentTarget.open;
              setWaitingOpen(open);
              session.setWaitingOpen(open);
            }
          },
          h(
            "summary",
            { ref: waitingSummary },
            t("waitingTitle"),
            waitingFresh && waiting !== null ? h("span", { className: "omb-counter" }, waiting.groups.length) : null
          ),
          !waitingOpen ? null : h(
            "div",
            null,
            feedback("waitingFeedback"),
            state.legacyBackup === null ? null : h("p", { className: "omb-note" }, t("backup"), " ", h("bdi", null, state.legacyBackup.backupPath)),
            state.waitingIssue === null ? null : h(
              "p",
              { className: "omb-feedback", role: "alert", "data-tone": "error" },
              t(state.waitingIssue.label),
              " ",
              t("waitingStale")
            ),
            legacyReview(),
            activityLabel !== void 0 && ordered.length > 0 ? h("p", { className: "omb-feedback", "data-tone": "wait" }, t(activityLabel)) : null,
            h("p", { className: "omb-feedback", role: "status" }, state.waitingIssue !== null ? null : !waitingFresh ? t("waitingLoading") : ordered.length === 0 ? t("waitingEmpty") : null),
            ...page.rows.map((group, index) => {
              const inputId = `${id}-waiting-${index}`;
              const project = group.rootHint || group.projectId;
              const identity = `${group.projectId} · ${group.sourceWorkspaceId || group.id}`;
              const edit = state.waitingEdits.get(group.id);
              const selected = edit === void 0 ? group.requestedWorkspaceId : edit.target;
              const canSave = waitingFresh && edit !== void 0;
              return h(
                "div",
                { key: group.id, className: "omb-row omb-mapped" },
                h(
                  "label",
                  { htmlFor: inputId, className: "omb-row__copy", title: identity },
                  h("bdi", { className: "omb-name" }, group.id === latest ? `${t("legacyBatch")} · ` : "", project),
                  h("span", { className: "omb-counter", "aria-label": t("pendingMemoryCount", { count: group.entities }) }, group.entities),
                  h("bdi", { className: "omb-meta" }, identity)
                ),
                h(
                  "div",
                  { className: "omb-actions" },
                  h(WorkspacePicker, {
                    id: inputId,
                    t,
                    value: selected,
                    index: waitingTargets,
                    disabled: busy || unavailable || !waitingFresh,
                    label: t("destinationFor", { project: `${project} · ${identity}` }),
                    unset: t(group.projectId.startsWith("unknown:") ? "manualTarget" : "automaticTarget"),
                    onChange: (target) => session.editWaiting(group.id, target)
                  }),
                  button("saveDestination", () => {
                    void session.saveWaiting(group.id);
                  }, {
                    disabled: !canSave,
                    label: t("saveDestinationFor", { project: `${project} · ${identity}` }),
                    variant: canSave ? "primary" : void 0
                  })
                )
              );
            }),
            page.navigation
          )
        );
      }
      const ready = draft !== null && isReviewed(draft);
      const confirmable = draft !== null && canConfirm(draft);
      const recoveryWorkspace = recovery ? targets?.find((target) => target.workspaceId === recoveryId) : void 0;
      return h(
        "div",
        { ref: root, "data-omb-ui": "settings", "data-omb-settings": "1" },
        h("style", null, STYLE),
        databaseSection(),
        h(
          "section",
          { className: "omb-card", "aria-labelledby": `${id}-title` },
          h("h4", { id: `${id}-title`, className: "omb-title" }, t("title")),
          h(
            "div",
            { className: "omb-row" },
            h("span", { className: "omb-row-title" }, t("exportTitle")),
            button("downloadButton", () => {
              void session.download(saveDownload);
            }, { phase: "download", icon: transferIcon(true) })
          ),
          h(
            "div",
            { className: "omb-row" },
            h("span", { className: "omb-row-title" }, t("importTitle")),
            button("chooseFile", () => picker.current?.click(), { phase: "reading", ref: chooseButton, icon: transferIcon(false) })
          ),
          h("input", {
            ref: picker,
            type: "file",
            accept: ".json,application/json",
            hidden: true,
            onChange: (event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file === void 0 || session.getSnapshot().phase !== null) return;
              setProjectPage(0);
              void session.previewFile(file);
            }
          }),
          h("a", { ref: downloadLink, hidden: true }),
          feedback()
        ),
        draft === null ? null : h(
          "section",
          { className: "omb-card", "aria-labelledby": `${id}-review` },
          h(
            "div",
            { className: "omb-actions" },
            h("h5", { id: `${id}-review`, className: "omb-section-title", tabIndex: -1, ref: previewTitle }, t("previewTitle")),
            h("bdi", { className: "omb-meta", title: draft.fileName }, draft.fileName)
          ),
          recoveryOptions(),
          projectSelection(),
          !draft.changedPages?.length ? null : h(
            "p",
            { className: "omb-warnings", role: "status" },
            t("changedPages", { pages: draft.changedPages.join(", ") })
          ),
          ready ? metrics(draft.preview.counts) : null,
          ready ? warnings(draft.preview.warnings) : null,
          recovery ? h("p", { className: "omb-warnings" }, t("recoveryActive", {
            workspace: recoveryWorkspace === void 0 ? recoveryId : workspaceLabel(recoveryWorkspace)
          })) : null,
          recovery && ready && !confirmable ? h("p", { className: "omb-note omb-notes" }, t("recoveryEmpty")) : null,
          !ready && phase === null && state.reviewFeedback === null && state.transfer === null ? h("p", { className: "omb-note omb-notes" }, t("reviewRequired")) : null,
          feedback("reviewFeedback"),
          h(
            "div",
            { className: "omb-actions omb-confirm" },
            button(
              "cancelPreview",
              () => {
                if (session.cancelPreview()) chooseButton.current?.focus();
              },
              { local: true, disabled: busy && !editing, variant: "ghost" }
            ),
            button(
              recovery ? "confirmRecovery" : "confirmImport",
              () => {
                void session.apply();
              },
              { disabled: !confirmable, variant: "primary", phase: "importing" }
            )
          )
        ),
        result === null ? null : h(
          "section",
          { className: "omb-card", "aria-labelledby": `${id}-result` },
          h("h5", { id: `${id}-result`, className: "omb-section-title", tabIndex: -1, ref: resultTitle }, t("resultTitle")),
          metrics(result.counts),
          warnings(result.warnings),
          result.backupPath === void 0 ? null : h("p", { className: "omb-note omb-notes" }, `${t("backup")} `, h("bdi", null, result.backupPath)),
          (result.counts.queuedEntities ?? 0) > 0 ? button("viewWaiting", openWaiting, { local: true }) : null
        ),
        waitingMigrations()
      );
    }
    return (props) => props.view === "summary" ? null : h(Page, { t: props.t });
  }

  // plugin/v7/client.ts
  var NS = "oh-my-bigbluefish";
  var SLOT = "plugins.bundle.config";
  function applyClient(ctx, React) {
    const locale = ctx.locale;
    if (locale !== void 0) {
      ctx.effect(() => locale.register(NS, DICT), `${NS}: transfer dictionaries`);
    }
    const Panel = createPanel(React, locale?.bind(NS));
    ctx.effect(
      () => ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        key: NS,
        ...locale === void 0 ? {} : { locale: NS }
      }, Panel)),
      `${NS}: transfer settings page`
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
