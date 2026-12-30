import assert from "node:assert/strict";
import test from "node:test";
import extension from "../index.ts";

const astra = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.3-astra" };
const api = { provider: "openai", api: "openai-responses", id: astra.id };
const request = { model: astra.id, input: [], reasoning: { effort: "high", summary: "auto" }, store: false };
const deadline = { type: "reasoning_deadline", id: "rd1", deadline: "2026-12-31T01:00:00Z" };
const reminder = { type: "current_time_reminder", id: "ctr1" };
const call = { type: "function_call", id: "fc_1", call_id: "a" };
const result = { type: "function_call_output", call_id: "a", output: "ok" };

function session(model = astra) {
  const commands = {}, events = {}, notices = [];
  const ctx = { model, ui: { notify: (message, level) => { notices.push({ message, level }); } } };
  extension({
    registerCommand: (name, command) => { commands[name] = command; },
    on: (event, handler) => { events[event] = handler; },
  });
  assert.deepEqual(Object.keys(commands), ["fast", "persistent"]);
  return {
    notices,
    async run(name, args = "") {
      await commands[name].handler(args, ctx);
      return notices.at(-1).message;
    },
    emit: (name, event = {}) => events[name](event, ctx),
    send: (payload = request) => events.before_provider_request({ payload }, ctx) ?? payload,
    receive: (data, overrides = {}) => events.provider_stream_event({
      provider: model.provider, api: model.api, model: model.id, data, ...overrides,
    }, ctx),
  };
}

test("off is a no-op, status is read-only, and instances are independent", async () => {
  const s = session();
  assert.equal(await s.run("fast"), "fast: off");
  assert.equal(await s.run("persistent"), "persistent: off");
  assert.equal(s.send(), request);
  await s.run("fast", " on ");
  assert.match(await s.run("fast", "oops"), /Usage/);
  assert.match(await s.run("fast"), /on/);
  assert.deepEqual(s.send(), { ...request, service_tier: "priority" });
  assert.equal(session().send(), request);
  await s.run("fast", "off");
  assert.equal(s.send(), request);
});

test("non-OpenAI routes and mismatched requests are untouched", async () => {
  for (const model of [{ ...astra, provider: "custom" }, { ...api, api: "openai-completions" }]) {
    const s = session(model);
    for (const mode of ["fast", "persistent"]) await s.run(mode, "on");
    assert.equal(s.send(), request);
  }
  const s = session({ ...api, id: "gpt-6.2-sol" });
  assert.match(await s.run("persistent", "on"), /requires/);
  await s.run("fast", "on");
  assert.equal(s.send(), request);
  const other = { ...request, model: "gpt-6.2-sol" };
  assert.deepEqual(s.send(other), { ...other, service_tier: "priority" });
});

test("independent switches, nested effort removal, and non-mutating repeated transforms", async () => {
  const s = session(api);
  await s.run("persistent", "on");
  await s.run("fast", "on");
  const payload = {
    ...request, tools: [{ type: "function", name: "read" }], include: ["extra"],
    reasoning: { ...request.reasoning, experimental: { other: true } },
    input: [
      { type: "configuration_update", reasoning: { effort: "low" } },
      { type: "configuration_update", reasoning: { effort: "high", summary: "auto" } },
      { type: "configuration_update", reasoning: { effort: "max" }, text: { verbosity: "low" } },
      { role: "user", content: "hi" },
    ],
  };
  const original = structuredClone(payload);
  const modified = s.send(payload);
  assert.deepEqual(modified, {
    ...payload, service_tier: "priority",
    reasoning: { summary: "auto", experimental: { other: true, persistent: { deadline: "24h" } } },
    tools: [...payload.tools, { type: "clock" }], include: ["extra", "reasoning.encrypted_content"],
    input: [
      { type: "configuration_update", reasoning: { summary: "auto" } },
      { type: "configuration_update", text: { verbosity: "low" } }, payload.input[3],
    ],
  });
  assert.deepEqual(s.send(modified), modified);
  assert.deepEqual(payload, original);
  await s.run("fast", "off");
  assert.equal(s.send().service_tier, undefined);
  assert.equal(s.send().reasoning.effort, undefined);
  await s.run("persistent", "off");
  assert.equal(s.send(payload), payload);
});

test("replay clock items in order across tools, without duplication or foreign events", async () => {
  const s = session();
  await s.run("persistent", "on");
  const msg = { type: "message", id: "m1", phase: "commentary" };
  const pair = [{ type: "clock_call", id: "cc1", call_id: "t" }, { type: "clock_call_output", id: "co1", call_id: "t" }];
  const output = [deadline, msg, ...pair, call, reminder];
  s.receive({ type: "response.done", response: { output } });
  s.receive({ type: "response.done", response: { output: [{ ...deadline, id: "bad" }, msg] } }, { provider: "other" });
  const next = s.send({ ...request, input: [msg, call, result] });
  assert.deepEqual(next.input, [...output, result]);
  assert.deepEqual(s.send(next), next);
  const custom = { type: "custom_tool_call", call_id: "b" };
  const reminder2 = { ...reminder, id: "ctr2" };
  s.receive({ type: "response.output_item.done", output_index: 1, item: custom });
  s.receive({ type: "response.output_item.done", output_index: 0, item: reminder2 });
  s.receive({ type: "response.completed", response: { output: [] } });
  assert.deepEqual(s.send({ ...request, input: [msg, call, result, custom] }).input,
    [...output, result, reminder2, custom]);
  s.emit("agent_settled");
  assert.deepEqual(s.send().input, []);
  assert.match(await s.run("persistent"), /on/);
});

test("partial compaction can use either neighbor; lost deadline disables only Persistent", async () => {
  const s = session();
  await s.run("fast", "on");
  await s.run("persistent", "on");
  const prev = { type: "reasoning", id: "rs1" };
  s.receive({ type: "response.completed", response: { output: [prev, deadline, call] } });
  assert.deepEqual(s.send({ ...request, input: [prev] }).input, [prev, deadline]);
  assert.deepEqual(s.send({ ...request, input: [call, result] }).input, [deadline, call, result]);
  assert.deepEqual(s.send(), { ...request, service_tier: "priority" });
  assert.equal(s.notices.at(-1).level, "warning");
  assert.equal(await s.run("persistent"), "persistent: off");
});

test("reject incompatible truncation without changing the caller's request", async () => {
  const s = session();
  await s.run("persistent", "on");
  const payload = { ...request, truncation: "auto" };
  assert.equal(s.send(payload), payload);
  assert.equal(s.notices.at(-1).level, "warning");
});

for (const event of ["session_start", "session_tree", "model_select"]) {
  test(`${event} resets both modes`, async () => {
    const s = session();
    await s.run("fast", "on");
    await s.run("persistent", "on");
    s.emit(event, { previousModel: astra, model: api });
    assert.equal(s.send(), request);
  });
}
