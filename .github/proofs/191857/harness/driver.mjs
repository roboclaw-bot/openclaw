import { spawn, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile, mkdir, rm, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { CLI_HEAD, preflightCli } from "./cli.mjs";
import { fingerprint } from "./observe.mjs";
import { startSlack } from "./slack.mjs";
import { Tape, check, checkServer, parseEndpoint, listen, localGet, startWire } from "./wire.mjs";

const tree = "878d1030a3db47aca0770586066057984ac71728";
const inspectUrl = new URL("./observe.mjs", import.meta.url).href;
export function scenario(input) {
  const id = String(input ?? "").toUpperCase();
  check(["D", "Y", "V", "A", "S", "I", "R", "N"].includes(id), "unknown-case");
  return {
    id,
    private: id !== "A",
    yielded: ["Y", "V"].includes(id),
    restart: ["S", "I"].includes(id),
    interrupt: id === "I",
    visible: ["V", "A"].includes(id),
    reaction: ["R", "N"].includes(id),
    expected: ["D", "Y", "S"].includes(id) ? "consumed_privately" : "delivered",
  };
}
function git(...args) {
  return execFileSync("git", ["--no-replace-objects", "--no-lazy-fetch", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}
export function verifySource() {
  check(
    git("rev-parse", "HEAD") === CLI_HEAD && git("rev-parse", "HEAD^{tree}") === tree,
    "wrong-source",
  );
  check(!git("status", "--porcelain", "--untracked-files=no"), "tracked-drift");
}
export function buildConfig({ slack, wire, model, context, workspace, port, secret, sc, seconds }) {
  const primary = "proof-parent/" + model,
    child = "proof-child/" + model;
  const provider = (baseUrl) => ({
    api: "openai-completions",
    baseUrl,
    apiKey: "local-only",
    models: [
      {
        id: model,
        name: "Local proof model",
        reasoning: false,
        input: ["text"],
        contextWindow: context,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  const tools = [
    "sessions_spawn",
    "subagents",
    ...(sc.yielded ? ["sessions_yield"] : []),
    ...(sc.reaction ? ["message"] : []),
  ];
  return {
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      auth: { mode: "token", token: secret },
      controlUi: { enabled: false },
    },
    discovery: { mdns: { mode: "off" } },
    logging: { level: "silent", consoleLevel: "silent" },
    channels: { slack: slack.slackConfig },
    messages: slack.messages,
    commands: { ownerAllowFrom: slack.ownerAllowFrom },
    plugins: { allow: ["slack"], entries: { slack: { enabled: true } }, slots: { memory: "none" } },
    models: {
      mode: "replace",
      providers: { "proof-parent": provider(wire.parent), "proof-child": provider(wire.child) },
    },
    agents: {
      entries: { main: {} },
      defaults: {
        workspace,
        skipBootstrap: true,
        timeoutSeconds: seconds,
        heartbeat: { every: "0m" },
        model: { primary, fallbacks: [] },
        models: {
          [primary]: { agentRuntime: { id: "openclaw" }, codeMode: sc.reaction },
          [child]: { agentRuntime: { id: "openclaw" }, codeMode: false },
        },
        modelPolicy: { allow: [primary, child] },
        subagents: {
          model: child,
          maxConcurrent: 1,
          maxSpawnDepth: 1,
          runTimeoutSeconds: seconds,
          archiveAfterMinutes: 60,
        },
      },
    },
    tools: {
      allow: tools,
      toolSearch: false,
      codeMode: sc.reaction,
      subagents: { tools: { deny: tools } },
    },
  };
}
function kickoff(sc, tag, channel) {
  const child = "Reply with exactly CHILD-" + tag + ". Do not call tools.";
  const args = {
    task: child,
    label: "proof-" + sc.id,
    runtime: "subagent",
    mode: "run",
    context: "isolated",
    cleanup: "keep",
    ...(sc.private ? { completionTarget: "parent" } : {}),
  };
  const reply = sc.visible
    ? "When the completed child result arrives reply exactly FINAL-" + tag + "."
    : sc.reaction
      ? "On the private child completion, use the JavaScript exec tool once: call message with action react, channel slack, target channel:" +
        channel +
        ", emoji white_check_mark and the original user message timestamp as messageId. Then finish with NO_REPLY."
      : "When the completed result arrives do not call any tool. Reply only NO_REPLY, with no punctuation.";
  const next = sc.yielded
    ? "Immediately after the accepted receipt call sessions_yield with acknowledgment START-" +
      tag +
      ' and message "' +
      reply +
      '". Do not give a normal reply before yielding.'
    : "After acceptance reply exactly START-" + tag + ". Never yield.";
  return (
    "You are the parent. Call sessions_spawn exactly once with this JSON: " +
    JSON.stringify(args) +
    ". " +
    next +
    " " +
    reply
  );
}
export function expectWindow(sc, events, slack, ts, tag) {
  check(
    events.every((x) => x.accepted && x.changed && x.channel === slack.channelId),
    "failed-or-misdirected-effect",
  );
  if (sc.reaction) {
    check(
      events.length === 1 &&
        events[0].method === "reactions.add" &&
        events[0].ts === ts &&
        events[0].name === "white_check_mark",
      "reaction-not-accepted",
    );
    const reactions = slack.reactions(ts);
    check(reactions.length === 1 && reactions[0] === "white_check_mark", "reaction-not-stored");
    return { count: 1, kind: "reactions.add", accepted: true, before: 0, after: 1 };
  }
  if (sc.visible) {
    check(
      events.length === 1 &&
        events[0].method === "chat.postMessage" &&
        events[0].text?.trim() === "FINAL-" + tag,
      "visible-final-not-unique",
    );
    return { count: 1, kind: "chat.postMessage", accepted: true };
  }
  check(events.length === 0, "silent-turn-sent");
  return { count: 0 };
}
export function validatePath(sc, tape, observations) {
  const ref = fingerprint(tape.runId);
  const mine = observations.filter((x) => x.ref === ref);
  const accepted = tape.calls.filter((x) => x.name === "sessions_spawn");
  if (!sc.reaction)
    check(
      accepted.length === 1 &&
        accepted[0].native &&
        (sc.private ? accepted[0].private : accepted[0].omitted),
      "wrong-spawn-contract",
    );
  check((tape.target === "parent") === sc.private, "accepted-target-mismatch");
  check(tape.childRequests === 1 && tape.childAnswers === 1, "child-execution-count");
  const yielded = tape.calls.filter((x) => x.name === "sessions_yield").length;
  check(yielded === (sc.yielded ? 1 : 0), "wrong-yield-count");
  if (sc.yielded)
    check(
      mine.some((x) => x.type === "wake" && x.yieldBatch && x.private && x.delivered),
      "wake-not-proven",
    );
  if (sc.private && !sc.yielded) {
    check(
      observations.some((x) => x.type === "private" && x.completed),
      "private-processing-missing",
    );
    check(
      mine.some((x) => x.type === "before" && x.private && x.consumed && x.delivered && !x.settled),
      "direct-delivery-missing",
    );
  }
  if (!sc.interrupt)
    check(
      mine.some(
        (x) =>
          x.type === "published" &&
          x.terminal &&
          x.ok &&
          x.settled &&
          x.private === sc.private &&
          x.silent === (sc.expected === "consumed_privately"),
      ),
      "settlement-not-published",
    );
  return {
    accepted: true,
    target: sc.private ? "parent" : "default",
    yieldCalls: yielded,
    resumed: sc.yielded,
    privateProcessed: sc.private && !sc.yielded,
    childInference: tape.childAnswers,
  };
}
export function validateProbe(probe, sc) {
  check(probe.request === sc.expected && probe.list === sc.expected, "label-mismatch");
  return { nextInput: probe.request, structuredList: probe.list };
}
export async function run(env = process.env) {
  const sc = scenario(env.PROOF_CASE);
  verifySource();
  if (sc.id === "R")
    return {
      head: CLI_HEAD,
      case: sc.id,
      status: "blocked",
      cli: preflightCli({ head: CLI_HEAD }),
      reason: "no-qualified-outer-only-script-runtime",
    };
  check(
    env.GITHUB_ACTIONS === "true" &&
      env.RUNNER_ENVIRONMENT === "github-hosted" &&
      env.RUNNER_OS === "Linux",
    "requires-isolated-github-runner",
  );
  const port = parseEndpoint(env.PROOF_MODEL_BASE_URL),
    model = env.PROOF_MODEL_ID;
  const seconds = Number(env.PROOF_TIMEOUT_SECONDS || 1200);
  check(Number.isInteger(seconds) && seconds >= 60 && seconds <= 1650, "invalid-deadline");
  const limit = Date.now() + seconds * 1000;
  const inference = await checkServer(port, model);
  const temp = await realpath(env.RUNNER_TEMP || tmpdir());
  const root = await mkdtemp(path.join(temp, "gateway-proof-"));
  let child,
    wire,
    slack,
    stopped = false,
    stage = "setup",
    observerError = false;
  const tape = new Tape(),
    events = [];
  const tag = randomBytes(5).toString("hex").toUpperCase();
  tape.expectChild("CHILD-" + tag, !sc.visible && !sc.reaction);
  const summary = {
    head: CLI_HEAD,
    tree,
    case: sc.id,
    inference,
    transport: "stateful-loopback-slack",
    owner: "synthetic-allowlisted",
    observations: [],
  };
  const wait = async (name, predicate) => {
    stage = name;
    while (Date.now() < limit) {
      check(!child || (child.exitCode === null && child.signalCode === null), "gateway-exit");
      check(!observerError, "observer-failed");
      wire.check();
      if (await predicate()) return;
      await delay(125);
    }
    throw new Error("deadline");
  };
  const stop = async (hard = false) => {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill(hard ? "SIGKILL" : "SIGTERM");
      const force = setTimeout(() => child?.kill("SIGKILL"), 15000);
      try {
        await done;
      } finally {
        clearTimeout(force);
      }
    }
    child = undefined;
  };
  try {
    const reserve = createServer();
    const gatewayPort = await listen(reserve);
    try {
      slack = await startSlack({ gatewayPort });
      wire = await startWire({ upstreamPort: port, model, tape, timeoutMs: seconds * 1000 });
    } finally {
      await new Promise((resolve) => reserve.close(resolve));
    }
    const workspace = path.join(root, "workspace"),
      config = path.join(root, "openclaw.json"),
      state = path.join(root, "state");
    await mkdir(workspace, { mode: 0o700 });
    await mkdir(state, { mode: 0o700 });
    const cfg = buildConfig({
      slack,
      wire,
      model,
      context: inference.context,
      workspace,
      port: gatewayPort,
      secret: randomBytes(32).toString("hex"),
      sc,
      seconds,
    });
    await writeFile(config, JSON.stringify(cfg), { mode: 0o600, flag: "wx" });
    const boot = async (interrupt) => {
      const before = slack.discovery()["auth.test"] ?? 0;
      const cursor = events.length;
      child = spawn(
        process.execPath,
        [
          "--import",
          inspectUrl,
          "dist/entry.js",
          "gateway",
          "run",
          "--bind",
          "loopback",
          "--port",
          String(gatewayPort),
        ],
        {
          stdio: ["ignore", "ignore", "pipe", "pipe"],
          env: {
            PATH: path.dirname(process.execPath) + ":/usr/bin:/bin",
            HOME: root,
            TMPDIR: root,
            TMP: root,
            TEMP: root,
            LANG: "C.UTF-8",
            OPENCLAW_HOME: root,
            OPENCLAW_STATE_DIR: state,
            OPENCLAW_CONFIG_PATH: config,
            OPENCLAW_NO_RESPAWN: "1",
            OPENCLAW_DISABLE_BONJOUR: "1",
            SLACK_API_URL: slack.apiUrl,
            PROOF_OBSERVE_FD: "3",
            PROOF_CHILD_PID_GUARD: String(process.pid),
            PROOF_INTERRUPT: interrupt ? "1" : "0",
          },
        },
      );
      child.stderr.on("data", (chunk) => {
        const s = String(chunk);
        for (const [key, re] of [
          ["config", /Invalid config|unrecognized key|Config validation failed/i],
          ["plugin", /failed to load plugin|plugin.*not found/i],
          ["model", /unknown model|model not found/i],
          ["auth", /No API key|missing credential/i],
          ["module", /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/],
        ])
          if (re.test(s)) summary.diagnostic = key;
      });
      child.on("error", () => {
        observerError = true;
      });
      createInterface({ input: child.stdio[3] }).on("line", (line) => {
        try {
          check(line.length < 1024 && events.length < 500, "observer-limit");
          const event = JSON.parse(line);
          events.push(event);
          if (event.type === "observer-error") observerError = true;
          if (event.type === "stopping") stopped = true;
        } catch {
          observerError = true;
        }
      });
      await wait("gateway-discovery", async () => {
        if (
          !events.slice(cursor).some((e) => e.type === "observer-ready") ||
          !(slack.discovery()["auth.test"] > before)
        )
          return false;
        try {
          await localGet(gatewayPort, "/readyz");
          return true;
        } catch {
          return false;
        }
      });
    };
    await boot(sc.interrupt);
    stage = "ingress";
    const ts = await slack.post(kickoff(sc, tag, slack.channelId));
    await wait(
      "native-spawn-and-kickoff",
      () =>
        tape.runId &&
        tape.childRequests &&
        slack.snapshot().some((x) => x.accepted && x.text?.trim() === "START-" + tag),
    );
    if (sc.yielded)
      await wait("yield-request", () => tape.calls.some((c) => c.name === "sessions_yield"));
    const initial = slack.snapshot();
    check(
      initial.length === 1 &&
        initial[0].method === "chat.postMessage" &&
        initial[0].channel === slack.channelId,
      "unexpected-kickoff",
    );
    check(!slack.reactions(ts).length, "preexisting-reaction");
    const ref = fingerprint(tape.runId);
    const start = events.length;
    wire.releaseChild();
    const settled = (from) =>
      events
        .slice(from)
        .some(
          (x) =>
            ["published", "restored"].includes(x.type) &&
            x.ref === ref &&
            x.ok &&
            x.terminal &&
            x.settled,
        );
    await wait(sc.interrupt ? "before-settlement" : "settlement", () =>
      sc.interrupt ? stopped : settled(start),
    );
    const atCompletion = events.slice(start);
    check(tape.handoffVerified, "missing-fresh-handoff");
    summary.path = { ...validatePath(sc, tape, atCompletion), freshChildResult: true };
    if (sc.visible || sc.reaction)
      await wait("completion-outbound", () => slack.snapshot().length > initial.length);
    if (!sc.visible && !sc.reaction)
      check(tape.lastFinal === "NO_REPLY", "silent-terminal-not-observed");
    summary.outbound = expectWindow(sc, slack.snapshot().slice(initial.length), slack, ts, tag);
    if (sc.reaction) {
      const observed = atCompletion.find((x) => x.type === "private" && x.completed);
      check(
        tape.calls.some((c) => c.scriptReaction) &&
          observed?.runtime === "openclaw" &&
          observed.tools.includes("message") &&
          !observed.failed,
        "nested-reaction-unproven",
      );
      summary.reaction = { nativeInnerMessage: true, outerOnly: false, qualifiesForR: false };
    }
    async function probe() {
      const marker = "PROBE-" + randomUUID();
      const p = tape.probe(marker);
      const n = slack.snapshot().length;
      await slack.post(
        marker +
          " Call subagents with action list exactly once. Do not call any other tool. After the tool returns reply exactly CHECKED-" +
          tag +
          ".",
      );
      await wait("next-input-and-structured-list", () => p.list && slack.snapshot().length > n);
      const effects = slack.snapshot().slice(n);
      check(
        effects.length === 1 &&
          effects[0].accepted &&
          effects[0].method === "chat.postMessage" &&
          effects[0].text?.trim() === "CHECKED-" + tag,
        "probe-extra-effects",
      );
      summary.observations.push(validateProbe(p, sc));
    }
    if (!sc.interrupt) await probe();
    if (sc.restart) {
      const cursor = events.length,
        n = slack.snapshot().length;
      if (sc.interrupt) {
        await wait("confirm-stop", async () =>
          /^State:\s+T/m.test(await readFile("/proc/" + child.pid + "/status", "utf8")),
        );
      }
      await stop(true);
      await boot(false);
      await wait("owner-restart", () => settled(cursor));
      const restored = events
        .slice(cursor)
        .filter((e) => e.ref === ref && ["published", "restored"].includes(e.type));
      check(
        restored.some((e) => e.settled && e.silent === !sc.interrupt),
        "wrong-recovered-state",
      );
      check(slack.snapshot().length === n, "restart-replayed-output");
      summary.restart = { afterInputBeforeCommit: sc.interrupt, recovered: true, replayed: 0 };
      await probe();
    }
    await stop();
    slack.assertHealthy();
    wire.check();
    check(
      slack.snapshot().length ===
        initial.length + summary.outbound.count + summary.observations.length,
      "late-or-replayed-output",
    );
    return { ...summary, status: "pass" };
  } catch (err) {
    const issues = [
      "gateway-exit",
      "observer-failed",
      "unexpected-kickoff",
      "preexisting-reaction",
      "missing-stop",
      "wrong-recovered-state",
      "restart-replayed-output",
      "late-or-replayed-output",
      "label-mismatch",
      "wake-not-proven",
      "direct-delivery-missing",
      "private-processing-missing",
      "child-execution-count",
      "accepted-target-mismatch",
      "wrong-spawn-contract",
      "wrong-yield-count",
      "settlement-not-published",
      "silent-terminal-not-observed",
      "nested-reaction-unproven",
      "silent-turn-sent",
      "reaction-not-accepted",
      "visible-final-not-unique",
      "probe-extra-effects",
      "failed-or-misdirected-effect",
      "unexpected-model",
      "unexpected-tool",
      "wrong-list-row",
      "wrong-probe-count",
      "wrong-probe-action",
      "repeat-probe-call",
      "uncorrelated-list",
      "unexpected-probe-input",
      "historical-probe",
      "missing-fresh-handoff",
      "child-answer-mismatch",
      "invalid-silent-answer",
      "extra-private-turn",
      "missing-runtime-section",
      "missing-or-duplicate-run",
      "missing-or-duplicate-label",
      "not-probe",
      "uncorrelated-spawn",
      "inference-refused",
      "incomplete-generation",
      "deadline",
    ];
    const reason = issues.includes(err?.message) ? err.message : "unclassified";
    return {
      ...summary,
      status: "incomplete",
      stage,
      reason,
      parentRequests: tape.parentRequests,
      childRequests: tape.childRequests,
      called: tape.calls.map((x) => x.name),
      effects: slack?.snapshot().length,
      observer: [...new Set(events.map((x) => (x.type === "armed" ? "armed-" + x.point : x.type)))],
    };
  } finally {
    try {
      await stop(true);
    } finally {
      await Promise.allSettled([wire?.close(), slack?.close()]);
      await rm(root, { recursive: true, force: true });
    }
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const receipt = await run();
    console.log(JSON.stringify(receipt));
    process.exitCode = receipt.status === "pass" ? 0 : receipt.status === "blocked" ? 2 : 1;
  } catch (err) {
    const stage = [
      "wrong-source",
      "tracked-drift",
      "require-loopback-v1",
      "unknown-case",
      "requires-isolated-github-runner",
      "model-mismatch",
      "llama-context",
      "llama-properties",
      "invalid-deadline",
      "use-bare-model-alias",
    ].includes(err.message)
      ? err.message
      : "preflight";
    console.log(JSON.stringify({ status: "incomplete", stage }));
    process.exitCode = 1;
  }
}
