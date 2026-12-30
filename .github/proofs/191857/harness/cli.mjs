import { spawnSync } from "node:child_process";

export const CLI_HEAD = "3d421216fa494555f17019bb634d1083cdec8ee5";

const refused = { eligible: false, proof: false, evidence: "source-only" };
const runner = "src/agents/cli-runner/";
const noProjection = ["toolSurfacePresentation", "createCodeModeTools", "applyCodeModeCatalog"];

function show(repoRoot, ...args) {
  const result = spawnSync(
    "git",
    [
      "--no-lazy-fetch",
      "--no-replace-objects",
      "--no-pager",
      "show",
      "--no-ext-diff",
      "--no-textconv",
      ...args,
    ],
    {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: 512 * 1024,
      timeout: 5000,
    },
  );
  if (result.error || result.status !== 0 || !result.stdout) {
    throw new Error("source-unavailable");
  }
  return result.stdout;
}

export function preflightCli(options) {
  const unknown = (reason, gate) => ({ ...refused, status: "unverified", reason, gate });
  if (!options || options.head !== CLI_HEAD) {
    return unknown("exact-head-required", "revision");
  }
  const { repoRoot = process.cwd() } = options;
  if (
    typeof repoRoot !== "string" ||
    !repoRoot ||
    Object.keys(options).some((k) => k !== "head" && k !== "repoRoot")
  ) {
    return unknown("invalid-options", "revision");
  }
  let gate = "revision";
  let files = 0;
  const check = (path, required, forbidden = []) => {
    const source = show(repoRoot, CLI_HEAD + ":" + path);
    if (!required.every((s) => source.includes(s)) || forbidden.some((s) => source.includes(s))) {
      throw new Error("source-contract-mismatch");
    }
    files++;
  };
  try {
    if (show(repoRoot, "-s", "--format=%H", CLI_HEAD).trim() !== CLI_HEAD) {
      return unknown("revision-mismatch", gate);
    }
    gate = "bundled-auth";
    check("docs/gateway/cli-backends.md", [
      "Claude Code installed and logged in",
      "plus a Gemini API key profile",
    ]);
    check("extensions/anthropic/cli-constants.ts", [
      "CLAUDE_CLI_CLEAR_ENV = [",
      '"ANTHROPIC_BASE_URL"',
    ]);
    check("extensions/anthropic/cli-backend.ts", [
      'hostOwnedTools: ["exec", "process"]',
      "clearEnv: [...CLAUDE_CLI_CLEAR_ENV]",
    ]);
    check(runner + "execution-env.ts", [
      "backend.clearEnv",
      "delete env[existingKey]",
      "configuredOverrides: backendEnv",
    ]);
    check("extensions/google/cli-backend.ts", [
      'jsonlDialect: "gemini-stream-json"',
      'toolAvailabilityEnforcement: "prepare-execution"',
    ]);
    check("extensions/google/cli-backend-auth.runtime.ts", [
      '"GOOGLE_GEMINI_BASE_URL"',
      "...GEMINI_CLI_PROFILE_AUTH_ENV",
      "...restrictedTransportEnv",
      "if (oauth && exactToolAvailability)",
      "...ambientAuth.envOverrides",
    ]);
    check("extensions/google/cli-backend-isolated-auth.runtime.ts", [
      "GEMINI_CLI_TRUSTED_TRANSPORT_ENV",
      '"GOOGLE_GEMINI_BASE_URL"',
      'effectiveAuthType !== "gemini-api-key" && effectiveAuthType !== "vertex-ai"',
      "...projectGeminiCliTrustedTransportEnv(ctx, ambientEnv)",
    ]);

    gate = "private-handoff";
    check("src/agents/command/attempt-execution.helpers.ts", [
      "params.trustedSubagentAnnounceHandoff &&",
      "run.opts.privateCompletion &&",
      "run.opts.toolsAllow === undefined",
      "isClaudeCliProvider(params.cliExecutionProvider) || cliMcpReplay !== undefined",
      'run.sessionEntry?.execHost !== "node"',
      "!run.opts.trustedInternalHandoff?.settleBatch",
      "!messageToolOwnsVisibleReply(run.opts)",
      "!completionRetainsRequesterTools &&",
      "!completionNeedsMessageDelivery",
    ]);
    check("src/agents/cli-backends.ts", [
      'backend.nativeToolMode === "selectable"',
      "backend.toolAvailabilityEnforcement ===",
    ]);
    check(
      runner + "prepare.ts",
      [
        "params.disableTools !== true",
        "canUseGatewayTools && backendResolved.bundleMcp",
        "...buildCliMcpGrantContext({",
        "mcp.prepareCliMcpGrant(params, {",
        "context: mcpContextBase",
        "await mintCliMcpClientGrant(",
        'backendResolved.id !== "claude-cli"',
        'promptToolNames.includes("sessions_spawn")',
        "params.cliMcpStartup.schemaHash !== cliMcpSchemaHash",
      ],
      noProjection,
    );
    check(runner + "completion-mcp-startup.ts", [
      'ctx.executionTarget.kind !== "process"',
      "ctx.params.cliToolAvailability?.native.length",
      "ctx.params.cliToolAvailability?.discovery?.length",
      "tools.length !== names.size",
      "names.delete(name)",
      'child?.completionTarget === "parent"',
      "byChild.set(getSubagentRunRuntimeKey(child), stamp)",
      "cliMcpCatalogDigest(getCliSessionBinding(entry, backend)?.sessionId, report) === stamp.digest",
    ]);
    check(runner + "execute.ts", [
      "params.cliMcpStartup &&",
      "!useResume ||",
      "params.forkCliSessionOnResume ||",
      "!localProcess ||",
      "params.cliMcpStartup.digest",
    ]);
    check(runner + "execute-process.ts", ["onNativeTools: params.toolTracking.onNativeTools"]);
    check(runner + "execute-tool-tracking.ts", [
      "bindStartup = captureCliMcpStartup(context, tools, sessionId)",
      'toolName === "sessions_spawn" && call.outcome === "completed"',
      "bindStartup?.(acceptedSessionSpawn)",
    ]);
    check("src/agents/cli-output-records.ts", [
      'params.backend.jsonlDialect === "claude-stream-json"',
      'normalizeLowercaseStringOrEmpty(providerId) === "claude-cli"',
    ]);
    check("src/agents/cli-output-stream.ts", [
      'claudeStreamJson &&\n      parsed.type === "system" &&\n      parsed.subtype === "init"',
      "params.onNativeTools?.(parsed.tools, pickCliSessionId(parsed, backend))",
    ]);
    check("docs/plugins/cli-backend-plugins.md", [
      "terminal_reason",
      "display only, not host tool execution",
      "bundleMcp: true",
    ]);

    gate = "loopback-projection";
    check(
      runner + "prepare-mcp.ts",
      ["options.resolveScopedTools", "mcpGrant: finalizeCliMcpGrant("],
      noProjection,
    );
    check(
      runner + "mcp-grant-context.ts",
      ["function buildCliMcpGrantContext(", "function finalizeCliMcpGrant("],
      noProjection,
    );
    check(
      runner + "mcp-client-grant.ts",
      ["grant = mintMcpLoopbackClientGrant({", "...params,"],
      noProjection,
    );
    check("src/gateway/mcp-grant-store.ts", [
      "context: structuredClone({ ...params.context, sessionKey })",
    ]);
    check("src/gateway/mcp-http.ts", [
      "const catalog = requestContext.toolSurfacePresentation",
      "? createMcpLoopbackToolSearchSurface({",
      "tools: catalog?.tools ?? scopedTools.tools",
      "toolSchema: catalog?.toolSchema ?? scopedTools.toolSchema",
    ]);
    check("src/gateway/mcp-http.tool-search.ts", [
      "createPreparedAgentHarnessToolSurfaceRuntime({",
      "presentation: params.presentation",
    ]);
    check("src/agents/harness/tool-surface-runtime.ts", [
      "codeModeControlsEnabled: presentation.codeMode.enabled",
      "? createCodeModeTools",
    ]);
    check("src/agents/harness/host-tool-loopback.ts", [
      "codeModeOverride: false",
      "if (toolSurfacePresentation.toolSearch.enabled)",
      "context.toolSurfacePresentation = toolSurfacePresentation",
    ]);
    check("src/gateway/mcp-http.runtime.ts", [
      ".filter(isCoreCodingSurfaceToolName)",
      "await resolveGatewayScopedTools(scopeOptions",
      "const toolSchema = buildMcpToolSchema(tools)",
    ]);
    check(
      "src/gateway/tool-resolution.ts",
      [
        'mediatedToolFamilies.has("shell")',
        "includeShellTools: includeMediatedShellTools",
        "createLazyExecTool(",
      ],
      noProjection,
    );
    check("src/agents/core-tool-facts.ts", [
      '["exec", { executionLocation: "placement", factoryFamily: "shell" }]',
    ]);
    check(
      "src/agents/agent-tools.assembly.ts",
      ['shellTools: includeShellTools ? "full" : "disabled"'],
      noProjection,
    );
    check("src/agents/core-coding-tools.ts", [
      'options.shellTools === "full"',
      "createLazyExecTool({",
    ]);
    check("src/agents/lazy-exec-tool.ts", [
      'name: "exec"',
      "const execSchema = createExecSchema(defaults)",
    ]);
    check("src/agents/bash-tools.schemas.ts", [
      'command: Type.String({ description: "Shell command." })',
      "command: execSchema.properties.command",
    ]);
    check("src/agents/code-mode.ts", [
      "const CODE_MODE_EXEC_PARAMETERS = Type.Object({",
      "code: Type.String({",
      "parameters: CODE_MODE_EXEC_PARAMETERS",
      "await runCodeModeExec({",
    ]);

    gate = "summary";
    check(runner + "execute-events.ts", [
      "toolSummaryNames.add(event.name)",
      "calls: toolSummaryById.size",
      "tools: [...toolSummaryNames]",
    ]);
    check(runner + "cli-run-settlement.ts", ["toolSummary: output.toolSummary"]);
    check("src/agents/subagents/announce/subagent-announce-obligation.ts", [
      "CODE_MODE_EXEC_TOOL_NAME,",
      "stripOpenClawMcpToolPrefix(tool)",
      "!listsInnerCalls && TOOLS_THAT_RUN_TOOLS.has(name)",
    ]);
  } catch (error) {
    return unknown(
      error.message === "source-contract-mismatch" ? error.message : "source-unavailable",
      gate,
    );
  }
  return {
    ...refused,
    status: "blocked",
    head: CLI_HEAD,
    files,
    reason: "cli-loopback-has-no-code-mode-projection",
    routes: {
      "claude-cli": "provider-auth-and-no-supported-local-upstream",
      "google-gemini-cli": "provider-auth-and-no-replay-startup-event",
      "custom-cli": "replay-requires-native-init-and-cannot-add-host-code-mode",
    },
  };
}

if (import.meta.main) {
  const report = preflightCli({
    head: process.argv.length === 2 ? CLI_HEAD : process.argv.slice(2).join(" "),
  });
  console.log(JSON.stringify(report));
  process.exitCode = report.status === "blocked" ? 2 : 1;
}
