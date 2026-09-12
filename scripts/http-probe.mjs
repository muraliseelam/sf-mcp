// HTTP transport probe: starts the server on an OS-assigned port, then checks
// the root page, the Origin and Host checks, a sessionless GET, and a real
// streamable-HTTP MCP handshake. NOT a test: it contacts a real org.
//
//   node scripts/http-probe.mjs <alias> [server flags...]
//
// The forged-Host case uses node:http on purpose: fetch drops a user-supplied
// Host header, so a fetch-based check returns 200 and proves nothing.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const org = process.argv[2] ?? 'sfmcp-val';
const extra = process.argv.slice(3);
const TOKEN = /00D[A-Za-z0-9]{12,15}![A-Za-z0-9._+-]+/g;
const scrub = (t) => String(t).replace(TOKEN, '<REDACTED-ACCESS-TOKEN>');

const server = spawn(
  'node',
  [
    fileURLToPath(new URL('../dist/bin/sf-mcp.js', import.meta.url)),
    '--http',
    '--port',
    '0',
    '--target-org',
    org,
    ...extra,
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let stderr = '';
const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('server did not print a port in 20s')), 20000);
  server.stderr.on('data', (chunk) => {
    stderr += String(chunk);
    const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
    if (m) {
      clearTimeout(timer);
      resolve(Number(m[1]));
    }
  });
  server.on('exit', (code) => reject(new Error(`server exited early with ${code}: ${stderr}`)));
});
console.log(`# server args: --http --port 0 --target-org ${org} ${extra.join(' ')}`);
console.log(`# startup line: ${scrub(stderr.trim().split('\n').pop())}`);
const base = `http://127.0.0.1:${port}`;

function showRaw(label, port, headers) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0' },
      },
    });
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          console.log(`
## ${label}`);
          console.log(`# status=${res.statusCode} content-type=${res.headers['content-type']}`);
          console.log(scrub(text.slice(0, 600)));
          resolve();
        });
      },
    );
    req.end(body);
  });
}

async function show(label, response) {
  const text = await response.text();
  console.log(`\n## ${label}`);
  console.log(`# status=${response.status} content-type=${response.headers.get('content-type')}`);
  console.log(scrub(text.slice(0, 600)));
}

try {
  await show('GET /', await fetch(`${base}/`));

  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'curl', version: '0' },
    },
  };
  await show(
    'POST /mcp with a browser Origin (should be refused)',
    await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        origin: 'https://evil.example',
      },
      body: JSON.stringify(init),
    }),
  );
  await showRaw('POST /mcp with a forged Host header, raw socket (should be refused)', port, {
    Host: 'attacker.example',
  });
  await show(
    'GET /mcp without a session (should be refused, not crash)',
    await fetch(`${base}/mcp`, { headers: { accept: 'text/event-stream' } }),
  );

  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const client = new Client({ name: 'http-probe', version: '0.0.0' });
  const t0 = Date.now();
  await client.connect(transport);
  console.log(`\n## streamable HTTP handshake ok in ${Date.now() - t0} ms`);
  console.log(`# serverVersion: ${JSON.stringify(client.getServerVersion())}`);
  const { tools } = await client.listTools();
  console.log(`# tools: ${tools.map((t) => t.name).join(', ')}`);
  const result = await client.callTool({
    name: 'soql_query',
    arguments: { soql: 'SELECT COUNT() FROM Account' },
  });
  const text = result.content?.[0]?.text ?? '';
  console.log(
    `\n## soql_query over HTTP: isError=${result.isError === true} bytes=${Buffer.byteLength(text)}`,
  );
  console.log(scrub(text));
  await client.close();
} catch (error) {
  console.log(`\n## probe error: ${String(error?.message ?? error).slice(0, 400)}`);
} finally {
  server.kill();
}
const rest = scrub(stderr).trim();
if (rest.length > 0) {
  console.log('\n## server stderr');
  console.log(rest);
}
