/*! oh-my-bigbluefish v7.10.3 — 插件页浏览器半侧（scripts/build-v7.mjs 生成，勿手改）。入口 plugin/v7/client.ts */
"use strict";
(() => {
  // plugin/v7/client/copy.ts
  var zh = {
    databaseTitle: "数据库结构",
    databaseHint: "安装或更新 OMB 不代表数据库已就绪。此检查只读，不会执行升级。",
    refreshDatabase: "刷新数据库状态",
    databaseChecking: "正在检查数据库结构…",
    databaseReady: "上次检查：数据库结构已就绪。",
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
    databaseStatusUnknown: "无法取得宿主的数据库状态。请确认 OMB 已启用、宿主可访问，再刷新状态。",
    databaseVersionMismatch: "此页面的 OMB 版本与宿主不一致。请重新加载页面后再检查。",
    title: "长期记忆迁移",
    scope: "快照包含记忆、属性、链、链接、证据、向量和项目身份；不包含会话、审计、看板或后台任务。",
    exportTitle: "导出快照",
    exportHint: "将 OMB 知识保存为 JSON。文件包含记忆内容，请妥善保管。",
    downloadButton: "下载 JSON",
    importTitle: "导入快照",
    importHint: "选择不超过 64 MiB 的 OMB 快照，先预览再确认。常规导入不会覆盖现有记忆。",
    chooseFile: "选择 JSON 文件",
    download: "正在准备下载…",
    reading: "正在读取快照…",
    previewing: "正在计算只读导入预览…",
    importing: "正在备份并处理导入，请等待结果…",
    exportDone: "快照已开始下载。",
    previewTitle: "导入预览",
    snapshotFile: "快照文件：",
    previewReady: "预览已就绪，请检查工作区和预计条数。",
    previewChanged: "宿主未确认当前工作区选择，请重新核对并更新预览。",
    destinations: "目标工作区",
    destinationFor: "{project} 的目标工作区",
    mapHint: "检查每个来源项目的目标工作区。修改后需更新预览，预览不写入数据库。",
    noDestinations: "暂时没有可用工作区。打开目标项目后可更新预览。",
    waitForWorkspace: "等待匹配工作区",
    skipProject: "跳过该项目",
    legacySkipHint: "当前宿主不支持等待迁移。未分配工作区的项目会跳过。",
    waitHint: "未分配工作区的项目会进入等待列表，不会写入其他工作区。",
    reviewRequired: "此预览未确认当前设置。请核对工作区选择并更新预览。",
    refreshPreview: "更新预览",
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
    moreWarnings: "仅显示 {total} 条注意事项中的前 {shown} 条。",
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
    legacyHint: "此库从旧版升级。若曾把记忆导入默认工作区，优先用原快照“恢复早先的迁移”。没有快照时，选择当时的落点，仅列出有旧导入证据且未发现本地改动的静态记忆。导入证据不能证明归属。",
    legacyChoose: "选择当时的工作区",
    legacyInspect: "查看候选",
    legacyEmpty: "这一页没有可核验的旧记录。其他记录保持原样。",
    legacyWarning: "只勾选应迁往同一项目的记录。确认后先备份，勾选项将离开原工作区、暂停召回。请刷新列表并为该批次手动指定目标。",
    legacyConfirm: "确认移入等待区",
    legacyQueued: "所选记录已进入等待区。请刷新并为新批次保存目标。",
    legacyBatch: "刚核对的批次",
    manualTarget: "等待手动指定",
    waitingHint: "未匹配的项目可自动匹配，也可手动指定目标工作区。调整只影响还在等待的实体，不移动已迁移的实体。刷新列表查看最新状态。",
    waitingIdle: "尚未读取等待列表。",
    waitingStale: "正在显示上次读取的记录。刷新成功后才能保存目标。",
    migrationBusy: "宿主目前忙碌，后台任务将在空闲时处理。",
    migrationDisabled: "当前宿主未启用自动分配任务。",
    migrationUnavailable: "当前宿主无法判断是否空闲，后台任务暂不分配。",
    waitingEmpty: "没有等待工作区的项目。",
    waitingLoading: "正在读取等待列表…",
    waitingSaving: "正在保存目标工作区…",
    waitingLoaded: "等待列表已刷新。",
    waitingSaved: "目标选择已保存；后台任务完成迁移后才会从列表移除。",
    pendingMemoryCount: "{count} 个等待中的实体",
    refreshWaiting: "刷新等待列表",
    automaticTarget: "自动匹配",
    savedTargetMissing: "已指定的工作区当前不可选（{id}）",
    saveDestination: "保存目标",
    saveDestinationFor: "保存目标（{project}）",
    recoveryTitle: "恢复早先的迁移（高级）",
    recoveryHint: "仅使用原始快照，选择当时误导入的工作区。此模式只迁移该工作区中与原快照完全匹配且未改动的项目实体，保留原 ID 和关系，不复制实体、不处理全局记忆。进入等待后，这些记忆会暂时从原工作区的普通召回中移除。",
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
    concurrentConflict: "目标数据库同时发生了变更。请更新预览后再确认。",
    planChanged: "预览之后迁移计划发生了变化。本次确认未执行；请更新预览并重新核对。",
    destinationUnavailable: "所选工作区已不可用或不适用于此迁移。请刷新后重新选择。",
    waitingGroupAbsent: "等待项目已变更或已处理。请刷新等待列表。",
    snapshotTooLarge: "快照超过宿主可处理的上限。",
    exportTooLarge: "快照超过宿主的下载上限，未生成下载。",
    backupTooLarge: "导入前备份超过宿主限制，未执行导入。",
    transferUnavailable: "当前宿主未提供 OMB 迁移接口。请检查插件与数据库是否已就绪。",
    waitingUnavailable: "当前宿主不提供等待列表。请检查是否已升级并启用待迁移功能。",
    requestFailed: "无法完成请求。请检查网络和当前 DSH 实例是否可用。",
    requestRejected: "宿主拒绝了此请求。",
    invalidResponse: "宿主返回的内容不是预期的 OMB 响应。",
    importUnknown: "未能确认导入结果，宿主可能仍在处理或已写入。请先更新预览并检查等待列表，不要直接重试。",
    assignmentUnknown: "未能确认目标选择是否已保存。请先刷新等待列表再操作。"
  };
  var en = {
    databaseTitle: "Database schema",
    databaseHint: "Installing or updating OMB does not confirm database readiness. This check is read-only and does not run migrations.",
    refreshDatabase: "Refresh database status",
    databaseChecking: "Checking database schema…",
    databaseReady: "Last check: the database schema was ready.",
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
    databaseStatusUnknown: "Could not verify the database status from the host. Make sure OMB is enabled and the host is reachable, then refresh.",
    databaseVersionMismatch: "The OMB version on this page does not match the host. Reload the page before checking again.",
    title: "Portable memory transfer",
    scope: "Snapshots contain memories, attributes, chains, links, evidence, embeddings and project identities. They exclude sessions, audit history, boards and background jobs.",
    exportTitle: "Export a snapshot",
    exportHint: "Save OMB knowledge as JSON. Keep the file safe: it contains the contents of your memories.",
    downloadButton: "Download JSON",
    importTitle: "Import a snapshot",
    importHint: "Choose an OMB snapshot up to 64 MiB, then review it before confirming. Standard import does not overwrite existing memories.",
    chooseFile: "Choose JSON file",
    download: "Preparing the download…",
    reading: "Reading the snapshot…",
    previewing: "Preparing a read-only import preview…",
    importing: "Backing up and processing the import. Wait here for the result…",
    exportDone: "The snapshot download has started.",
    previewTitle: "Import preview",
    snapshotFile: "Snapshot file:",
    previewReady: "Preview ready. Review the workspaces and estimated counts.",
    previewChanged: "The host did not confirm the current workspace choices. Review them, then update the preview.",
    destinations: "Destination workspaces",
    destinationFor: "Destination workspace for {project}",
    mapHint: "Review the destination for each source project. After changes, update the preview. Previewing does not write to the database.",
    noDestinations: "No destination workspaces are available yet. Open the target project, then update the preview.",
    waitForWorkspace: "Wait for a matching workspace",
    skipProject: "Skip this project",
    legacySkipHint: "This host does not queue migrations. Projects without a destination workspace will be skipped.",
    waitHint: "Projects without a destination workspace go to the waiting list. They are not written to another workspace.",
    reviewRequired: "The preview has not verified these settings. Check the workspace selections and update the preview.",
    refreshPreview: "Update preview",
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
    moreWarnings: "Showing the first {shown} of {total} notices.",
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
    legacyHint: "This database was upgraded. If you imported into the default workspace, prefer recovery with the original snapshot. Otherwise select the previous workspace to inspect static memories with import evidence and no detected local changes. Import evidence does not prove ownership.",
    legacyChoose: "Select the previous workspace",
    legacyInspect: "Review candidates",
    legacyEmpty: "No verifiable records on this page. Other records remain unchanged.",
    legacyWarning: "Select only memories that belong together. After a backup, selected items leave the old workspace and stop appearing in recall. Refresh and assign this batch manually.",
    legacyConfirm: "Confirm move to waiting list",
    legacyQueued: "Selected memories are waiting. Refresh and save a destination for the batch.",
    legacyBatch: "Last reviewed batch",
    manualTarget: "Awaiting manual assignment",
    waitingHint: "Projects can match automatically or be assigned a workspace. Changes affect only entities still waiting, not ones already migrated. Refresh the list to check its status.",
    waitingIdle: "The waiting list has not been loaded.",
    waitingStale: "Showing previously loaded entries. Refresh the list before saving a destination.",
    migrationBusy: "The host is busy. The background job runs when the host is idle.",
    migrationDisabled: "Automatic assignment is disabled on this host.",
    migrationUnavailable: "The host cannot currently determine when it is idle. Background assignment is paused.",
    waitingEmpty: "No projects are waiting for a workspace.",
    waitingLoading: "Loading waiting migrations…",
    waitingSaving: "Saving the destination workspace…",
    waitingLoaded: "Waiting migrations refreshed.",
    waitingSaved: "Destination selection saved. The project remains on the list until the background job migrates it.",
    pendingMemoryCount: "{count} waiting entities",
    refreshWaiting: "Refresh waiting list",
    automaticTarget: "Match automatically",
    savedTargetMissing: "Previously selected workspace is unavailable ({id})",
    saveDestination: "Save destination",
    saveDestinationFor: "Save destination for {project}",
    recoveryTitle: "Recover an earlier migration (advanced)",
    recoveryHint: "Use the original snapshot and select the workspace that received the incorrect import. Recovery moves only unchanged project entities that exactly match the snapshot. It keeps their original IDs and relationships, creates no copies and ignores global memories. While waiting, the affected memories are temporarily unavailable to normal recall in the original workspace.",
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
    concurrentConflict: "The target database changed during import. Update the preview before confirming again.",
    planChanged: "The migration plan changed after the preview. This confirmation made no changes. Update the preview and check it again.",
    destinationUnavailable: "The selected workspace is unavailable or not eligible for this migration. Refresh and select a workspace again.",
    waitingGroupAbsent: "This waiting project has changed or has already been assigned. Refresh the waiting list.",
    snapshotTooLarge: "The snapshot exceeds the host limit.",
    exportTooLarge: "The snapshot exceeds the host download limit. No download was created.",
    backupTooLarge: "The pre-import backup exceeds the host limit. The import did not run.",
    transferUnavailable: "The OMB transfer endpoint is not available. Check that the plugin and database are ready.",
    waitingUnavailable: "This host does not provide a waiting list. Check that OMB is up to date and enabled.",
    requestFailed: "The request could not be completed. Check your connection and this DSH instance.",
    requestRejected: "The host rejected the request.",
    invalidResponse: "The host did not return the expected OMB response.",
    importUnknown: "The import outcome could not be verified. The host may still be processing it or may already have written changes. Update the preview and inspect the waiting list before trying again.",
    assignmentUnknown: "The workspace selection could not be verified. Refresh the waiting list before trying again."
  };
  var DICT = { zh, en };
  function translator(translate) {
    return (key, params) => {
      const result = translate?.(key, params);
      return result !== void 0 && result !== key ? result : DICT.zh[key].replace(/\{(\w+)\}/gu, (match, name) => String(params?.[name] ?? match));
    };
  }

  // packages/v7/src/version.ts
  var OMB_VERSION = "7.10.3";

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
      async refresh() {
        current?.abort();
        const controller = new AbortController();
        current = controller;
        update(INITIAL);
        let result;
        try {
          result = await read(controller.signal);
        } catch {
          result = { kind: "unknown" };
        }
        if (current !== controller) return;
        current = void 0;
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

  // plugin/v7/client/styles.ts
  var STYLE = String.raw`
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
      if (!response.ok) reject(response, value, path === "waiting");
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
      async loadWaiting(signal) {
        const value = await requestJson("waiting", signal);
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
  var INITIAL2 = {
    phase: null,
    draft: null,
    result: null,
    waiting: null,
    waitingFresh: false,
    legacy: null,
    legacyBackup: null,
    transfer: null,
    reviewFeedback: null,
    waitingFeedback: null
  };
  var browserTransport = createTransferTransport();
  function destinationOf(mapping, ref) {
    return Object.hasOwn(mapping, ref) ? mapping[ref] : void 0;
  }
  function sameMapping(a, b) {
    const entries = Object.entries(a);
    return entries.length === Object.keys(b).length && entries.every(([ref, id]) => Object.hasOwn(b, ref) && b[ref] === id);
  }
  function isReviewed(draft) {
    return draft.reviewed !== null && draft.selection.recoverFromWorkspaceId === draft.reviewed.recoverFromWorkspaceId && sameMapping(draft.selection.mapping, draft.reviewed.mapping);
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
      if (typeof expected === "string" && match !== expected) verified = false;
      if (match !== void 0) return [[project.ref, match]];
      return expected === null ? [[project.ref, null]] : [];
    }));
    const selection = { mapping, recoverFromWorkspaceId };
    return { fileName, json, preview, selection, reviewed: verified ? selection : null, requestSelection: requested };
  }
  function createTransferSession(transport = browserTransport) {
    let state = INITIAL2;
    let pending = null;
    const listeners = /* @__PURE__ */ new Set();
    const update = (next) => {
      state = { ...state, ...next };
      for (const notify of listeners) notify();
    };
    const run = async (phase, area, task, next) => {
      if (pending !== null) return;
      const controller = new AbortController();
      pending = controller;
      update({ ...next, phase, [area]: null });
      try {
        const result = await task(controller.signal);
        if (pending !== controller) return;
        pending = null;
        update({ ...result, phase: null });
      } catch (error) {
        if (pending !== controller) return;
        pending = null;
        const issue = error instanceof TransferIssue && error.label !== "requestFailed" ? error : new TransferIssue(
          phase === "importing" ? "importUnknown" : phase === "waitingSaving" ? "assignmentUnknown" : "requestFailed"
        );
        update({
          phase: null,
          [area]: { issue },
          // Require a successful preview after a failed review or an uncertain write.
          ...area === "reviewFeedback" && state.draft !== null ? { draft: { ...state.draft, reviewed: null } } : {},
          ...area === "waitingFeedback" ? { waitingFresh: false } : {}
        });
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
        if (pending !== null || draft === null || !draft.preview.projects.some((project) => project.ref === ref)) return;
        if (workspaceId !== null && (workspaceId === draft.selection.recoverFromWorkspaceId || !draft.preview.targetProjects.some((target) => target.workspaceId === workspaceId))) return;
        const selection = { ...draft.selection, mapping: { ...draft.selection.mapping, [ref]: workspaceId } };
        update({ draft: { ...draft, selection }, transfer: null, reviewFeedback: null });
      },
      setRecovery(workspaceId) {
        const { draft } = state;
        if (pending !== null || draft === null || workspaceId === draft.selection.recoverFromWorkspaceId) return;
        if (workspaceId !== null && (draft.preview.counts.recoveredEntities === void 0 || !draft.preview.targetProjects.some((target) => target.workspaceId === workspaceId))) return;
        update({
          draft: { ...draft, selection: { mapping: {}, recoverFromWorkspaceId: workspaceId }, reviewed: null },
          transfer: null,
          reviewFeedback: null
        });
      },
      refreshPreview() {
        const { draft } = state;
        if (draft === null) return Promise.resolve();
        return run("previewing", "reviewFeedback", async (signal) => {
          const preview = await transport.preview(draft.json, signal, draft.selection);
          const refreshed = draftFrom(draft.fileName, draft.json, preview, draft.selection);
          return { draft: refreshed, reviewFeedback: { notice: refreshed.reviewed === null ? "previewChanged" : "previewReady" } };
        }, { transfer: null });
      },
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
        if (pending !== null || state.draft === null) return false;
        update({ draft: null, transfer: { notice: "previewCancelled" }, reviewFeedback: null });
        return true;
      },
      markWaitingStale() {
        if (state.waitingFresh) update({ waitingFresh: false });
      },
      loadWaiting() {
        return run("waitingLoading", "waitingFeedback", async (signal) => ({
          legacy: null,
          waiting: await transport.loadWaiting(signal),
          waitingFresh: true,
          waitingFeedback: { notice: "waitingLoaded" }
        }));
      },
      previewLegacy(workspaceId, after = "") {
        if (!state.waitingFresh || !state.waiting?.legacyReview || !state.waiting.targetProjects.some((item) => item.workspaceId === workspaceId)) return Promise.resolve();
        return run("waitingLoading", "waitingFeedback", async (signal) => ({
          legacy: await transport.previewLegacy(workspaceId, after, signal)
        }), { legacy: null });
      },
      queueLegacy(page, ids) {
        if (!state.waitingFresh || !state.waiting?.legacyReview || state.legacy !== page || ids.length === 0 || new Set(ids).size !== ids.length || !ids.every((id) => page.items.some((item) => item.id === id))) return Promise.resolve();
        return run("waitingSaving", "waitingFeedback", async (signal) => ({
          legacyBackup: await transport.queueLegacy(page, ids, signal),
          legacy: null,
          waitingFresh: false,
          waitingFeedback: { notice: "legacyQueued" }
        }), { legacyBackup: null });
      },
      assignWaiting(groupId, workspaceId) {
        const { waiting, waitingFresh } = state;
        const group = waiting?.groups.find((item) => item.id === groupId);
        if (waiting === null || !waitingFresh || group === void 0 || workspaceId !== null && !waiting.targetProjects.some((target) => target.workspaceId === workspaceId)) return Promise.resolve();
        return run("waitingSaving", "waitingFeedback", async (signal) => {
          await transport.assignWaiting(groupId, workspaceId, signal, {
            destination: group.requestedWorkspaceId ?? null,
            entities: group.entities
          });
          const groups = waiting.groups.map((group2) => group2.id === groupId ? { ...group2, requestedWorkspaceId: workspaceId ?? void 0 } : group2);
          return { waiting: { ...waiting, groups }, waitingFeedback: { notice: "waitingSaved" } };
        });
      }
    };
  }

  // plugin/v7/client/panel.ts
  function workspaceLabel(target) {
    return `${target.title || target.rootHint} · ${target.projectId} (${target.workspaceId})`;
  }
  var PER_PAGE = 8;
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
    function DatabaseSection({ t }) {
      const id = React.useId();
      const [database] = React.useState(createDatabaseCheck);
      const check = React.useSyncExternalStore(database.subscribe, database.getSnapshot);
      React.useEffect(() => {
        let mounted = true;
        queueMicrotask(() => {
          if (mounted) void database.refresh();
        });
        return () => {
          mounted = false;
          database.dispose();
        };
      }, [database]);
      const { label, tone } = databaseCheckLabel(check);
      const checking = check.kind === "checking";
      const names = check.kind === "verified" && check.state === "pending" ? check.pending : [];
      return h(
        "section",
        { className: "omb-card", "aria-labelledby": id },
        h(
          "div",
          { className: "omb-row" },
          h(
            "div",
            { className: "omb-row__copy" },
            h("h4", { id, className: "omb-title" }, t("databaseTitle")),
            h("p", { className: "omb-note" }, t("databaseHint"))
          ),
          h("button", {
            type: "button",
            className: "omb-btn omb-btn--sm",
            "aria-disabled": checking || void 0,
            "aria-busy": checking || void 0,
            onClick: () => {
              if (database.getSnapshot().kind !== "checking") void database.refresh();
            }
          }, t("refreshDatabase"))
        ),
        h("p", { className: "omb-feedback", role: "status", "aria-atomic": true, "data-tone": tone }, t(label)),
        names.length === 0 ? null : h(
          "details",
          { className: "omb-disclosure" },
          h("summary", null, t("databasePendingFiles")),
          h("ul", { className: "omb-note" }, ...names.map((name) => h("li", { key: name }, h("code", null, name))))
        )
      );
    }
    function Page(props) {
      const t = translator(props.t ?? fallback);
      const id = React.useId();
      const [session] = React.useState(createTransferSession);
      const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot);
      const [projectPage, setProjectPage] = React.useState(0);
      const [waitingPage, setWaitingPage] = React.useState(0);
      const [legacySource, setLegacySource] = React.useState(null);
      const [selectedIds, setSelectedIds] = React.useState([]);
      const [edits, setEdits] = React.useState({});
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
      const busy = phase !== null;
      const phaseArea = phase === "waitingLoading" || phase === "waitingSaving" ? "waitingFeedback" : draft !== null && (phase === "previewing" || phase === "importing") ? "reviewFeedback" : "transfer";
      React.useEffect(() => () => {
        session.dispose();
        for (const [timer, url] of downloads.current) {
          window.clearTimeout(timer);
          URL.revokeObjectURL(url);
        }
        downloads.current.clear();
      }, [session]);
      const hasPreview = draft !== null;
      React.useEffect(() => {
        if (hasPreview && (document.activeElement === document.body || root.current?.contains(document.activeElement))) {
          previewTitle.current?.focus();
        }
      }, [hasPreview]);
      React.useEffect(() => {
        if (result !== null && (document.activeElement === document.body || root.current?.contains(document.activeElement))) {
          resultTitle.current?.focus();
        }
        if ((result?.counts.queuedEntities ?? 0) > 0 && waitingSection.current?.open === true) void session.loadWaiting();
      }, [result, session]);
      React.useEffect(() => {
        if (waiting === null || !waitingFresh) return;
        const groups = new Map(waiting.groups.map((group) => [group.id, group]));
        setEdits((previous) => {
          const entries = Object.entries(previous);
          const remaining = entries.filter(([id2, target]) => groups.has(id2) && (groups.get(id2)?.requestedWorkspaceId ?? null) !== target);
          return remaining.length === entries.length ? previous : Object.fromEntries(remaining);
        });
      }, [waiting, waitingFresh]);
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
        const inactive = busy || options.disabled === true;
        return h("button", {
          type: "button",
          ref: options.ref,
          className: `omb-btn omb-btn--sm${options.variant === void 0 ? "" : ` omb-btn--${options.variant}`}`,
          "aria-label": options.label,
          "aria-describedby": options.describedBy,
          "aria-disabled": inactive || void 0,
          "aria-busy": phase !== null && phase === options.phase || void 0,
          onClick: () => {
            if (!inactive && session.getSnapshot().phase === null) onClick();
          }
        }, t(label));
      }
      function operation(title, hint, action) {
        return h(
          "div",
          { className: "omb-row" },
          h(
            "div",
            { className: "omb-row__copy" },
            h("strong", { className: "omb-row-title" }, t(title)),
            h("p", { className: "omb-note" }, t(hint))
          ),
          action
        );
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
          h(
            "p",
            {
              className: "omb-feedback",
              role: "status",
              "aria-atomic": true,
              "data-tone": notice === "importQueued" || notice === "previewChanged" ? "wait" : notice === "importDone" || notice === "exportDone" ? "good" : void 0
            },
            label === void 0 ? null : t(label)
          ),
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
        const visible = list.slice(0, 12);
        return h(
          "div",
          { className: "omb-warnings" },
          h("strong", null, t("warnings")),
          h("ul", { className: "omb-note" }, ...visible.map((warning, index) => h("li", { key: index }, warning))),
          list.length > visible.length ? h("p", { className: "omb-note" }, t("moreWarnings", { total: list.length, shown: visible.length })) : null
        );
      }
      function workspaceSelect(inputId, value, targetProjects, unset, onChange, options = {}) {
        const unavailable = typeof value === "string" && !targetProjects.some((target) => target.workspaceId === value);
        return h(
          "select",
          {
            id: inputId,
            className: "omb-select",
            value: value ?? "",
            disabled: busy || options.disabled === true,
            "aria-describedby": options.describedBy,
            onChange: (event) => onChange(event.currentTarget.value || null)
          },
          h("option", { value: "" }, t(unset)),
          unavailable ? h("option", { value, disabled: true }, t("savedTargetMissing", { id: value })) : null,
          ...targetProjects.map((target) => h("option", { key: target.workspaceId, value: target.workspaceId }, workspaceLabel(target)))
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
            button("previousPage", () => change(index - 1), { disabled: index === 0 }),
            h("span", { className: "omb-note", "aria-live": "polite" }, t("page", { page: index + 1, total: pages })),
            button("nextPage", () => change(index + 1), { disabled: index + 1 === pages })
          )
        };
      }
      function projectSelection() {
        if (draft === null || draft.preview.projects.length === 0) return null;
        const queued = draft.preview.counts.queuedEntities !== void 0;
        const targetProjects = draft.preview.targetProjects.filter((target) => target.workspaceId !== draft.selection.recoverFromWorkspaceId);
        const projects = pageOf(draft.preview.projects, projectPage, setProjectPage);
        const unassigned = draft.preview.projects.some((project) => typeof destinationOf(draft.selection.mapping, project.ref) !== "string");
        return h(
          "fieldset",
          { className: "omb-mapping" },
          h("legend", null, t("destinations")),
          h("p", { className: "omb-note" }, t("mapHint")),
          targetProjects.length > 0 ? null : h("p", { className: "omb-note" }, t("noDestinations")),
          unassigned ? h("p", { className: "omb-note" }, t(queued ? "waitHint" : "legacySkipHint")) : null,
          ...projects.rows.map((project, index) => {
            const inputId = `${id}-project-${index}`;
            return h(
              "div",
              { key: project.ref, className: "omb-row" },
              h(
                "div",
                { className: "omb-row__copy" },
                h("label", { htmlFor: inputId, className: "omb-row-title" }, t("destinationFor", { project: project.rootHint || project.ref })),
                h("p", { id: `${inputId}-identity`, className: "omb-note" }, `${project.projectId} · ${project.ref}`)
              ),
              workspaceSelect(
                inputId,
                destinationOf(draft.selection.mapping, project.ref),
                targetProjects,
                queued ? "waitForWorkspace" : "skipProject",
                (target) => session.setDestination(project.ref, target),
                { describedBy: `${inputId}-identity` }
              )
            );
          }),
          projects.navigation
        );
      }
      function recoveryOptions() {
        if (draft === null || draft.preview.projects.length === 0) return null;
        const supported = draft.preview.counts.recoveredEntities !== void 0;
        if (!supported && draft.selection.recoverFromWorkspaceId === null) return null;
        const inputId = `${id}-recovery`;
        return h(
          "details",
          { className: "omb-disclosure" },
          h("summary", null, t("recoveryTitle")),
          h("p", { className: "omb-note" }, t("recoveryHint")),
          h(
            "div",
            { className: "omb-row" },
            h("label", { htmlFor: inputId, className: "omb-row-title" }, t("recoveryWorkspace")),
            workspaceSelect(
              inputId,
              draft.selection.recoverFromWorkspaceId,
              supported ? draft.preview.targetProjects : [],
              "standardImport",
              session.setRecovery
            )
          )
        );
      }
      function refreshWaiting() {
        void session.loadWaiting();
      }
      function openWaiting() {
        if (waitingSection.current?.open === false) waitingSection.current.open = true;
        else if (!session.getSnapshot().waitingFresh) refreshWaiting();
        waitingSummary.current?.focus();
      }
      function legacyReview() {
        if (!waiting?.legacyReview || !waitingFresh) return null;
        const page = state.legacy?.workspaceId === legacySource ? state.legacy : null;
        const inspect = (after = "") => {
          setSelectedIds([]);
          if (legacySource !== null) void session.previewLegacy(legacySource, after);
        };
        const inputId = `${id}-legacy`;
        return h(
          "section",
          { className: "omb-notes" },
          h("label", { htmlFor: inputId, className: "omb-row-title" }, t("legacyTitle")),
          h("p", { className: "omb-note" }, t("legacyHint")),
          h("div", { className: "omb-actions" }, workspaceSelect(inputId, legacySource, waiting.targetProjects, "legacyChoose", (value) => {
            setSelectedIds([]);
            setLegacySource(value);
          }), button("legacyInspect", () => inspect(), { disabled: !legacySource })),
          page === null ? null : page.items.length === 0 ? h("p", { className: "omb-note" }, t("legacyEmpty")) : h(
            "fieldset",
            null,
            h("legend", { className: "omb-note" }, t("legacyWarning")),
            ...page.items.map((item) => h(
              "label",
              { className: "omb-row", key: item.id },
              h("input", {
                type: "checkbox",
                disabled: busy,
                checked: selectedIds.includes(item.id),
                onChange: () => setSelectedIds((previous) => previous.includes(item.id) ? previous.filter((value) => value !== item.id) : [...previous, item.id])
              }),
              h("bdi", { className: "omb-row__copy" }, item.label, " · ", item.id)
            )),
            h(
              "div",
              { className: "omb-actions" },
              button("legacyConfirm", () => {
                setWaitingPage(0);
                void session.queueLegacy(page, selectedIds);
              }, { disabled: selectedIds.length === 0 }),
              page.more ? button("nextPage", () => inspect(page.items.at(-1)?.id), { disabled: selectedIds.length > 0 }) : null
            )
          )
        );
      }
      function waitingMigrations() {
        const latest = state.legacyBackup?.groupId;
        const ordered = [...waiting?.groups ?? []].sort((a, b) => Number(b.id === latest) - Number(a.id === latest));
        const groups = pageOf(ordered, waitingPage, setWaitingPage);
        const activity = waiting?.activity;
        const activityLabel = activity === "busy" ? "migrationBusy" : activity === "disabled" ? "migrationDisabled" : activity === "unavailable" ? "migrationUnavailable" : void 0;
        return h(
          "details",
          {
            ref: waitingSection,
            className: "omb-card omb-disclosure",
            onToggle: (event) => {
              if (!event.currentTarget.open) return;
              session.markWaitingStale();
              refreshWaiting();
            }
          },
          h("summary", { ref: waitingSummary }, t("waitingTitle")),
          h(
            "div",
            { className: "omb-row" },
            h("p", { className: "omb-note omb-row__copy" }, t("waitingHint")),
            button("refreshWaiting", refreshWaiting, { phase: "waitingLoading" })
          ),
          feedback("waitingFeedback"),
          state.legacyBackup === null ? null : h("p", { className: "omb-note" }, t("backup"), " ", h("bdi", null, state.legacyBackup.backupPath)),
          legacyReview(),
          waitingFresh && activityLabel !== void 0 ? h("p", { className: "omb-note omb-notes" }, t(activityLabel)) : null,
          waiting !== null && !waitingFresh && phase !== "waitingLoading" ? h("p", { className: "omb-note omb-notes" }, t("waitingStale")) : null,
          waiting === null ? phase === "waitingLoading" || state.waitingFeedback !== null ? null : h("p", { className: "omb-note omb-notes" }, t("waitingIdle")) : waiting.groups.length === 0 ? waitingFresh ? h("p", { className: "omb-note omb-notes" }, t("waitingEmpty")) : null : groups.rows.map((group, index) => {
            const inputId = `${id}-waiting-${index}`;
            const descriptionId = `${inputId}-identity`;
            const project = group.rootHint || group.projectId;
            const saved = group.requestedWorkspaceId ?? null;
            const selected = Object.hasOwn(edits, group.id) ? edits[group.id] ?? null : saved;
            const canSave = waitingFresh && selected !== saved && (selected === null || waiting.targetProjects.some((target) => target.workspaceId === selected));
            return h(
              "div",
              { key: group.id, className: "omb-row" },
              h(
                "div",
                { className: "omb-row__copy" },
                h("label", { htmlFor: inputId, className: "omb-row-title" }, group.id === latest ? `${t("legacyBatch")} · ` : "", t("destinationFor", { project })),
                h("p", { id: descriptionId, className: "omb-note" }, `${group.projectId} · ${group.sourceWorkspaceId || group.id} · ${t("pendingMemoryCount", { count: group.entities })}`)
              ),
              workspaceSelect(inputId, selected, waiting.targetProjects, group.projectId.startsWith("unknown:") ? "manualTarget" : "automaticTarget", (target) => {
                setEdits((previous) => ({ ...previous, [group.id]: target }));
              }, { disabled: !waitingFresh, describedBy: descriptionId }),
              button("saveDestination", () => {
                void session.assignWaiting(group.id, selected);
              }, {
                disabled: !canSave,
                label: t("saveDestinationFor", { project }),
                describedBy: descriptionId
              })
            );
          }),
          groups.navigation
        );
      }
      const ready = draft !== null && isReviewed(draft);
      const confirmable = draft !== null && canConfirm(draft);
      const recoveryId = draft?.selection.recoverFromWorkspaceId;
      const recovery = typeof recoveryId === "string";
      const recoveryWorkspace = recovery ? draft?.preview.targetProjects.find((target) => target.workspaceId === recoveryId) : void 0;
      return h(
        "div",
        { ref: root, "data-omb-ui": "settings", "data-omb-settings": "1" },
        h("style", null, STYLE),
        h(DatabaseSection, { t }),
        h(
          "section",
          { className: "omb-card", "aria-labelledby": `${id}-title` },
          h("h4", { id: `${id}-title`, className: "omb-title" }, t("title")),
          h("p", { className: "omb-note" }, t("scope")),
          operation("exportTitle", "exportHint", button("downloadButton", () => {
            void session.download(saveDownload);
          }, { phase: "download" })),
          operation("importTitle", "importHint", button("chooseFile", () => picker.current?.click(), { phase: "reading", ref: chooseButton })),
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
          h("h5", { id: `${id}-review`, className: "omb-section-title", tabIndex: -1, ref: previewTitle }, t("previewTitle")),
          h("p", { className: "omb-note" }, `${t("snapshotFile")} `, h("bdi", null, draft.fileName)),
          recoveryOptions(),
          projectSelection(),
          ready ? metrics(draft.preview.counts) : h("p", { className: "omb-note omb-notes" }, t("reviewRequired")),
          ready ? warnings(draft.preview.warnings) : null,
          recovery ? h("p", { className: "omb-note omb-notes" }, t("recoveryActive", {
            workspace: recoveryWorkspace === void 0 ? recoveryId : workspaceLabel(recoveryWorkspace)
          })) : null,
          recovery && ready && !confirmable ? h("p", { className: "omb-note omb-notes" }, t("recoveryEmpty")) : null,
          feedback("reviewFeedback"),
          h(
            "div",
            { className: "omb-actions" },
            button("refreshPreview", () => {
              void session.refreshPreview();
            }, { phase: "previewing", variant: confirmable ? void 0 : "primary" }),
            button(
              recovery ? "confirmRecovery" : "confirmImport",
              () => {
                void session.apply();
              },
              { disabled: !confirmable, variant: confirmable ? "primary" : void 0, phase: "importing" }
            ),
            button("cancelPreview", () => {
              if (session.cancelPreview()) chooseButton.current?.focus();
            }, { variant: "ghost" })
          )
        ),
        result === null ? null : h(
          "section",
          { className: "omb-card", "aria-labelledby": `${id}-result` },
          h("h5", { id: `${id}-result`, className: "omb-section-title", tabIndex: -1, ref: resultTitle }, t("resultTitle")),
          metrics(result.counts),
          warnings(result.warnings),
          result.backupPath === void 0 ? null : h("p", { className: "omb-note omb-notes" }, `${t("backup")} `, h("bdi", null, result.backupPath)),
          (result.counts.queuedEntities ?? 0) > 0 ? button("viewWaiting", openWaiting) : null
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
