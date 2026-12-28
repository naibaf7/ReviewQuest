import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { ClaudeAgent } from '../src/core/agents/claude';
import { GrokAgent, parseModels } from '../src/core/agents/grok';
import { cmdQuote } from '../src/core/agents/process';
import { cheapModel, validModel } from '../src/core/agents/effort';
import { AgentError } from '../src/core/agents/types';
import { addUsage, newUsage, type RunUsage } from '../src/core/usage';
import { tmp } from './helpers';

/** A stand-in CLI: a node script that logs its arguments and stdin, then runs `body`. */
function cli(body: string) {
  const dir = tmp('rq-cli-');
  const bin = path.join(dir, 'cli');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs=require('fs');const out=(o)=>console.log(JSON.stringify(o));let stdin='';
process.stdin.on('data',d=>stdin+=d).on('end',()=>{const args=process.argv.slice(2);
const n=fs.existsSync(${JSON.stringify(dir)}+'/calls')?fs.readFileSync(${JSON.stringify(dir)}+'/calls','utf8').trim().split('\\n').length:0;
const pf=args.indexOf('--prompt-file');const file=pf>=0&&[0,args[pf+1]];
fs.appendFileSync(${JSON.stringify(dir)}+'/calls',JSON.stringify({args,stdin,env:Object.fromEntries(Object.entries(process.env).filter(([k])=>k.startsWith('GROK_'))),file:file&&fs.readFileSync(file[1],'utf8')})+'\\n');
${body}});`,
    { mode: 0o755 },
  );
  return { bin, calls: () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}
const cwd = tmp();
const code = (c: string) => (e: unknown) => e instanceof AgentError && e.code === c;

test('claude: streams text, returns structured output, and stays read-only', async () => {
  const c = cli(`out({type:'system',session_id:'s2'});
    out({type:'stream_event',session_id:'s2',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hel'}}});
    out({type:'stream_event',parent_tool_use_id:'x',event:{type:'content_block_delta',delta:{type:'text_delta',text:'HIDDEN'}}});
    out({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'lo'}}});
    out({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:'/a/b.ts'}}]}});
    out({type:'result',subtype:'success',is_error:false,result:'Hello',structured_output:{ok:1},session_id:'s2'});`);
  let text = '';
  const seen: string[] = [];
  const prompt = 'x'.repeat(300_000);
  const r = await new ClaudeAgent({ bin: c.bin, model: 'opus' }).run({ prompt, cwd, resume: 's1', fork: true, schema: {}, onText: (t) => (text += t), onActivity: (a) => seen.push(a) });
  assert.deepEqual([r.text, r.json, r.sessionId, text, seen], ['Hello', { ok: 1 }, 's2', 'Hello', ['Reading b.ts']]);
  const [{ args, stdin }] = c.calls();
  assert.equal(stdin.length, prompt.length);
  const after = (f: string) => args[args.indexOf(f) + 1];
  assert.equal(after('--tools'), 'Read,Grep,Glob');
  assert.equal(after('--setting-sources'), 'user');
  assert.equal(after('--model'), 'opus');
  assert.equal(after('--resume'), 's1');
  assert.ok(args.includes('--fork-session') && args.includes('--strict-mcp-config'));
});

test('failures are told apart', async () => {
  const run = (body: string) => new ClaudeAgent({ bin: cli(body).bin }).run({ prompt: 'p', cwd });
  await assert.rejects(run(`console.error('No conversation found with session ID: x');process.exitCode=1`), code('session-missing'));
  await assert.rejects(run(`out({type:'result',subtype:'success',is_error:true,result:'Not logged in · Please run /login'})`), code('auth'));
  await assert.rejects(run(`process.exitCode=3`), code('failed'));
  await assert.rejects(new ClaudeAgent({ bin: '/no/such/bin' }).run({ prompt: 'p', cwd }), code('not-found'));
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(new ClaudeAgent({ bin: cli(`setTimeout(()=>{},60000)`).bin }).run({ prompt: 'p', cwd, signal: ac.signal }), code('cancelled'));
});

test('grok: read-only, never trusts the repository, and forks', async () => {
  const text = (t: string) => `out({type:'stream_event',session_id:'g2',event:{type:'content_block_start',content_block:{type:'text'}}});out({type:'stream_event',session_id:'g2',event:{type:'content_block_delta',delta:{type:'text_delta',text:${JSON.stringify(t)}}}});`;
  const c = cli(
    `out({type:'system',subtype:'init',model:'grok-4.6',session_id:'g2'});` + text('Looking') +
      `out({type:'assistant',message:{content:[{type:'text',text:'Looking'},{type:'tool_use',name:'read_file',input:{target_file:'/r/src/z.ts'}}]}});` + text('{"a":1}') +
      `out({type:'result',subtype:'success',is_error:false,result:'{"a":1}',structured_output:{a:1},session_id:'g2'});`,
  );
  let said = '';
  const seen: string[] = [];
  const prompt = 'y'.repeat(200_000);
  const r = await new GrokAgent({ bin: c.bin, model: 'grok-4.6', effort: 'high' }).run({ prompt, cwd, resume: 'g1', fork: true, schema: { type: 'object' }, onText: (x) => (said += x), onActivity: (a) => seen.push(a) });
  assert.deepEqual([r.json, r.sessionId, said, seen], [{ a: 1 }, 'g2', 'Looking\n\n{"a":1}', ['Reading z.ts']]);
  const [{ args, file, env }] = c.calls();
  assert.equal(file, prompt);
  assert.ok(!fs.existsSync(args[args.indexOf('--prompt-file') + 1]), 'the prompt file is removed');
  const after = (f: string) => args[args.indexOf(f) + 1];
  assert.deepEqual([after('--tools'), after('--permission-mode'), after('--effort'), after('--resume')], ['read_file,grep,glob,list_dir', 'dontAsk', 'high', 'g1']);
  assert.ok(args.includes('--fork-session'));
  // Trust would let the reviewed repository start its own programs.
  assert.ok(!args.some((a: string) => /trust|approve|yolo|bypass/i.test(a)));
  for (const k of ['GROK_CURSOR_HOOKS_ENABLED', 'GROK_CURSOR_MCPS_ENABLED', 'GROK_CLAUDE_HOOKS_ENABLED', 'GROK_CLAUDE_MCPS_ENABLED']) assert.equal(env[k], '0');
});

test('grok: a reply that is not JSON gets one more try in the same session', async () => {
  const bad = `out({type:'assistant',message:{content:[{type:'text',text:'Sorry, {oops'}]}});out({type:'result',subtype:'error_max_structured_output_retries',is_error:true,session_id:'g9',errors:['not valid JSON']});`;
  const c = cli(`if(n===0){${bad}}else out({type:'result',subtype:'success',is_error:false,session_id:'g9',result:'Here: {"a":1}'});`);
  const r = await new GrokAgent({ bin: c.bin }).run({ prompt: 'p', cwd, schema: { type: 'object' } });
  assert.deepEqual(r.json, { a: 1 });
  const [, second] = c.calls();
  assert.equal(second.args[second.args.indexOf('--resume') + 1], 'g9');
  assert.ok(!second.args.includes('--fork-session'));
  await assert.rejects(new GrokAgent({ bin: cli(bad).bin }).run({ prompt: 'p', cwd, schema: { type: 'object' } }), code('bad-output'));
});

test('grok: asks for JSON in the prompt where the login does not support schemas', async () => {
  const c = cli(`if(args.includes('--json-schema')){console.error('Error: outputSchema (--json-schema) does not apply to Cursor-managed inference');process.exitCode=1}
    else out({type:'result',subtype:'success',is_error:false,result:'{"ok":1}',session_id:'g1'})`);
  const agent = () => new GrokAgent({ bin: c.bin }); // a new one for every run, as in the extension
  const schema = { type: 'object', required: ['ok'] };
  assert.deepEqual((await agent().run({ prompt: 'plan', cwd, schema })).json, { ok: 1 });
  assert.deepEqual((await agent().run({ prompt: 'next', cwd, schema })).json, { ok: 1 });
  const calls = c.calls();
  assert.deepEqual(calls.map((x) => x.args.includes('--json-schema')), [true, false, false], 'only fails once');
  assert.match(calls[1].file, /^plan\n\nAnswer with one JSON object[^]*"required":\["ok"\]/);
  assert.equal(calls[0].file, 'plan');
});

test('grok: an account without access is told so', async () => {
  const c = cli(`console.error("Permission Denied: Grok Build isn't available for this account yet.");process.exitCode=1`);
  await assert.rejects(new GrokAgent({ bin: c.bin }).run({ prompt: 'p', cwd }), (e: Error) => code('failed')(e) && /no access to Grok Build/.test(e.message));
});

test('grok: models, and being signed out', async () => {
  const m = parseModels(['Default model: grok-4.6', '', 'Available models:', '  * grok-4.6 (default)', '  - \x1b[1mclaude-x\x1b[0m - Claude X', '  - vendor/other']);
  assert.deepEqual(m.slice(1), [{ id: 'grok-4.6', label: 'grok-4.6' }, { id: 'claude-x', label: 'Claude X' }, { id: 'vendor/other', label: 'vendor/other' }]);
  await assert.rejects(new GrokAgent({ bin: cli(`console.log('You are not authenticated.\\n\\nAvailable models:\\n  * grok-4.6')`).bin }).models(), code('auth'));
  const run = (error: string) => new GrokAgent({ bin: cli(`out({type:'result',subtype:'error_during_execution',is_error:true,session_id:'',errors:[${JSON.stringify(error)}]});process.exitCode=1`).bin }).run({ prompt: 'p', cwd });
  await assert.rejects(run('No session found with ID: 1111.'), code('session-missing'));
  await assert.rejects(run('Not signed in. To authenticate without a browser, run:'), code('auth'));
});

test('claude: effort is passed along', () => {
  const args = new ClaudeAgent({ bin: 'x', model: 'opus', effort: 'max' }).args({ prompt: '', cwd });
  assert.equal(args[args.indexOf('--effort') + 1], 'max');
});

test('nothing from a repository can turn into a command', () => {
  for (const ok of ['opus', 'claude-opus-5-6', 'gpt-5.2-codex', 'claude-opus-4-8[context=1m,effort=high,fast=false]', 'us.anthropic.x:0']) assert.ok(validModel(ok), ok);
  for (const bad of ['x & calc', 'x"&calc&"', '--yolo', '-f', '%PATH%', 'a|b', 'a\nb', '']) assert.ok(!validModel(bad), bad);
  assert.equal(cmdQuote('C:\\My Repo\\'), '"C:\\My Repo\\\\"');
  assert.equal(cmdQuote('a & b'), '"a & b"');
  for (const bad of ['a"b', '%X%', 'a\nb']) assert.throws(() => cmdQuote(bad));
});

test('claude: usage, context fill and limits, also for a stopped run', async () => {
  const delta = (i: number, r: number, o: number) => `out({type:'stream_event',session_id:'s',event:{type:'message_delta',delta:{},usage:{input_tokens:${i},cache_creation_input_tokens:0,cache_read_input_tokens:${r},output_tokens:${o}}}});`;
  const start = `out({type:'system',subtype:'init',model:'m1',session_id:'s'});out({type:'rate_limit_event',rate_limit_info:{unifiedWindows:{five_hour:{utilization:0.3,resetsAt:9},other:{}}}});` + delta(100, 0, 10) + delta(5, 100, 20);
  const seen: RunUsage[] = [];
  const result = `out({type:'result',subtype:'success',is_error:false,result:'',session_id:'s',total_cost_usd:0.5,usage:{input_tokens:105,cache_creation_input_tokens:0,cache_read_input_tokens:100,output_tokens:30},modelUsage:{helper:{contextWindow:5},m1:{contextWindow:1000}}});`;
  await new ClaudeAgent({ bin: cli(start + result).bin }).run({ prompt: '', cwd, onUsage: (u) => seen.push(u) });
  assert.deepEqual(seen[0], { tokens: { input: 105, cacheWrite: 0, cacheRead: 100, output: 30 }, sessionId: 's', model: 'm1', sessionCostUsd: 0.5, limits: [{ name: '5-hour limit', used: 0.3, resetsAt: 9 }], contextWindow: 1000, context: { used: 125, window: 1000 } });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 400);
  await assert.rejects(new ClaudeAgent({ bin: cli(`${start}setTimeout(()=>{},60000)`).bin }).run({ prompt: '', cwd, signal: ac.signal, onUsage: (u) => seen.push(u) }));
  assert.deepEqual(seen[1].tokens, { input: 105, cacheWrite: 0, cacheRead: 100, output: 30 });
});

test('grok: cost and context fill only when they are really known', async () => {
  const init = `out({type:'system',subtype:'init',model:'m',session_id:'g'});out({type:'stream_event',session_id:'g',event:{type:'content_block_delta',delta:{type:'text_delta',text:'x'}}});out({type:'stream_event',session_id:'g',event:{type:'message_delta',delta:{},usage:{input_tokens:0,output_tokens:0}}});`;
  const run = async (body: string, signal?: AbortSignal) => {
    const seen: RunUsage[] = [];
    await new GrokAgent({ bin: cli(body).bin }).run({ prompt: 'p', cwd, signal, onUsage: (u) => seen.push(u) }).catch(() => {});
    return seen;
  };
  const ok = (turns: number, cost: number) => `${init}out({type:'result',subtype:'success',is_error:false,result:'x',session_id:'g',num_turns:${turns},total_cost_usd:${cost},usage:{input_tokens:7,output_tokens:2,cache_read_input_tokens:50},modelUsage:{m:{contextWindow:1000}}});`;
  const tokens = { input: 7, cacheWrite: 0, cacheRead: 50, output: 2 };
  assert.deepEqual(await run(ok(1, 0.25)), [{ tokens, sessionId: 'g', model: 'm', limits: undefined, costUsd: 0.25, contextWindow: 1000, context: { used: 59, window: 1000 } }]);
  assert.deepEqual(await run(ok(3, 0)), [{ tokens, sessionId: 'g', model: 'm', limits: undefined, contextWindow: 1000 }]);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 400);
  assert.equal((await run(`${init}setTimeout(()=>{},60000)`, ac.signal))[0].tokens, undefined);
  assert.deepEqual(await run(`console.error('Not signed in.');process.exitCode=1`), []);
});

test('the cost of a session is not counted again when it is resumed or forked', () => {
  const log = newUsage();
  const t = { input: 1, cacheWrite: 0, cacheRead: 0, output: 0 };
  addUsage(log, 'claude', { tokens: t, model: 'm', sessionId: 'plan', sessionCostUsd: 1 });
  addUsage(log, 'claude', { tokens: t, model: 'm', sessionId: 'q1', sessionCostUsd: 1.25 }, 'plan'); // fork
  addUsage(log, 'claude', { tokens: t, model: 'm', sessionId: 'q2', sessionCostUsd: 1.5 }, 'plan'); // fork
  addUsage(log, 'claude', { tokens: t, model: 'm', sessionId: 'q1', sessionCostUsd: 1.35 }, 'q1'); // chat
  addUsage(log, 'grok', { sessionId: 'c' });
  for (const id of ['g1', 'g1']) addUsage(log, 'grok', { tokens: t, model: 'g', sessionId: id, costUsd: 0.5 }, id);
  assert.equal(log.models['grok:g'].costUsd, 1);
  const m = log.models['claude:m'];
  assert.equal(m.runs, 4);
  assert.equal(m.costUsd!.toFixed(2), '1.85');
  assert.equal(log.unreported, 1);
});

test('only a cheap model that the agent offers is suggested', () => {
  const pick = (...ids: string[]) => cheapModel(ids.map((id) => ({ id, label: id })));
  assert.equal(pick('meta/muse-ember', 'openai/gpt-6-luna', 'meta/muse-ember-1.1', 'meta/muse-ember-1.1:batch'), 'meta/muse-ember-1.1');
  assert.equal(pick('gpt-5.6-luna', 'gpt-6-luna', 'gpt-6-luna-pro', 'gpt-6.2-sol', 'claude-haiku-5.5'), 'gpt-6-luna');
  assert.equal(cheapModel([{ id: 'opus', label: 'Opus' }, { id: 'haiku', label: 'Haiku (latest, fastest)' }]), 'Haiku');
  assert.equal(pick('', 'grok-4.7', 'llama3'), undefined);
});
