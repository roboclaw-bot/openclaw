import assert from "node:assert/strict";
const base = process.env.PROOF_MODEL_BASE_URL;
const model = process.env.PROOF_MODEL_ID;
const list = await fetch(base + "/models", { signal: AbortSignal.timeout(10000) });
assert.ok(list.ok, "Model list unavailable");
assert.ok(
  (await list.json()).data.some((entry) => entry.id === model),
  "Missing model",
);
const result = await fetch(base + "/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  signal: AbortSignal.timeout(90000),
  body: JSON.stringify({
    model,
    temperature: 0,
    max_tokens: 128,
    messages: [
      {
        role: "user",
        content: "Use the inspect_status tool now to check job 42. Do not answer in prose.",
      },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "inspect_status",
          description: "Check one job by numeric identifier.",
          parameters: {
            type: "object",
            properties: { job: { type: "integer" } },
            required: ["job"],
          },
        },
      },
    ],
  }),
});
assert.ok(result.ok, "Inference request failed: " + result.status);
const output = await result.json();
const call = output.choices?.[0]?.message?.tool_calls?.[0]?.function;
assert.ok(
  call?.name === "inspect_status" && JSON.parse(call.arguments).job === 42,
  "Model failed tool selection",
);
console.log(
  JSON.stringify({ model, toolSelection: true, completionTokens: output.usage?.completion_tokens }),
);
