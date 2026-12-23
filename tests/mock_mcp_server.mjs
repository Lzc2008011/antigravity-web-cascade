import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [trace, version] = process.argv.slice(2);
function record(method) {
  appendFileSync(trace, JSON.stringify({ pid: process.pid, method }) + '\n');
}
process.on('exit', () => record('exit'));
const tool = name => ({ name, description: 'mock ' + version, inputSchema: { type: 'object' } });
let state = 'new';
let codexPolls = 0;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params } = JSON.parse(line);
  record(method);
  const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
  if (method === 'initialize' && state === 'new') {
    state = 'started';
    send({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'mock', version } } });
  } else if (method === 'notifications/initialized' && state === 'started' && id === undefined) {
    state = 'ready';
  } else if (state !== 'ready') {
    send({ error: { code: -32002, message: 'Missing handshake' } });
  } else if (method === 'tools/list') {
    send({ result: params.cursor === 'second'
      ? { tools: [tool('fail'), tool('excluded')] }
      : { tools: [tool('echo'), tool('denied')], nextCursor: 'second' } });
  } else if (method === 'tools/call') {
    if (params.name === 'codex_run' || params.name === 'codex_wait') {
      const waiting = params.name === 'codex_wait';
      if (waiting) codexPolls++;
      const report = { thread_id: 'fixture-codex-thread', turn_id: 'fixture-turn', status: codexPolls >= 2 ? 'completed' : 'inProgress', received_wait: params.arguments.wait_seconds, polls: codexPolls, latest_message: codexPolls >= 2 ? 'fixture delegate complete' : null };
      send({ result: { content: [{ type: 'text', text: JSON.stringify(report) }] } });
      continue;
    }
    const isError = params.name === 'fail';
    const text = isError ? 'mock failure ' + process.env.MOCK_VALUE
      : JSON.stringify({ args: params.arguments, expanded: process.env.MOCK_LABEL === 'prefix-demo-value-suffix' });
    send({ result: { isError, content: [{ type: 'text', text }] } });
  } else {
    send({ error: { code: -32601, message: 'Unknown method' } });
  }
}
