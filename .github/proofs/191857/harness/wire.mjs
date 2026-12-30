import { once } from "node:events";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

export const host = "127.0.0.1";
export function check(ok, code) {
  if (!ok) throw new Error(code);
}
export function parseEndpoint(url) {
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1):([1-9][0-9]{3,4})\/v1\/?$/.exec(url);
  check(match && +match[1] >= 1024 && +match[1] <= 65535, "require-loopback-v1");
  return +match[1];
}
export async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}
export async function closeServer(server) {
  if (!server.listening) return;
  const end = once(server, "close");
  server.close();
  server.closeAllConnections();
  await end;
}
async function readBytes(stream) {
  let n = 0;
  const chunks = [];
  for await (const x of stream) {
    n += x.length;
    check(n <= 8388608, "wire-limit");
    chunks.push(x);
  }
  return Buffer.concat(chunks);
}
export async function localGet(port, path) {
  check(["/readyz", "/v1/models", "/props"].includes(path), "unsupported-path");
  const req = http.get({
    hostname: host,
    port,
    path,
    agent: false,
    signal: AbortSignal.timeout(4000),
  });
  const [r] = await once(req, "response");
  check(r.statusCode === 200, "not-ready");
  return JSON.parse((await readBytes(r)).toString());
}
export async function checkServer(p, model) {
  check(/^[A-Za-z0-9][A-Za-z0-9._-]{1,100}$/.test(model), "use-bare-model-alias");
  const models = await localGet(p, "/v1/models");
  check(models.data?.length === 1 && models.data[0].id === model, "model-mismatch");
  const props = await localGet(p, "/props");
  const context = props.default_generation_settings?.n_ctx ?? props.n_ctx;
  check(Number.isSafeInteger(context) && context >= 32768, "llama-context");
  check(
    props.total_slots >= 1 && typeof props.chat_template === "string" && props.chat_template.length,
    "llama-properties",
  );
  return { context, slots: props.total_slots, model };
}
const textOf = (v) =>
  typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => x?.text ?? "").join("\n") : "";
