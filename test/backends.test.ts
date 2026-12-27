import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { AntigravityAgent, parseAntigravityModels } from '../src/core/agents/antigravity';
import { toBackend } from '../src/core/agents/backends';
import { CodexAgent } from '../src/core/agents/codex';
import { CopilotAgent, parseCopilotModels } from '../src/core/agents/copilot';
import { CursorAgent, cursorModel, parseCursorModels } from '../src/core/agents/cursor';
import { discover } from '../src/core/agents/discover';
import { cleanUrl, EndpointAgent } from '../src/core/agents/openai';
import { useTool } from '../src/core/agents/repo-tools';
import { AgentError } from '../src/core/agents/types';
import { addUsage, newUsage, type RunUsage } from '../src/core/usage';
import { Repo, tmp } from './helpers';

process.env.HOME = tmp('rq-home-'); // the agents keep a folder and conversations there
const cwd = tmp();
const schema = { type: 'object', properties: { a: { type: 'integer' } }, required: ['a'], additionalProperties: false };
const code = (c: string) => (e: unknown) => e instanceof AgentError && e.code === c;

/** A stand-in CLI that logs how it was started. `body` sees args, stdin, out() and n, the number of earlier runs. */
function cli(body: string) {
  const dir = tmp('rq-cli-');
  const bin = path.join(dir, 'cli');
  const log = JSON.stringify(path.join(dir, 'calls'));
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs=require('fs');const out=(o)=>console.log(JSON.stringify(o));const args=process.argv.slice(2);let stdin='';
if(args[0]==='mcp'){out([{name:'my "own"'}]);process.exit()}
process.stdin.on('data',d=>stdin+=d).on('end',()=>{const n=fs.existsSync(${log})?fs.readFileSync(${log},'utf8').trim().split('\\n').length:0;
const file=args[args.findIndex(a=>/schema$/.test(a))+1];
fs.appendFileSync(${log},JSON.stringify({args,stdin,cwd:process.cwd(),schema:/schema\\.json$/.test(file)&&fs.readFileSync(file,'utf8'),allowAll:process.env.COPILOT_ALLOW_ALL})+'\\n');
${body}});`,
    { mode: 0o755 },
  );
  return { bin, calls: () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}
const following = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const collect = () => {
  const usage: RunUsage[] = [];
  const seen: string[] = [];
  let said = '';
  return { usage, seen, said: () => said, on: { onUsage: (u: RunUsage) => void usage.push(u), onActivity: (a: string) => void seen.push(a), onText: (t: string) => void (said += t) } };
};

test('codex: sandboxed, distrusts the repository, forks, and reports session totals', async () => {
  const c = cli(`out({type:'thread.started',thread_id:'t2'});out({type:'item.completed',item:{type:'error',message:'only a warning'}});out({type:'turn.started'});
    out({type:'item.started',item:{type:'command_execution',command:"/bin/bash -lc 'cat a.txt'"}});
    out({type:'item.completed',item:{type:'agent_message',text:'Looking'}});out({type:'item.completed',item:{type:'agent_message',text:'{"a":1}'}});
    out({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:60,cache_write_input_tokens:10,output_tokens:5}});`);
  const w = collect();
  const prompt = 'x'.repeat(300_000);
  const r = await new CodexAgent({ bin: c.bin, model: 'm', effort: 'high' }).run({ prompt, cwd, resume: 't1', fork: true, schema, ...w.on });
  assert.deepEqual([r.json, r.text, r.sessionId, w.said(), w.seen], [{ a: 1 }, '{"a":1}', 't2', 'Looking\n\n{"a":1}', ['Running cat a.txt']]);
  assert.deepEqual(w.usage, [{ sessionId: 't2', model: 'm', sessionTokens: { input: 30, cacheWrite: 10, cacheRead: 60, output: 5 } }]);
  const [call] = c.calls();
  assert.equal(call.stdin, prompt);
  assert.deepEqual(JSON.parse(call.schema), schema);
  assert.equal(following(call.args, '--sandbox'), 'read-only');
  assert.deepEqual(call.args.slice(-3), ['fork', 't1', '-']);
  assert.ok(call.args.includes('approval_policy="never"'));
  assert.ok(call.args.some((a: string) => a.startsWith(`projects={${JSON.stringify(cwd)}={trust_level="untrusted"}`)));
  assert.ok(call.args.includes('mcp_servers={"my \\"own\\""={enabled=false}}'));
  assert.ok(!call.args.some((a: string) => /^--(trust|dangerously|approve|full-auto)/.test(a)));
});

test('codex: failures are told apart', async () => {
  const run = (body: string) => new CodexAgent({ bin: cli(body).bin }).run({ prompt: 'p', cwd });
  await assert.rejects(run(`console.error('warning: x\\nError: Not logged in. Run codex login or set CODEX_API_KEY.');process.exitCode=1`), code('auth'));
  await assert.rejects(run(`console.error('Error: thread/resume failed: no rollout found for thread id 1 (code -32600)');process.exitCode=1`), code('session-missing'));
  await assert.rejects(run(`out({type:'turn.started'});out({type:'turn.failed',error:{message:'Usage limit reached'}});process.exitCode=1`), /Usage limit reached/);
  await assert.rejects(run(`console.error("error: unexpected argument '--effort' found");process.exitCode=2`), /too old/);
});

test('copilot: runs outside the repository with read-only tools, and gets one more try for JSON', async () => {
  const c = cli(`out({type:'session.start',data:{sessionId:'s1'}});out({type:'model.call_start',data:{}});
    out({type:'tool.execution_start',data:{toolName:'view',arguments:{path:'/r/src/z.ts'}}});
    const t=n?'{"a":2}':'Sure! {oops';out({type:'assistant.message_delta',data:{messageId:'m',deltaContent:t}});out({type:'assistant.message',data:{content:t}});
    fs.writeFileSync(args[args.indexOf('--usage-output-file')+1],JSON.stringify({currentModel:'gpt',modelMetrics:{gpt:{usage:{inputTokens:100,cacheReadTokens:40,cacheWriteTokens:0,outputTokens:7}}}}));
    out({type:'result',sessionId:'s1',exitCode:0});`);
  const w = collect();
  const r = await new CopilotAgent({ bin: c.bin, effort: 'low' }).run({ prompt: 'p', cwd, schema, ...w.on });
  assert.deepEqual([r.json, r.sessionId, w.seen[0]], [{ a: 2 }, 's1', 'Reading z.ts']);
  assert.deepEqual(w.usage[0], { sessionId: 's1', model: 'gpt', sessionTokens: { input: 60, cacheWrite: 0, cacheRead: 40, output: 7 } });
  const [first, second] = c.calls();
  assert.notEqual(first.cwd, fs.realpathSync(cwd));
  assert.deepEqual(fs.readdirSync(first.cwd), []);
  assert.ok(first.stdin.includes(cwd));
  assert.equal(following(first.args, '--add-dir'), cwd);
  assert.deepEqual(first.args.slice(first.args.indexOf('--available-tools') + 1, first.args.indexOf('--add-dir')), ['view', 'grep', 'glob']);
  assert.equal(first.allowAll, 'false');
  assert.ok(!first.args.some((a: string) => /^--(allow|yolo|trust|autopilot)/.test(a)));
  assert.ok(second.args.includes('--resume=s1'));
  await assert.rejects(new CopilotAgent({ bin: cli(`console.error("Error: No session, task, or name matched 'x'.");process.exitCode=1`).bin }).run({ prompt: 'p', cwd, resume: 'x' }), code('session-missing'));
});

test('copilot: models come from the help text', () => {
  const m = parseCopilotModels(['  `mouse`: x', '  `model`: AI model', '    - "claude-x"', '    - "gpt-y"', '', '  `other`: z', '    - "nope"']);
  assert.deepEqual(m.map((x) => x.id), ['', 'auto', 'claude-x', 'gpt-y']);
});

test('antigravity: runs outside the repository, may only read it, and carries on after a refusal', async () => {
  const c = cli(`const id='c1';out({event:'step_update',step_update:{conversation_id:id,step_index:0,state:'DONE',step_type:'user_input'}});
    if(!n){out({event:'step_update',step_update:{step_index:1,state:'ACTIVE',step_type:'tool',tool_name:'read_file',tool_info:{parameters:{Path:'/etc/passwd'}}}});
      out({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'',structured_output:{a:0},denied_actions:[{action:'read_file'}],usage:{input_tokens:10,cache_read_tokens:4,output_tokens:1}}});}
    else{out({event:'step_update',step_update:{step_index:3,state:'DONE',step_type:'finish'}});
      out({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'{"a":3}',structured_output:{a:3},usage:{input_tokens:20,cache_read_tokens:8,output_tokens:2}}});}`);
  const w = collect();
  const r = await new AntigravityAgent({ bin: c.bin, model: 'g', effort: 'low' }).run({ prompt: 'p\nq', cwd, schema, ...w.on });
  assert.deepEqual([r.json, r.sessionId, w.seen], [{ a: 3 }, 'c1', ['Reading passwd']]);
  const [first, second] = c.calls();
  assert.deepEqual(fs.readdirSync(first.cwd), []);
  const settings = JSON.parse(following(first.args, '--settings'));
  assert.deepEqual(settings.permissions.allow, [`read_file(${cwd})`]);
  for (const what of ['command', 'write_file', 'mcp', 'read_url']) assert.ok(settings.permissions.deny.includes(`${what}(*)`));
  assert.equal(settings.agentMode, '');
  assert.ok(JSON.parse(first.stdin).message.content.endsWith('p\nq'));
  assert.ok(!first.args.some((a: string) => /dangerously/.test(a)));
  assert.equal(following(second.args, '--conversation'), 'c1');
  assert.equal(w.usage.length, 2);
  const failing = (error: string) => new AntigravityAgent({ bin: cli(`out({event:'result',result:{status:'ERROR',error:${JSON.stringify(error)}}});process.exitCode=1`).bin }).run({ prompt: 'p', cwd });
  await assert.rejects(failing('authentication failed or timed out'), code('auth'));
  await assert.rejects(failing('conversation "x" not found'), code('session-missing'));
});

test('antigravity: a stale structured answer from earlier in the conversation is not believed', async () => {
  const c = cli(`out({event:'result',result:{conversation_id:'c',status:'SUCCESS',response:'hm',structured_output:{a:9}}});`);
  await assert.rejects(new AntigravityAgent({ bin: c.bin }).run({ prompt: 'p', cwd, schema }), code('bad-output'));
});

test('cursor: the repository is only an added folder, and repeated text is not shown twice', async () => {
  const msg = (text: string, extra = '') => `out({type:'assistant',message:{content:[{type:'text',text:${JSON.stringify(text)}}]},session_id:'c1'${extra}});`;
  const c = cli(
    `out({type:'system',subtype:'init',model:'Auto',session_id:'c1'});` +
      msg('Look', ',timestamp_ms:1') + msg('ing {', ',timestamp_ms:2') + msg('Looking {', ",timestamp_ms:3,model_call_id:'m'") +
      `out({type:'tool_call',subtype:'started',tool_call:{readToolCall:{args:{path:'src/z.ts'}}},timestamp_ms:4});` +
      msg('{"a":1}', ',timestamp_ms:5') + msg('{"a":1}') +
      `out({type:'result',subtype:'success',is_error:false,result:'Looking {{"a":1}',session_id:'c1',usage:{inputTokens:5,outputTokens:3,cacheReadTokens:7,cacheWriteTokens:2}});`,
  );
  const w = collect();
  const r = await new CursorAgent({ bin: c.bin, model: 'gpt', effort: 'high' }).run({ prompt: 'p'.repeat(200_000), cwd, resume: 'c0', schema, ...w.on });
  assert.deepEqual([r.json, r.sessionId, w.said(), w.seen], [{ a: 1 }, 'c1', 'Looking {\n\n{"a":1}', ['Reading z.ts']]);
  assert.deepEqual(w.usage, [{ sessionId: 'c1', model: 'gpt', tokens: { input: 5, cacheWrite: 2, cacheRead: 7, output: 3 } }]);
  const [{ args, stdin, cwd: ran }] = c.calls();
  assert.deepEqual([following(args, '--mode'), following(args, '--add-dir'), following(args, '--resume'), following(args, '--model')], ['ask', cwd, 'c0', 'gpt[effort=high]']);
  // It runs hooks from its workspace, so that must never be the repository.
  assert.notEqual(following(args, '--workspace'), cwd);
  assert.equal(fs.realpathSync(following(args, '--workspace')), fs.realpathSync(ran));
  assert.ok(stdin.length > 200_000);
});

test('cursor: errors without a result', async () => {
  const failing = (error: string) => new CursorAgent({ bin: cli(`console.error(${JSON.stringify(error)});process.exitCode=1`).bin }).run({ prompt: 'p', cwd });
  await assert.rejects(failing("Error: Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY environment variable."), code('auth'));
  await assert.rejects(failing('Error: something else'), code('failed'));
});

test('cursor: efforts are folded into their model', () => {
  const m = parseCursorModels(['Available models', '', 'auto - Auto (current, default)', '\x1b[1mgpt-5\x1b[0m - GPT-5', 'gpt-5-low - GPT-5 Low', 'gpt-5-high - GPT-5 High', 'gpt-5-fast - GPT-5 Fast', 'gpt-5-high-fast - GPT-5 High Fast', 'gpt-5-codex-max - GPT-5 Codex Max', 'opus - Opus', 'Tip: use --model <id>']);
  assert.deepEqual(m.map((x) => [x.id, x.efforts?.join()]), [['', ''], ['auto', ''], ['gpt-5', 'low,high'], ['gpt-5-fast', 'high'], ['gpt-5-codex-max', undefined], ['opus', undefined]]);
  assert.equal(m[1].label, 'Auto');
  const arg = (model: string, effort: string) => cursorModel({ model, effort, listedEfforts: m.find((x) => x.id === model)?.efforts });
  assert.deepEqual([arg('gpt-5', 'high'), arg('gpt-5-fast', 'high'), arg('opus', 'high'), arg('opus[effort=low]', 'high'), arg('auto', 'high'), arg('', 'high')], ['gpt-5-high', 'gpt-5-high-fast', 'opus[effort=high]', 'opus[effort=low]', 'auto', '']);
});

test('cursor: Grok Build under the same name is not taken for it', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const before = process.env;
  process.env = { ...before, PATH: dir, HOME: dir };
  try {
    fs.writeFileSync(path.join(dir, 'agent-host-1.2.3-linux-x86_64'), '', { mode: 0o755 });
    fs.symlinkSync('agent-host-1.2.3-linux-x86_64', path.join(dir, 'agent-host'));
    fs.symlinkSync('agent-host', path.join(dir, 'cursor-agent'));
    assert.equal(discover('cursor'), undefined);
    fs.rmSync(path.join(dir, 'cursor-agent'));
    fs.writeFileSync(path.join(dir, 'cursor-agent'), '', { mode: 0o755 });
    assert.equal(discover('cursor'), path.join(dir, 'cursor-agent'));
  } finally {
    process.env = before;
  }
});

test('antigravity: efforts are folded into their model', () => {
  const m = parseAntigravityModels(['Fetching available models...', 'gem-4-high\tGem 4 (High)', 'gem-4-low\tGem 4 (Low)', 'plain\tPlain']);
  assert.deepEqual(m.slice(1), [{ id: 'gem-4', label: 'Gem 4', efforts: ['high', 'low'] }, { id: 'plain', label: 'Plain' }]);
});

test('session totals are only counted once', () => {
  const log = newUsage();
  const t = (input: number) => ({ input, cacheWrite: 0, cacheRead: input * 2, output: 1 });
  addUsage(log, 'codex', { sessionTokens: t(100), model: 'm', sessionId: 'plan' });
  addUsage(log, 'codex', { sessionTokens: t(130), model: 'm', sessionId: 'q1' }, 'plan'); // fork
  addUsage(log, 'codex', { sessionTokens: t(150), model: 'm', sessionId: 'q1' }, 'q1'); // chat
  addUsage(log, 'codex', { model: 'm', sessionId: 'q1' }, 'q1'); // stopped
  addUsage(log, 'codex', { sessionTokens: t(190), model: 'm', sessionId: 'q1' }, 'q1');
  assert.deepEqual([log.models['codex:m'].input, log.models['codex:m'].cacheRead, log.unreported], [190, 380, 1]);
});

// ---- endpoint ----

type Handler = (body: any, req: http.IncomingMessage, res: http.ServerResponse, n: number) => void;
const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function server(handle: Handler) {
  const seen: { url?: string; auth?: string; body: any }[] = [];
  const s = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => {
      const body = b ? JSON.parse(b) : undefined;
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      handle(body, req, res, seen.length - 1);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, seen };
}
const sse = (res: http.ServerResponse, ...events: object[]) => {
  res.setHeader('content-type', 'text/event-stream');
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end('data: [DONE]\n\n');
};
const says = (content: string) => ({ choices: [{ delta: { content } }] });
const usage = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 }, cost: 0.5 } };
const fail = (res: http.ServerResponse, status: number, message: string) => {
  res.statusCode = status;
  res.end(JSON.stringify({ error: { message } }));
};
const endpoint = (url: string, more: object = {}) => new EndpointAgent({ url, model: 'm', key: async () => 'secret', sessions: tmp('rq-sess-'), ...more });

test('endpoint: looks at files with its tools, then answers, and remembers the conversation', async () => {
  const repo = new Repo();
  repo.write('src/a.ts', 'one\ntwo\n');
  repo.commit();
  const s = await server((_, __, res, n) =>
    n === 0
      ? sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"src/a.ts"}' } }] } }] }, usage)
      : sse(res, says('Hel'), says('lo'), usage),
  );
  const w = collect();
  const agent = endpoint(s.url, { effort: 'high', contextWindow: 1000 });
  const r = await agent.run({ prompt: 'p', cwd: repo.dir, ...w.on });
  assert.deepEqual([r.text, w.said().trim(), w.seen], ['Hello', 'Hello', ['Reading a.ts']]);
  assert.equal(s.seen[1].body.messages.at(-1).content, '1\tone\n2\ttwo');
  assert.deepEqual([s.seen[0].auth, s.seen[0].body.reasoning_effort, s.seen[0].url], ['Bearer secret', 'high', '/v1/chat/completions']);
  assert.deepEqual(w.usage, [{ sessionId: r.sessionId, model: 'm', tokens: { input: 140, cacheWrite: 0, cacheRead: 60, output: 20 }, costUsd: 1, contextWindow: 1000, context: { used: 110, window: 1000 } }]);
  const fork = await agent.run({ prompt: 'q', cwd: repo.dir, resume: r.sessionId, fork: true });
  assert.notEqual(fork.sessionId, r.sessionId);
  assert.deepEqual(s.seen[2].body.messages.map((m: any) => m.content), ['p', 'Hello', 'q']);
  assert.equal((await agent.run({ prompt: 'z', cwd: repo.dir, resume: r.sessionId })).sessionId, r.sessionId);
  await assert.rejects(agent.run({ prompt: 'q', cwd: repo.dir, resume: '../../etc/passwd' }), code('session-missing'));
});

test('endpoint: does without what a server does not support', async () => {
  const s = await server((b, _, res) => {
    if (b.stream_options) return fail(res, 400, 'Unknown field: stream_options');
    if (b.tools) return fail(res, 400, 'model does not support tools');
    if (b.response_format) return fail(res, 400, 'response_format is not available');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: b.messages.length > 1 ? '{"a":5}' : 'no idea' } }] }));
  });
  const agent = endpoint(s.url, { model: 'plain' });
  assert.deepEqual((await agent.run({ prompt: 'p', cwd, schema })).json, { a: 5 });
  const before = s.seen.length;
  await endpoint(s.url, { model: 'plain' }).run({ prompt: 'p', cwd });
  assert.equal(s.seen.length, before + 1, 'remembers what was refused');
});

test('endpoint: errors say what is wrong, and the key never follows a redirect', async () => {
  const other = await server((_, __, res) => sse(res, says('x')));
  const run = async (h: Handler) => endpoint((await server(h)).url, { model: `m${Math.random()}` }).run({ prompt: 'p', cwd });
  await assert.rejects(run((_, __, res) => fail(res, 401, 'bad key')), code('auth'));
  await assert.rejects(run((_, __, res) => fail(res, 404, 'no such model')), /address or model.*no such model/);
  await assert.rejects(run((_, __, res) => sse(res, { error: { message: 'context too long' } })), /context too long/);
  await assert.rejects(run((_, __, res) => sse(res, { choices: [{ delta: {}, finish_reason: 'length' }] })), /cut off/);
  await assert.rejects(run((_, __, res) => res.end('<html>hi</html>')), /usually ends in \/v1/);
  await assert.rejects(run((_, __, res) => (res.writeHead(307, { location: other.url + '/chat/completions' }), res.end())), code('failed'));
  assert.equal(other.seen.length, 0);
  await assert.rejects(endpoint('http://127.0.0.1:1/v1').run({ prompt: 'p', cwd }), /Could not reach 127.0.0.1:1/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const slow = await server(() => {});
  await assert.rejects(endpoint(slow.url).run({ prompt: 'p', cwd, signal: ac.signal }), code('cancelled'));
});

test('endpoint: a prompt the server shortened without saying so is an error', async () => {
  const s = await server((_b, _q, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ choices: [{ message: { content: 'All good!' } }], usage: { prompt_tokens: 2050, completion_tokens: 3 } })));
  await assert.rejects(endpoint(s.url).run({ prompt: 'const a = 1;\n'.repeat(8000), cwd }), /only read part of the request \(2050 tokens of roughly 26k\)/);
  assert.equal((await endpoint(s.url).run({ prompt: 'const a = 1;\n'.repeat(1000), cwd })).text, 'All good!');
});

test('endpoint: lists models, with their context where the server says so', async () => {
  const s = await server((_, __, res) => res.end(JSON.stringify({ data: [{ id: 'b', context_length: 8000 }, { id: 'a', max_model_len: 4000 }, { id: 'c' }] })));
  assert.deepEqual((await endpoint(s.url).models()).map((m) => [m.id, m.contextWindow]), [['a', 4000], ['b', 8000], ['c', undefined]]);
});

test('endpoint: addresses in all their forms', () => {
  assert.equal(cleanUrl(' https://x.y/v1/ '), 'https://x.y/v1');
  assert.equal(cleanUrl('http://localhost:11434/v1/chat/completions'), 'http://localhost:11434/v1');
  assert.equal(cleanUrl('https://x.y/openai?api-version=2'), 'https://x.y/openai?api-version=2');
  for (const bad of ['', 'x.y/v1', 'file:///etc/passwd', 'https://me:pw@x.y/v1']) assert.equal(cleanUrl(bad), undefined, bad);
});

test('endpoint: its tools stay inside the repository', { skip: process.platform === 'win32' }, async () => {
  const repo = new Repo();
  const outside = path.join(tmp(), 'secret.txt');
  fs.writeFileSync(outside, 'SECRET');
  repo.write('.gitignore', '.env\n');
  repo.write('.env', 'SECRET');
  repo.write('dir/a b.txt', 'needle\n' + 'x\n'.repeat(700));
  fs.symlinkSync(outside, path.join(repo.dir, 'link.txt'));
  repo.commit();
  const use = (name: string, a: object) => useTool(repo.dir, name, a);
  for (const p of [outside, '../' + path.basename(path.dirname(outside)) + '/secret.txt', 'link.txt', '.env', '.git/config', '.GIT/config', 'nope'])
    assert.match(await use('read_file', { path: p }), /^Error: /, p);
  assert.doesNotMatch(await use('search', { pattern: 'SECRET' }), /SECRET$/m);
  assert.match(await use('search', { pattern: 'needle', path: 'dir' }), /^dir\/a b\.txt:1:needle$/);
  // Options of git that run programs must stay plain text.
  assert.match(await use('search', { pattern: `--open-files-in-pager=touch ${repo.dir}/pwned` }), /No matches/);
  assert.ok(!fs.existsSync(path.join(repo.dir, 'pwned')));
  assert.match(await use('read_file', { path: 'dir/a b.txt', start_line: 1 }), /\(lines 1 to 600 of 701\)$/);
  assert.equal(await use('read_file', { path: 'dir/a b.txt', start_line: 1, end_line: 1 }), '1\tneedle\n(lines 1 to 1 of 701)');
  assert.equal(await use('list_files', { path: 'dir' }), 'dir/a b.txt');
  assert.match(await use('write_file', { path: 'x' }), /no tool/);
});

test('the agent setting survives old and odd values', () => {
  assert.deepEqual(['cursor', 'codex', 'x', ''].map(toBackend), ['cursor', 'codex', 'claude', 'claude']);
});
