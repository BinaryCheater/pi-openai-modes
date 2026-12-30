import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
const deadline = { type: "reasoning_deadline", id: "rd_1", deadline: "2027-01-01T00:00:00Z", reason: "activated" };
const read = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"fixture.txt"}', status: "completed" };
const answer = { type: "message", id: "msg_1", role: "assistant", status: "completed", phase: "final_answer",
  content: [{ type: "output_text", text: "ok", annotations: [] }] };

function respond(res, id, output) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
  output.forEach((item, output_index) => send({ type: "response.output_item.done", output_index, item }));
  send({ type: "response.completed", response: { id, status: "completed", output,
    usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } });
  res.end();
}

async function exercise(t, provider) {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const body = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(bytes) : bytes;
      requests.push(JSON.parse(body.toString()));
      respond(res, `resp_${requests.length}`, requests.length === 1 ? [deadline, read] : [answer]);
    } catch (error) {
      res.writeHead(400).end(error.message);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  // The Codex adapter expects account metadata even with a loopback server.
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "local-fixture" } };
  const apiKey = provider === "openai" ? "offline-fixture" : `mock.${btoa(JSON.stringify(claims))}.mock`;
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: { baseUrl, apiKey } } }));
  await writeFile(join(dir, "settings.json"), JSON.stringify({ transport: "sse", retry: { enabled: false } }));
  await writeFile(join(dir, "fixture.txt"), "from-the-local-fixture");

  const orca = provider === "openai-codex";
  const feedback = [];
  const child = spawn("pi", ["--mode", "rpc", "--offline", "--agent-dir", dir, "--no-session", "--no-approve",
    "--no-context-files", "--no-skills", "--no-extensions", "-e", root, "--tools", "read",
    "--model", `${provider}/gpt-6.3-astra`, "--thinking", "high"], {
    cwd: dir, env: { HOME: dir, PATH: process.env.PATH, ...(orca && { ORCA_STRUCTURED_SESSION: "1" }) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function until(predicate) {
    while (true) {
      const { value, done } = await lines.next();
      assert.ok(!done, "Pi closed its RPC stream early");
      const event = JSON.parse(value);
      assert.ok(!(event.type === "message_end" && event.message?.role === "custom"), "unexpected transcript entry");
      if (event.type === "extension_ui_request" && event.method === "notify") {
        assert.ok(!orca);
        feedback.push(event.message);
      }
      if (event.type === "extension_error" || event.success === false) assert.fail(JSON.stringify(event));
      if (predicate(event)) return event;
    }
  }
  async function prompt(message, expected) {
    child.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
    const reply = await until(e => e.type === "response" && e.command === "prompt");
    assert.equal(reply.data.disposition, expected);
    if (expected === "started") await until(e => e.type === "agent_settled");
  }
  async function select(command, current, value) {
    child.stdin.write(JSON.stringify({ type: "prompt", message: command }) + "\n");
    const dialog = await until(e => e.type === "extension_ui_request" || e.type === "response");
    const reply = value ? { value } : { cancelled: true };
    child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: dialog.id, ...reply }) + "\n");
    assert.equal(dialog.method, "select");
    assert.deepEqual(dialog.options, ["On", "Off"]);
    assert.ok(dialog.title.toLowerCase().startsWith(`${command.slice(1)} · ${current}`));
    const ack = await until(e => e.type === "response" && e.command === "prompt");
    assert.equal(ack.data.disposition, "handled");
  }
  try {
    if (orca) {
      await select("/fast", "off", "On");
      await select("/fast", "on", undefined);
      await select("/fast", "on", "Off");
      await select("/persistent", "off", "On");
      await select("/fast", "off", "On");
    } else {
      await prompt("/fast", "handled");
      await prompt("/persistent", "handled");
      assert.deepEqual(feedback, ["fast: off", "persistent: off"]);
      await prompt("/fast on", "handled");
      await prompt("/persistent on", "handled");
    }
    assert.equal(requests.length, 0);
    await prompt("Read the fixture", "started");
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.service_tier, "priority");
      assert.equal(request.reasoning.experimental.persistent.deadline, "24h");
      assert.equal(request.reasoning.effort, undefined);
      assert.equal(request.tools.filter(tool => tool.type === "clock").length, 1);
    }
    const continuation = requests[1].input;
    const i = continuation.findIndex(item => item.type === "function_call");
    assert.deepEqual(continuation[i - 1], deadline);
    assert.equal(continuation[i + 1].type, "function_call_output");
    assert.match(JSON.stringify(continuation[i + 1]), /from-the-local-fixture/);
    await prompt("/persistent off", "handled");
    await prompt("/fast off", "handled");
    await prompt("Done", "started");
    assert.equal(requests.length, 3);
    const normal = requests[2];
    assert.equal(normal.service_tier, undefined);
    assert.equal(normal.reasoning.experimental, undefined);
    assert.ok(normal.reasoning.effort === "high" || normal.input.some(item => item.reasoning?.effort === "high"));
    assert.ok(!normal.tools?.some(tool => tool.type === "clock"));
    assert.ok(!normal.input.some(item => item.type === "reasoning_deadline"));
    if (orca) {
      await select("/fast", "off", undefined);
      await select("/persistent", "off", undefined);
      assert.equal(requests.length, 3);
    } else assert.deepEqual(feedback.slice(-2), ["persistent: off", "fast: off"]);
    for (const req of requests) assert.doesNotMatch(JSON.stringify(req.input), /requested mode|\/(?:fast|persistent)\b/);
  } finally {
    child.stdin.end();
    await exited;
  }
}

for (const provider of ["openai", "openai-codex"]) {
  test(`Pi RPC (${provider}): local commands, read tool, deadline replay and reset`, t => exercise(t, provider));
}