function records(value, out = [], depth = 0) {
  if (depth > 8 || out.length > 80) return out;
  if (typeof value === "string") {
    const s = value.trim();
    if (s.startsWith("{") || s.startsWith("[")) {
      try {
        return records(JSON.parse(s), out, depth + 1);
      } catch {}
    }
  } else if (Array.isArray(value)) {
    for (const x of value.slice(0, 16)) records(x, out, depth + 1);
  } else if (value && typeof value === "object") {
    out.push(value);
    for (const key of [
      "text",
      "value",
      "output",
      "result",
      "content",
      "details",
      "structuredContent",
      "data",
    ])
      records(value[key], out, depth + 1);
  }
  return out;
}
export function requestLabel(messages, id, marker) {
  check(typeof id === "string" && id.length > 0, "no-spawn-id");
  const i = messages.findLastIndex((m) => m.role === "user" && textOf(m.content).includes(marker));
  check(i >= 0, "not-probe");
  const current = textOf(messages[i].content);
  const previous = messages[i - 1];
  const context =
    previous && ["user", "system", "developer"].includes(previous.role)
      ? textOf(previous.content)
      : "";
  const all = context + "\n" + current.slice(0, current.lastIndexOf(marker));
  check(!/PROBE-[a-z0-9-]+\s+Call subagents/i.test(all), "historical-probe");
  const start = Math.max(
    ...[
      "## Recently Completed Subagents",
      "## Child results awaiting delivery",
      "## Recent Subagents",
    ].map((x) => all.lastIndexOf(x)),
  );
  check(start >= 0, "missing-runtime-section");
  const lines = all
    .slice(start)
    .split("\n")
    .filter(
      (row) =>
        row.includes("run=" + id + ";") || row.includes("run_json=" + JSON.stringify(id) + ";"),
    );
  check(lines.length === 1, "missing-or-duplicate-run");
  const matches = [...lines[0].split("task_json=")[0].matchAll(/(?:^|[ ;])delivery=([a-z_]+);/g)];
  check(matches.length === 1, "missing-or-duplicate-label");
  return matches[0][1];
}
export function toolReceipts(messages) {
  const calls = new Map(),
    results = [];
  for (const m of messages) {
    if (m.role === "assistant")
      for (const c of m.tool_calls ?? []) calls.set(c.id, c.function.name);
    if (m.role !== "tool" || !m.tool_call_id || !calls.has(m.tool_call_id)) continue;
    const name = calls.get(m.tool_call_id).replace(/^mcp__openclaw__|^mcp_openclaw_/, "");
    for (const x of records(m.content)) {
      if (
        ["sessions_spawn", "exec", "wait", "dispatch_action"].includes(name) &&
        x.status === "accepted" &&
        typeof x.runId === "string" &&
        x.childSessionKey
      ) {
        results.push({
          type: "spawn",
          id: m.tool_call_id,
          runId: x.runId,
          target: x.completionTarget,
        });
      }
      if (name === "sessions_yield" && x.status === "yielded")
        results.push({ type: "yield", id: m.tool_call_id });
      if (
        ["subagents", "exec", "wait", "dispatch_action"].includes(name) &&
        x.status === "ok" &&
        x.action === "list" &&
        Array.isArray(x.recent)
      ) {
        results.push({
          type: "list",
          id: m.tool_call_id,
          rows: x.recent.map((r) => ({ runId: r.runId, label: r.deliveryStatus })),
        });
      }
    }
  }
  return results;
}
export class Tape {
  constructor() {
    this.probes = [];
    this.calls = [];
    this.childRequests = 0;
    this.parentRequests = 0;
    this.childAnswers = 0;
    this.yieldReceipt = false;
    this.lastFinal = "";
  }
  expectChild(sentinel, silent) {
    this.sentinel = sentinel;
    this.silent = silent;
  }
  probe(marker) {
    check(this.runId, "probe-before-spawn");
    const p = { marker, cursor: this.calls.length };
    this.probes.push(p);
    return p;
  }
  input(scope, body) {
    check(Array.isArray(body.messages) && body.messages.length > 0, "missing-messages");
    check(this.parentRequests + this.childRequests < 30, "turn-budget");
    if (scope === "child") {
      this.childRequests++;
      return;
    }
    this.parentRequests++;
    const probe = this.probes.at(-1);
    const messages = body.messages;
    if (this.childAnswers && !probe && this.sentinel && !this.handoffVerified) {
      const last = messages.findLastIndex((m) => ["assistant", "tool"].includes(m.role));
      const fresh = messages
        .slice(last + 1)
        .filter((m) => ["user", "developer", "system"].includes(m.role))
        .map((m) => textOf(m.content))
        .join("\n");
      const block = "Child result:\n<prompt-data>\n" + this.sentinel + "\n</prompt-data>";
      const event =
        fresh.includes("[Internal task completion event]") &&
        fresh.split("\n").some((line) => line.trim() === this.sentinel);
      check(fresh.includes(block) || event, "missing-fresh-handoff");
      this.handoffInput = this.parentRequests;
    }
    if (probe && !probe.request) {
      probe.request = requestLabel(messages, this.runId, probe.marker);
    } else if (probe) {
      const i = messages.findLastIndex(
        (m) => m.role === "user" && textOf(m.content).includes(probe.marker),
      );
      check(i >= 0 && probe.callId && !probe.list, "unexpected-probe-input");
      const fresh = messages.slice(i + 1);
      const receipts = toolReceipts(fresh).filter((r) => r.type === "list");
      check(
        receipts.length === 1 &&
          receipts[0].id === probe.callId &&
          fresh.filter((m) => m.role === "tool").length === 1,
        "uncorrelated-list",
      );
      const rows = receipts[0].rows.filter((x) => x.runId === this.runId);
      check(rows.length === 1 && typeof rows[0].label === "string", "wrong-list-row");
      probe.list = rows[0].label;
    }
    for (const r of toolReceipts(messages)) {
      if (r.type === "spawn") {
        check(!this.runId || this.runId === r.runId, "more-than-one-spawn");
        if (!this.runId)
          check(
            this.calls.some((x) => x.id === r.id),
            "uncorrelated-spawn",
          );
        this.runId = r.runId;
        this.target = r.target;
      }
      if (r.type === "yield") this.yieldReceipt = true;
    }
  }
  output(scope, calls, answer) {
    if (scope === "child") {
      check(!calls.length && answer.trim().length, "child-not-text");
      check(!this.sentinel || answer.trim() === this.sentinel, "child-answer-mismatch");
      this.childAnswers++;
      return;
    }
    const probe = this.probes.at(-1);
    if (probe) {
      if (probe.callId) check(!calls.length && !!probe.list, "repeat-probe-call");
      else {
        check(
          calls.length === 1 && calls[0].id && !this.calls.some((c) => c.id === calls[0].id),
          "wrong-probe-count",
        );
        const c = calls[0];
        const params = JSON.parse(c.args || "{}");
        check(c.name === "subagents" && params.action === "list", "wrong-probe-action");
        probe.callId = c.id;
      }
    } else if (this.handoffInput === this.parentRequests && this.handoffInput) {
      check(
        !this.silent || (!calls.length && answer.trim() === "NO_REPLY"),
        "invalid-silent-answer",
      );
      this.handoffVerified = true;
    } else if (this.handoffVerified && this.silent) throw new Error("extra-private-turn");
    this.lastFinal = answer.trim();
    for (const c of calls) {
      const name = c.name.replace(/^mcp__openclaw__|^mcp_openclaw_/, "");
      check(
        [
          "sessions_spawn",
          "sessions_yield",
          "subagents",
          "exec",
          "wait",
          "message",
          "dispatch_action",
          "tool_search",
          "tool_describe",
        ].includes(name),
        "unexpected-tool",
      );
      const args = JSON.parse(c.args || "{}");
      const event = { id: c.id, name };
      if (name === "sessions_spawn")
        Object.assign(event, {
          private: args.completionTarget === "parent",
          omitted: args.completionTarget === undefined,
          native:
            (!args.runtime || args.runtime === "subagent") &&
            !args.visible &&
            !args.collect &&
            !args.thread &&
            (!args.mode || args.mode === "run"),
        });
      if (name === "exec")
        event.scriptReaction =
          typeof args.code === "string" &&
          /\bmessage\s*\(/.test(args.code) &&
          /\breact\b/.test(args.code);
      this.calls.push(event);
    }
  }
}
export class Parser {
  constructor(stream) {
    this.stream = stream;
    this.decoder = new StringDecoder("utf8");
    this.buf = "";
    this.calls = new Map();
    this.text = "";
    this.bytes = 0;
    this.finished = false;
  }
  event(data) {
    if (!data || data === "[DONE]") return;
    const obj = JSON.parse(data);
    check(!obj.error && Array.isArray(obj.choices), "bad-inference");
    for (const c of obj.choices) {
      check(c.index === 0, "unexpected-choice");
      const d = c.delta ?? c.message ?? {};
      this.text += textOf(d.content);
      for (const [i, t] of (d.tool_calls ?? []).entries()) {
        const k = t.index ?? i;
        const prev = this.calls.get(k) ?? { id: "", name: "", args: "" };
        prev.id = t.id || prev.id;
        prev.name += t.function?.name ?? "";
        prev.args += t.function?.arguments ?? "";
        this.calls.set(k, prev);
      }
      if (c.finish_reason) {
        check(["stop", "tool_calls"].includes(c.finish_reason), "incomplete-generation");
        this.finished = true;
      }
    }
  }
  push(chunk) {
    this.bytes += chunk.length;
    check(this.bytes <= 8388608, "response-limit");
    this.buf += this.decoder.write(chunk);
    if (this.stream) {
      let i;
      while ((i = this.buf.indexOf("\n")) !== -1) {
        const row = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (row.startsWith("data:")) this.event(row.slice(5).trim());
      }
    }
  }
  finish() {
    this.buf += this.decoder.end();
    if (!this.stream) this.event(this.buf);
    else if (this.buf.trim().startsWith("data:")) this.event(this.buf.trim().slice(5).trim());
    check(this.finished, "no-inference-finish");
    return { calls: [...this.calls.values()], answer: this.text };
  }
}
export async function startWire({ upstreamPort, model, tape, timeoutMs }) {
  let release, broken;
  const childGate = new Promise((resolve) => {
    release = resolve;
  });
  const active = new Set();
  const server = http.createServer(async (req, res) => {
    const abort = new AbortController();
    active.add(abort);
    try {
      const m = /^\/(parent|child)\/v1\/chat\/completions$/.exec(req.url);
      if (!m || req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      const raw = await readBytes(req);
      const request = JSON.parse(raw.toString());
      check(request.model === model, "unexpected-model");
      tape.input(m[1], request);
      if (m[1] === "child") await childGate;
      check(!broken && !abort.signal.aborted, "cancelled-inference");
      const up = http.request({
        hostname: host,
        port: upstreamPort,
        path: "/v1/chat/completions",
        method: "POST",
        agent: false,
        headers: { "content-type": "application/json", "content-length": raw.length },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]),
      });
      res.once("close", () => {
        if (!res.writableEnded) abort.abort();
      });
      const result = once(up, "response");
      up.end(raw);
      const [reply] = await result;
      check(reply.statusCode === 200, "inference-refused");
      const parser = new Parser(request.stream === true);
      res.writeHead(200, {
        "content-type": request.stream ? "text/event-stream" : "application/json",
      });
      for await (const chunk of reply) {
        parser.push(chunk);
        res.write(chunk);
      }
      const { calls, answer } = parser.finish();
      tape.output(m[1], calls, answer);
      res.end();
    } catch (err) {
      broken ??= err;
      abort.abort();
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {
      active.delete(abort);
    }
  });
  const p = await listen(server);
  return {
    parent: "http://" + host + ":" + p + "/parent/v1",
    child: "http://" + host + ":" + p + "/child/v1",
    releaseChild: release,
    check() {
      if (broken) throw broken;
    },
    async close() {
      for (const a of active) a.abort();
      release();
      await closeServer(server);
    },
  };
}
