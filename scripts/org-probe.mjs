// Real-org probe: drives dist/bin/sf-mcp.js over a real stdio MCP handshake, the
// way an MCP client would, and prints every call with its byte size and wall
// time. Access tokens are scrubbed from everything printed. NOT a test: it
// contacts a real org, and the `apex` and `dml` scenarios change it.
//
//   node scripts/org-probe.mjs <scenario> [--org alias] [--flags "--allow-write ..."] [--budget n]
//   scenarios: list | read | read-hostile | walk | apex | dml | tier1 | custom
//
// See docs/ORG-VALIDATION.md for the runs this script produced.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const args = process.argv.slice(2);
const scenario = args[0] ?? 'list';
const org = flag('--org') ?? 'sfmcp-val';
const extra = (flag('--flags') ?? '').split(' ').filter(Boolean);
const budget = flag('--budget');

function flag(name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

const serverPath = fileURLToPath(new URL('../dist/bin/sf-mcp.js', import.meta.url));
const serverArgs = args.includes('--no-org')
  ? [serverPath, ...extra]
  : [serverPath, '--target-org', org, ...extra];
if (budget) serverArgs.push('--max-response-tokens', budget);

const TOKEN = /00D[A-Za-z0-9]{12,15}![A-Za-z0-9._+-]+/g;
function scrub(text) {
  return String(text).replace(TOKEN, '<REDACTED-ACCESS-TOKEN>');
}

const viaSf = args.includes('--via-sf');
// --via-npx <spec>: run the published package instead of the clone, e.g.
// --via-npx sf-mcp-server@0.1.0. This is how a user gets it.
const viaNpx = flag('--via-npx');
const transport = new StdioClientTransport(
  viaSf
    ? { command: 'sf', args: ['mcp', 'start', ...serverArgs.slice(1)], stderr: 'pipe' }
    : viaNpx !== undefined
      ? {
          command: 'npx',
          args: ['-y', viaNpx, ...serverArgs.slice(1)],
          stderr: 'pipe',
        }
      : { command: 'node', args: serverArgs, stderr: 'pipe' },
);
const client = new Client({ name: 'probe', version: '0.0.0' });
const stderrChunks = [];
transport.stderr?.on('data', (chunk) => stderrChunks.push(String(chunk)));

const startedAt = Date.now();
try {
  await client.connect(transport);
} catch (error) {
  console.log(`# connect failed: ${String(error?.message ?? error).slice(0, 200)}`);
  console.log(scrub(stderrChunks.join('')).trim());
  process.exit(1);
}
console.log(`# server: node ${serverArgs.slice(1).join(' ')}`);
console.log(`# handshake ok in ${Date.now() - startedAt} ms`);
console.log(`# serverVersion: ${JSON.stringify(client.getServerVersion())}`);

async function call(name, argsObj) {
  const t0 = Date.now();
  const result = await client.callTool({ name, arguments: argsObj }, undefined, {
    timeout: Number(process.env.PROBE_TIMEOUT_MS ?? 180000),
  });
  const ms = Date.now() - t0;
  const text = result.content?.[0]?.text ?? '';
  console.log(`\n## ${name} ${JSON.stringify(argsObj)}`);
  console.log(
    `# isError=${result.isError === true} bytes=${Buffer.byteLength(text, 'utf8')} ms=${ms}`,
  );
  console.log(scrub(text));
  return { result, text: scrub(text) };
}

async function readResource(uri) {
  const t0 = Date.now();
  const result = await client.readResource({ uri });
  const ms = Date.now() - t0;
  const text = result.contents?.[0]?.text ?? '';
  console.log(`\n## resource ${uri}`);
  console.log(`# bytes=${Buffer.byteLength(text, 'utf8')} ms=${ms}`);
  console.log(scrub(text));
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

try {
  switch (scenario) {
    case 'list': {
      console.log('\n## instructions');
      console.log(scrub(client.getInstructions() ?? '(none)'));
      const { tools } = await client.listTools();
      console.log(`\n## tools/list (${tools.length})`);
      for (const t of tools) console.log(`- ${t.name}`);
      const { resources } = await client.listResources();
      console.log(`\n## resources/list (${resources.length})`);
      for (const r of resources) console.log(`- ${r.uri}`);
      break;
    }
    case 'read': {
      await call('org_limits', {});
      await call('soql_query', { soql: 'SELECT Id, Name FROM Account LIMIT 5' });
      await call('soql_query', { soql: 'SELECT COUNT() FROM User' });
      await call('describe_object', { object: 'Account' });
      await call('list_apex_classes', {});
      await call('list_metadata', { types: ['ApexClass', 'CustomObject'] });
      await readResource('org://limits');
      break;
    }
    case 'read-hostile': {
      await call('soql_query', { soql: 'DELETE FROM Account' });
      await call('soql_query', { soql: "SELECT Id FROM Account WHERE Name = 'x' FOR UPDATE" });
      await call('describe_object', { object: 'NoSuchObject__c' });
      await call('soql_query', { soql: 'SELECT Id FROM Account', targetOrg: 'no-such-alias' });
      await call('get_deploy_status', { deployId: '0Af000000000000AAA' });
      await call('explain_flow', { flowName: 'NoSuchFlow' });
      break;
    }
    case 'apex': {
      const code = flag('--code') ?? "System.debug('sf-mcp probe');";
      const includeDebugLog = args.includes('--log');
      const preview = await call('execute_anonymous_apex', { apexCode: code, includeDebugLog });
      const plan = parse(preview.text)?.data?.plan;
      if (!plan) break;
      await call('execute_anonymous_apex', {
        apexCode: code,
        includeDebugLog,
        confirmationToken: plan.confirmationToken,
      });
      if (args.includes('--replay')) {
        await call('execute_anonymous_apex', {
          apexCode: code,
          includeDebugLog,
          confirmationToken: plan.confirmationToken,
        });
      }
      break;
    }
    case 'dml': {
      // Insert two accounts, update one, upsert on an external id (expected to
      // fail on a stock org: no such field), delete both. Every step previews
      // then confirms.
      const insert = {
        operation: 'insert',
        sobject: 'Account',
        records: [{ Name: 'sf-mcp probe A' }, { Name: 'sf-mcp probe B' }],
      };
      const p1 = await call('dml_records', insert);
      const t1 = parse(p1.text)?.data?.plan?.confirmationToken;
      if (!t1) break;
      const r1 = await call('dml_records', { ...insert, confirmationToken: t1 });
      const ids = parse(r1.text)?.data?.ids ?? [];
      if (ids.length !== 2) break;

      const update = {
        operation: 'update',
        sobject: 'Account',
        records: [{ Id: ids[0], Name: 'sf-mcp probe A (updated)', Industry: 'Technology' }],
      };
      const p2 = await call('dml_records', update);
      const t2 = parse(p2.text)?.data?.plan?.confirmationToken;
      if (t2) await call('dml_records', { ...update, confirmationToken: t2 });

      // A refused update: the org enforces the field type.
      const bad = {
        operation: 'update',
        sobject: 'Account',
        records: [{ Id: ids[1], NumberOfEmployees: 'not a number' }],
      };
      const p3 = await call('dml_records', bad);
      const t3 = parse(p3.text)?.data?.plan?.confirmationToken;
      if (t3) await call('dml_records', { ...bad, confirmationToken: t3 });

      // Upsert on a field that does not exist on a stock org.
      await call('dml_records', {
        operation: 'upsert',
        sobject: 'Account',
        externalIdField: 'External_Id__c',
        records: [{ External_Id__c: 'P-1', Name: 'x' }],
      });

      const del = { operation: 'delete', sobject: 'Account', records: ids.map((Id) => ({ Id })) };
      const p4 = await call('dml_records', del);
      const t4 = parse(p4.text)?.data?.plan?.confirmationToken;
      if (t4) await call('dml_records', { ...del, confirmationToken: t4 });
      // Replay the delete token.
      if (t4) await call('dml_records', { ...del, confirmationToken: t4 });
      break;
    }
    case 'tier1': {
      await call('run_apex_tests', { classNames: ['NoSuchTestClass'] });
      await readResource('org://coverage');
      await readResource('org://deploy-history');
      break;
    }
    case 'walk': {
      // Page through a query until the cursor runs out or the page cap is hit.
      const soql = flag('--soql') ?? 'SELECT Id, Name FROM Account';
      const maxPages = Number(flag('--pages') ?? 3);
      let cursor;
      let total = 0;
      for (let page = 1; page <= maxPages; page += 1) {
        const a = cursor === undefined ? { soql } : { soql, cursor };
        const t0 = Date.now();
        const result = await client.callTool({ name: 'soql_query', arguments: a }, undefined, {
          timeout: 180000,
        });
        const text = result.content?.[0]?.text ?? '';
        const env = parse(text);
        const n = env?.data?.records?.length ?? 0;
        total += n;
        console.log(`
## page ${page}: isError=${result.isError === true} bytes=${Buffer.byteLength(text)} ms=${Date.now() - t0} rows=${n} totalSize=${env?.data?.totalSize} returnedSoFar=${env?.data?.returnedSoFar} apiCalls=${env?.meta?.apiCalls}`);
        if (page === 1) console.log(scrub(text).slice(0, 900));
        if (env?.meta?.truncation)
          console.log(
            `# truncation: returned=${env.meta.truncation.returned} withheld=${env.meta.truncation.withheld} reason=${env.meta.truncation.reason} cursor=${env.meta.truncation.cursor ? 'yes' : 'none'}`,
          );
        cursor = env?.meta?.truncation?.cursor ?? undefined;
        if (!cursor) break;
      }
      console.log(`
# rows received across pages: ${total}`);
      break;
    }
    case 'custom': {
      const name = flag('--tool');
      const a = JSON.parse(flag('--args') ?? '{}');
      await call(name, a);
      break;
    }
    default:
      console.log(`unknown scenario ${scenario}`);
  }
} catch (error) {
  console.log(`
## client error: ${String(error?.message ?? error).slice(0, 300)}`);
}
try {
  await client.close();
} catch {
  // The server may already have exited (a startup refusal); nothing to close.
}
const stderr = scrub(stderrChunks.join(''));
if (stderr.trim().length > 0) {
  console.log('\n## server stderr');
  console.log(stderr.trim());
}
