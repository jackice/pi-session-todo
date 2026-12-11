import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import type { SessionEntryLike } from "./src/persistence.ts";
import { TodoSession } from "./src/session.ts";
import { countTasks, isAllCompleted, type TodoMode } from "./src/types.ts";
import { createSessionTodoTool } from "./src/tool.ts";
import { createSessionTodoWidget, TODO_WIDGET_KEY } from "./src/widget.ts";

const DEFAULT_HIDE_MS = 60_000;

export default function sessionTodoExtension(pi: ExtensionAPI): void {
  const branchMarker = "session-todo-branch";
  let session: TodoSession | undefined;
  let currentCtx: ExtensionContext | undefined;
  let widgetEnabled = true;
  let widgetMounted = false;
  let widgetExpanded = false;
  let hideTimer: NodeJS.Timeout | undefined;

  const clearHideTimer = (): void => {
    if (hideTimer !== undefined) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
    }
  };

  const unmountWidget = (): void => {
    if (!widgetMounted) return;
    widgetMounted = false;
    currentCtx?.ui.setWidget(TODO_WIDGET_KEY, undefined);
  };

  const syncWidget = (ctx: ExtensionContext, refresh = false): void => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    if (!widgetEnabled || session === undefined || !session.snapshot.phases.some((phase) => phase.tasks.length > 0)) {
      unmountWidget();
      return;
    }
    if (widgetMounted && !refresh) return;
    const target = session;
    ctx.ui.setWidget(
      TODO_WIDGET_KEY,
      (tui, theme) => createSessionTodoWidget(target, tui, theme, { expanded: widgetExpanded }),
      { placement: "aboveEditor" },
    );
    widgetMounted = true;
  };

  const scheduleHide = (): void => {
    clearHideTimer();
    if (!widgetMounted || session === undefined || !isAllCompleted(session.snapshot)) return;
    const ms = hideAfterMs(pi);
    if (ms < 0) return;
    if (ms === 0) {
      unmountWidget();
      return;
    }
    const revision = session.snapshot.revision;
    hideTimer = setTimeout(() => {
      hideTimer = undefined;
      if (session === undefined) return;
      if (session.snapshot.revision !== revision || !isAllCompleted(session.snapshot)) return;
      unmountWidget();
    }, ms);
    hideTimer.unref?.();
  };

  const buildSession = (ctx: ExtensionContext): TodoSession => {
    const mode: TodoMode = session?.snapshot.mode ?? "serial";
    return new TodoSession(
      {
        appendEntry(customType, data) {
          pi.appendEntry(customType, data);
        },
        entries() {
          return ctx.sessionManager.getBranch().map(toEntryLike);
        },
      },
      mode,
    );
  };

  const publishSnapshot = (): void => {
    if (currentCtx === undefined || session === undefined || pi.events === undefined) return;
    pi.events?.emit("jackice:session-todo:snapshot:v1", {
      protocolVersion: 1,
      sessionId: currentCtx.sessionManager.getSessionId(),
      revision: session.snapshot.revision,
      snapshot: session.snapshot,
      degraded: session.degraded,
    });
  };

  const onStateChange = (): void => {
    if (currentCtx === undefined) return;
    publishSnapshot();
    syncWidget(currentCtx);
    scheduleHide();
  };

  pi.registerFlag("session-todo-hide-ms", {
    description: "Hide the session TODO HUD after all tasks complete (ms; -1 disables, 0 immediate)",
    type: "string",
  });

  pi.registerTool(createSessionTodoTool(() => session));

  pi.registerCommand("session-todo", {
    description: "Session TODO HUD: expand | collapse | show | hide | status",
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const command = args.trim().split(/\s+/, 1)[0] ?? "";
      if (command === "expand" || command === "collapse" || command === "show") {
        if (command !== "show") widgetExpanded = command === "expand";
        widgetEnabled = true;
        syncWidget(ctx, command !== "show");
        scheduleHide();
        return;
      }
      if (command === "hide") {
        widgetEnabled = false;
        clearHideTimer();
        unmountWidget();
        return;
      }
      if (command === "status") {
        if (session === undefined) {
          ctx.ui.notify("session todo is not ready", "warning");
          return;
        }
        const counts = countTasks(session.snapshot);
        const degraded = session.degraded ? ` read-only: ${session.reason ?? "corrupt snapshot"}` : "";
        ctx.ui.notify(
          `session todo revision=${session.snapshot.revision} total=${counts.total} done=${counts.completed}${degraded}`,
          session.degraded ? "warning" : "info",
        );
        return;
      }
      ctx.ui.notify("usage: /session-todo expand|collapse|show|hide|status", "warning");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    currentCtx = ctx;
    clearHideTimer();
    session = buildSession(ctx);
    session.subscribe(onStateChange);
    publishSnapshot();
    widgetEnabled = true;
    widgetExpanded = false;
    syncWidget(ctx, true);
    scheduleHide();
  });

  pi.on("session_tree", (_event, ctx) => {
    currentCtx = ctx;
    clearHideTimer();
    unmountWidget();
    widgetExpanded = false;
    widgetEnabled = true;
    session?.reload();
    if (session !== undefined && session.snapshot.phases.length > 0 && !session.degraded) {
      try {
        // navigateTree 无 label 时不会自行落盘叶节点；标记 entry 固定当前分支，
        // 使 switch/reload 后仍能读取回退点的快照。
        pi.appendEntry(branchMarker, { revision: session.snapshot.revision });
      } catch {
        // 标记仅用于持久化分支选择，失败不阻塞 HUD。
      }
    }
  });

  pi.on("session_shutdown", () => {
    clearHideTimer();
    unmountWidget();
    session = undefined;
    currentCtx = undefined;
  });
}

function toEntryLike(entry: SessionEntry): SessionEntryLike {
  if (entry.type === "custom") {
    return { type: entry.type, customType: entry.customType, data: entry.data };
  }
  return { type: entry.type };
}

function hideAfterMs(pi: ExtensionAPI): number {
  const raw = pi.getFlag("session-todo-hide-ms");
  const value = typeof raw === "string" ? raw : process.env.PI_SESSION_TODO_HIDE_MS;
  if (value === undefined || value === "") return DEFAULT_HIDE_MS;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : DEFAULT_HIDE_MS;
}
