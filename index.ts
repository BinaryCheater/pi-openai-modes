import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Item = Record<string, unknown>;
type Model = ExtensionContext["model"];
const astra = "gpt-6.3-astra";
const timing = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);

function object(value: unknown): value is Item {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function responses(model: Model) {
  return (model?.provider === "openai" && model.api === "openai-responses") ||
    (model?.provider === "openai-codex" && model.api === "openai-codex-responses");
}

function anchor(item: Item) {
  // Pi may change a tool call's item ID or representation, but preserves its call ID.
  if (item.type === "function_call" || item.type === "custom_tool_call") {
    if (typeof item.call_id === "string") return `call:${item.call_id}`;
  }
  if (typeof item.id === "string") return `item:${item.id}`;
}

// Pi replays local calls, messages and reasoning, but not Responses' hosted clock.
// Save only timing items and their positions relative to Pi's own history.
class ClockHistory {
  private gaps: { left?: string; right?: string; items: Item[] }[] = [];
  private deadline?: Item;

  remember(output: unknown[]) {
    let left: string | undefined;
    let items: Item[] = [];
    for (const item of output) {
      if (!object(item)) continue;
      if (timing.has(String(item.type))) {
        items.push(item);
        if (item.type === "reasoning_deadline") this.deadline = item;
        continue;
      }
      const right = anchor(item);
      if (!right) continue;
      if (items.length) this.gaps.push({ left, right, items });
      left = right;
      items = [];
    }
    if (items.length) this.gaps.push({ left, items });
  }

  restore(input: unknown[]) {
    const positions = new Map<string, number>();
    input.forEach((item, index) => {
      const key = object(item) && anchor(item);
      if (key) positions.set(key, index);
    });
    const inserts = new Map<number, Item[]>();
    for (const { left, right, items } of this.gaps) {
      const before = right === undefined ? undefined : positions.get(right);
      const after = left === undefined ? undefined : positions.get(left);
      const index = before ?? (after === undefined ? undefined : after + 1);
      if (index === undefined) continue;
      for (const item of items) {
        const key = anchor(item);
        if (key && positions.has(key)) continue;
        if (!inserts.has(index)) inserts.set(index, []);
        inserts.get(index)!.push(item);
        if (key) positions.set(key, index);
      }
    }
    const result: unknown[] = [];
    for (let i = 0; i < input.length; i++) {
      result.push(...(inserts.get(i) ?? []));
      const item = input[i];
      // Pi also encodes thinking level changes inside the transcript.
      if (object(item) && item.type === "configuration_update" && object(item.reasoning) && "effort" in item.reasoning) {
        const { effort, ...reasoning } = item.reasoning;
        const { reasoning: original, ...rest } = item;
        if (Object.keys(reasoning).length) result.push({ ...rest, reasoning });
        else if (Object.keys(rest).some(k => k !== "type" && k !== "id")) result.push(rest);
      } else result.push(item);
    }
    result.push(...(inserts.get(input.length) ?? []));
    // Never silently start a fresh 24h window if compaction dropped both anchors.
    const deadline = this.deadline;
    if (deadline && !result.some(item => item === deadline || (
      object(item) && item.type === "reasoning_deadline" && typeof deadline.id === "string" && item.id === deadline.id
    ))) return undefined;
    return result;
  }
}

export default function openaiModes(pi: ExtensionAPI) {
  const modes = { fast: false, persistent: false };
  let clock = new ClockHistory();
  let streamed: unknown[] = [];
  function clearHistory() {
    clock = new ClockHistory();
    streamed = [];
  }
  function reset() {
    modes.fast = modes.persistent = false;
    clearHistory();
  }
  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("model_select", ({ model, previousModel }) => {
    if (model.id !== previousModel?.id || model.provider !== previousModel.provider || model.api !== previousModel.api) reset();
  });
  pi.on("agent_settled", clearHistory);

  for (const name of ["fast", "persistent"] as const) {
    const label = name === "fast" ? "Fast" : "Persistent";
    const description = name === "fast" ? "Request priority service" : "Request 24h reasoning on GPT-6.3 Astra";
    pi.registerCommand(name, {
      description: `${description} [on|off]; no argument shows status`,
      async handler(args, ctx) {
        const orca = ctx.mode === "rpc" && process.env.ORCA_STRUCTURED_SESSION === "1";
        let action = args.trim().toLowerCase();
        const problem = !["", "on", "off"].includes(action) ? `Usage: /${name} [on|off]`
          : !responses(ctx.model) ? "Select an OpenAI or OpenAI Codex Responses model."
          : name === "persistent" && ctx.model?.id !== astra ? `Persistent requires ${astra}.`
          : undefined;
        if (problem && (action || orca) && action !== "off") {
          if (orca) await ctx.ui.select(problem, ["OK"]);
          else ctx.ui.notify(problem, "warning");
          return;
        }
        // Orca renders RPC dialogs but ignores notifications. Never add a chat message.
        if (orca && !action) {
          const current = modes[name] ? "On" : "Off";
          const title = `${label} · ${current} (requested mode). Enabling may increase usage.`;
          const choice = await ctx.ui.select(title, ["On", "Off"]);
          if (choice !== "On" && choice !== "Off") return;
          action = choice.toLowerCase();
        }
        if (action === "on") {
          modes[name] = true;
        } else if (action === "off") {
          modes[name] = false;
          if (name === "persistent") clearHistory();
        }
        const status = modes[name] ? "on (requested; may cost more)" : "off";
        if (!orca) ctx.ui.notify(`${name}: ${status}`, "info");
      },
    });
  }

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!modes.fast && !modes.persistent) return;
    if (!responses(ctx.model) || !object(payload) || payload.model !== ctx.model?.id) return;
    const fast = modes.fast ? { ...payload, service_tier: "priority" } : undefined;
    if (!modes.persistent || payload.model !== astra) return fast;
    streamed = [];
    const input = Array.isArray(payload.input) ? clock.restore(payload.input) : undefined;
    if (input === undefined || payload.truncation != null) {
      modes.persistent = false;
      clearHistory();
      ctx.ui.notify("Persistent off: missing deadline history or incompatible truncation. Using Pi's thinking level.", "warning");
      return fast;
    }
    const reasoning = object(payload.reasoning) ? { ...payload.reasoning } : {};
    delete reasoning.effort;
    const experimental = object(reasoning.experimental) ? reasoning.experimental : {};
    reasoning.experimental = { ...experimental, persistent: { deadline: "24h" } };
    const tools = Array.isArray(payload.tools) ? [...payload.tools] : [];
    if (!tools.some(tool => tool?.type === "clock")) tools.push({ type: "clock" });
    const include = Array.isArray(payload.include) ? [...payload.include] : [];
    if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content");
    return { ...(fast ?? payload), input, reasoning, tools, include };
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!modes.persistent || event.model !== astra || event.provider !== ctx.model?.provider || event.api !== ctx.model?.api) return;
    const data = event.data;
    if (!object(data)) return;
    if (data.type === "response.created") streamed = [];
    if (data.type === "response.output_item.done" && typeof data.output_index === "number" && object(data.item)) {
      const { type, id, call_id } = data.item;
      streamed[data.output_index] = timing.has(String(type)) ? data.item : { type, id, call_id };
    }
    if (data.type === "response.completed" || data.type === "response.done" || data.type === "response.incomplete") {
      const output = object(data.response) && data.response.output;
      clock.remember(Array.isArray(output) && output.length ? output : streamed);
      streamed = [];
    }
  });
}
