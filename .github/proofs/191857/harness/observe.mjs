import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { Session } from "node:inspector";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const fingerprint = (id) => createHash("sha256").update(id).digest("hex").slice(0, 24);
export { fingerprint };
const symbol = "([A-Za-z_$][\\w$]*)";
const suffix = "(?:\\$[\\w$]+|_\\d+)?";
export function anchors(source) {
  const result = [];
  const scan = (re, make) => {
    for (const m of source.matchAll(re)) {
      const before = source.slice(0, m.index + m[0].indexOf(m[1]));
      const point = make(m);
      if (!point) continue;
      const lines = before.split("\n");
      result.push({ ...point, lineNumber: lines.length - 1, columnNumber: lines.at(-1).length });
    }
  };
  const entry = new RegExp(
    "function\\s+resolvePrivateCompletionDeliveryResult" +
      suffix +
      "\\s*\\(\\s*" +
      symbol +
      "[^)]*\\)\\s*\\{\\s*",
    "g",
  );
  for (const m of source.matchAll(entry)) {
    const lines = source.slice(0, m.index + m[0].length).split("\n");
    const a = m[1];
    const meta = "(" + a + "?.result?.meta??" + a + "?.meta)";
    result.push({
      type: "private",
      lineNumber: lines.length - 1,
      columnNumber: lines.at(-1).length,
      expression:
        "({ok:" +
        a +
        '?.status==="ok",input:' +
        a +
        "?.inputProcessingCompleted===true,harness:" +
        meta +
        "?.agentMeta?.agentHarnessId,tools:" +
        meta +
        "?.toolSummary?.tools,failures:" +
        meta +
        "?.toolSummary?.failures,yielded:" +
        meta +
        "?.yielded===true,pending:" +
        meta +
        "?.continuationPending===true})",
    });
  }
  scan(
    new RegExp(
      "(resolveRequesterDeliveryOutcome" +
        suffix +
        ")\\s*\\(\\s*\\[\\s*" +
        symbol +
        "\\s*\\]\\s*,\\s*" +
        symbol +
        "\\s*\\)",
      "g",
    ),
    (m) => {
      const e = m[2],
        d = m[3];
      return {
        type: "before",
        expression:
          "({id:" +
          e +
          ".runId,private:" +
          e +
          '.completionTarget==="parent",consumed:' +
          e +
          '.delivery?.requesterDelivery?.state==="consumed",settled:' +
          e +
          '.delivery?.status==="delivered",delivered:' +
          d +
          ".delivered===true,silent:" +
          d +
          ".requesterVisibleFinalDelivered===false})",
      };
    },
  );
  scan(
    new RegExp(
      "(resolveRequesterDeliveryOutcome" +
        suffix +
        ")\\s*\\(\\s*" +
        symbol +
        "\\s*,\\s*" +
        symbol +
        "\\s*\\)",
      "g",
    ),
    (m) => {
      const near = source.slice(Math.max(0, m.index - 12000), m.index);
      if (
        !near.includes("requesterYieldBatch") &&
        !near.includes("settleBatch") &&
        !near.includes("dispatchPrepared")
      )
        return;
      const e = m[2] + "?.[0]",
        d = m[3];
      return {
        type: "wake",
        expression:
          "({id:" +
          e +
          "?.runId,private:" +
          e +
          '?.completionTarget==="parent",yieldBatch:' +
          e +
          "?.requesterSettleWake?.requesterYieldBatch===true,consumed:" +
          e +
          '?.delivery?.requesterDelivery?.state==="consumed",delivered:' +
          d +
          "?.delivered===true,silent:" +
          d +
          "?.requesterVisibleFinalDelivered===false})",
      };
    },
  );
  const publication = new RegExp(
    "function\\s+(publishSubagentRunsAfterAtomicStore|rememberRestoredSubagentRunNotification)" +
      suffix +
      "\\s*\\(\\s*" +
      symbol +
      "[^)]*\\)\\s*\\{\\s*",
    "g",
  );
  for (const m of source.matchAll(publication)) {
    const lines = source.slice(0, m.index + m[0].length).split("\n");
    const restore = m[1].startsWith("remember");
    const obj = restore
      ? m[2]
      : "(" + m[2] + ".size===1?" + m[2] + ".values().next().value:undefined)";
    result.push({
      type: restore ? "restored" : "published",
      lineNumber: lines.length - 1,
      columnNumber: lines.at(-1).length,
      expression:
        "({id:" +
        obj +
        "?.runId,private:" +
        obj +
        '?.completionTarget==="parent",consumed:' +
        obj +
        '?.delivery?.requesterDelivery?.state==="consumed",settled:' +
        obj +
        '?.delivery?.status==="delivered",silent:' +
        obj +
        "?.delivery?.consumedPrivately===true,terminal:" +
        obj +
        '?.execution?.status==="terminal",ok:' +
        obj +
        '?.execution?.outcome?.status==="ok",yieldBatch:' +
        obj +
        "?.requesterSettleWake?.requesterYieldBatch===true})",
    });
  }
  return result;
}
export function attachObserver({ matches, emit, stop }) {
  const session = new Session();
  session.connect();
  const points = new Map();
  let completed = false;
  const onFail = () => emit({ type: "observer-error" });
  session.on("Debugger.scriptParsed", ({ params: { url, scriptId } }) => {
    if (!matches(url)) return;
    session.post("Debugger.getScriptSource", { scriptId }, (err, r) => {
      if (err || !r?.scriptSource) return;
      if (
        !r.scriptSource.includes("resolvePrivateCompletionDeliveryResult") &&
        !r.scriptSource.includes("resolveRequesterDeliveryOutcome") &&
        !r.scriptSource.includes("publishSubagentRunsAfterAtomicStore") &&
        !r.scriptSource.includes("rememberRestoredSubagentRunNotification")
      )
        return;
      for (const a of anchors(r.scriptSource)) {
        session.post(
          "Debugger.setBreakpoint",
          { location: { scriptId, lineNumber: a.lineNumber, columnNumber: a.columnNumber } },
          (e, b) => {
            if (!e && b?.breakpointId) {
              points.set(b.breakpointId, a);
              emit({ type: "armed", point: a.type });
            }
          },
        );
      }
    });
  });
  session.on("Debugger.paused", ({ params: p }) => {
    const point = p.hitBreakpoints?.map((k) => points.get(k)).find(Boolean);
    const resume = () => session.post("Debugger.resume", () => {});
    if (!point) {
      resume();
      return;
    }
    session.post(
      "Debugger.evaluateOnCallFrame",
      {
        callFrameId: p.callFrames[0].callFrameId,
        expression: point.expression,
        returnByValue: true,
        throwOnSideEffect: true,
        silent: true,
      },
      (err, r) => {
        try {
          const value = r?.result?.value;
          if (err || r?.exceptionDetails || !value) {
            onFail();
            return;
          }
          if (point.type === "private") {
            const tools = Array.isArray(value.tools)
              ? value.tools.map((x) =>
                  [
                    "exec",
                    "wait",
                    "message",
                    "dispatch_action",
                    "mcp__openclaw__exec",
                    "mcp_openclaw_exec",
                  ].includes(x)
                    ? x
                    : "other",
                )
              : [];
            const runtime = ["openclaw", "copilot", "claude-cli", "google-gemini-cli"].includes(
              value.harness,
            )
              ? value.harness
              : "unknown";
            completed = value.input && value.ok && !value.pending && !value.yielded;
            emit({ type: "private", completed, runtime, tools, failed: Boolean(value.failures) });
          } else if (typeof value.id === "string") {
            const { id, ...booleans } = value;
            const event = { type: point.type, ref: fingerprint(id), ...booleans };
            emit(event);
            if (
              point.type === "before" &&
              completed &&
              event.private &&
              event.consumed &&
              event.delivered &&
              event.silent &&
              !event.settled &&
              stop
            )
              stop();
          }
        } finally {
          resume();
        }
      },
    );
  });
  session.post("Debugger.enable", { maxScriptsCacheSize: 16000000 });
  return () => session.disconnect();
}
if (
  isMainThread &&
  process.env.PROOF_OBSERVE_FD === "3" &&
  process.env.PROOF_CHILD_PID_GUARD === String(process.ppid)
) {
  const base = pathToFileURL(path.resolve("dist") + path.sep).href;
  const emit = (event) => writeSync(3, JSON.stringify(event) + "\n");
  const stop =
    process.env.PROOF_INTERRUPT === "1"
      ? () => {
          emit({ type: "stopping" });
          process.kill(process.pid, "SIGSTOP");
        }
      : undefined;
  attachObserver({
    matches: (url) =>
      url.startsWith(base) && /\.m?js$/.test(url) && !url.includes("/node_modules/"),
    emit,
    stop,
  });
  emit({ type: "observer-ready" });
}
