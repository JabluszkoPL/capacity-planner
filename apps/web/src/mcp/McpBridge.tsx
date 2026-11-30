/**
 * Where AI clients' tool calls run: inside the open window, against its store.
 *
 * The Mac app's main process holds the MCP endpoint (its socket, token and
 * switches) and relays each call here as `{ name, args }`. This component
 * runs the tool from @planner/mcp on the live state and, for a change,
 * dispatches the tool's actions - the same typed actions a click dispatches -
 * so the edit is diffed, stamped, persisted and synced exactly like one made
 * by hand. It then waits for the store to take the new state before replying,
 * so a client's next call reads what it just wrote.
 *
 * refresh_tracker is the one tool that needs more than the store: the tool
 * picks the trackers, and this component runs the app's own Refresh for each
 * (`lib/refreshTracker.ts`, the code behind the button) with this window's
 * Jira settings and transport. The credentials go only to that function and
 * from there into the Authorization header of a request to Jira; the reply
 * carries the reading or the app's failure message, scrubbed of them anyway.
 *
 * Renders nothing, and does nothing outside the Mac app (`window.planner.mcp`
 * is absent in a browser tab).
 */
import { useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { reducer, useAppStore } from "@planner/client-runtime";
import type { Action } from "@planner/client-runtime/actions";
import { newId, todayISO, type AppState, type ID } from "@planner/core";
import { basicAuth, type JiraTransport } from "@planner/jira";
import {
  finishRefresh,
  runTool,
  ToolError,
  type RefreshAttempt,
  type ToolContext,
  type ToolOutcome,
} from "@planner/mcp";
import { hostBridge, type McpCallReply } from "../lib/hostBridge";
import { readTagAliases } from "../lib/tagAliases";
import { readJiraSettings, type JiraSettings } from "../lib/jiraSettings";
import { createJiraTransport } from "../lib/jiraTransport";
import { refreshActions, refreshTracker } from "../lib/refreshTracker";
import { useToast } from "../components/ui/Toast";

/** Longest a reply waits for the store to take a change. */
const COMMIT_WAIT_MS = 2000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Take the credentials out of a message bound for an AI client. The app's
 * own failure messages never contain them; this is so a future one that
 * echoes a request cannot leak them either.
 */
export function redactCredentials(text: string, s: JiraSettings): string {
  const email = s.email.trim();
  const token = s.apiToken.trim();
  const secrets = [
    token,
    email,
    email && token ? basicAuth(email, token).replace(/^Basic\s+/, "") : "",
  ].filter((v) => v.length >= 4);
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out;
}

export function McpBridge({
  jiraTransport,
}: {
  /** For tests: how to reach Jira. The app picks one as the button does. */
  jiraTransport?: JiraTransport;
} = {}) {
  const mcp = hostBridge()?.mcp;
  const { state, ready, dispatch } = useAppStore();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const transport = useMemo(
    () => jiraTransport ?? createJiraTransport(),
    [jiraTransport],
  );

  // Refs, so the call handler sees the latest of each without the bridge
  // re-registering with the main process on every render.
  const stateRef = useRef<AppState>(state);
  const pathRef = useRef(location.pathname);
  const navigateRef = useRef(navigate);
  const toastRef = useRef(toast);
  const waiters = useRef<(() => void)[]>([]);
  /** Refreshes run one at a time: Jira rate-limits per account. */
  const refreshQueue = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    stateRef.current = state;
    const pending = waiters.current;
    waiters.current = [];
    for (const done of pending) done();
  }, [state]);
  useEffect(() => {
    pathRef.current = location.pathname;
  }, [location.pathname]);
  useEffect(() => {
    navigateRef.current = navigate;
    toastRef.current = toast;
  }, [navigate, toast]);

  useEffect(() => {
    if (!mcp || !ready) return;

    const context = (): ToolContext => ({
      state: stateRef.current,
      today: todayISO(),
      now: new Date().toISOString(),
      newId,
      reduce: reducer,
      view: { path: pathRef.current },
      tagAliases: readTagAliases(),
    });

    /** Dispatch, then wait until the store has taken the change. */
    const commit = async (actions: readonly Action[]) => {
      if (actions.length === 0) return;
      const committed = new Promise<void>((resolve) => {
        waiters.current.push(resolve);
        setTimeout(resolve, COMMIT_WAIT_MS);
      });
      for (const action of actions) dispatch(action);
      await committed;
    };

    /** The Refresh button, once per tracker, one after another. */
    const refreshFromJira = async (
      trackerIds: readonly ID[],
    ): Promise<RefreshAttempt[]> => {
      const settings = readJiraSettings();
      const attempts: RefreshAttempt[] = [];
      for (const trackerId of trackerIds) {
        const tracker = stateRef.current.trackers?.find(
          (t) => t.id === trackerId,
        );
        if (!tracker) {
          attempts.push({
            trackerId,
            ok: false,
            failure: "deleted",
            message: "The tracker was deleted before it could be refreshed.",
          });
          continue;
        }
        const outcome = await refreshTracker({
          tracker,
          settings,
          transport,
          state: stateRef.current,
          today: todayISO(),
          now: new Date().toISOString(),
          tagAliases: readTagAliases(),
        });
        if (outcome.ok) {
          await commit(refreshActions(trackerId, outcome));
          attempts.push({ trackerId, ok: true });
        } else {
          const message = redactCredentials(outcome.message, settings);
          attempts.push({
            trackerId,
            ok: false,
            failure: outcome.kind,
            message,
          });
          console.warn(
            `[mcp] refresh_tracker ${tracker.initiativeKey}: ${outcome.kind}`,
          );
          // Not an error toast: that copies itself to the clipboard, and a
          // call the user did not just make must not replace what they copied.
          toastRef.current(
            `AI assistant could not refresh ${tracker.initiativeKey}: ${message}`,
          );
        }
      }
      return attempts;
    };

    const refresh = async (trackerIds: ID[]): Promise<ToolOutcome> => {
      const run = refreshQueue.current.then(async () => {
        // Measured from when this refresh starts, not when it was queued, so
        // previousRefresh is the snapshot this call replaced.
        const before = stateRef.current;
        const attempts = await refreshFromJira(trackerIds);
        return { before, attempts };
      });
      refreshQueue.current = run.catch(() => undefined);
      const { before, attempts } = await run;
      return finishRefresh(context(), attempts, before);
    };

    return mcp.serve(async (name, args, allowWrites): Promise<McpCallReply> => {
      try {
        let out = runTool(name, isRecord(args) ? args : {}, context(), {
          allowWrites,
        });
        await commit(out.actions);
        if (out.refresh) out = await refresh(out.refresh.trackerIds);
        if (out.navigate && out.navigate !== pathRef.current) {
          navigateRef.current(out.navigate);
        }
        if (out.notice) toastRef.current(`AI assistant: ${out.notice}`);
        return { result: out.result };
      } catch (err) {
        if (err instanceof ToolError) return { error: err.message };
        console.error(`[mcp] ${name} failed`, err);
        return {
          error: `Planner could not run ${name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    });
  }, [mcp, ready, dispatch, transport]);

  return null;
}
