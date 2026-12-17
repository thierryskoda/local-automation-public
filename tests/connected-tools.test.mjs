import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectedTools } from '../agents/connected-tools.mjs';
import { createSheetsReader } from '../connectors/sheets/client.mjs';

function clientFixture(overrides = {}) {
  const calls = [];
  return { calls, closed: false, async initialize() {}, close() { this.closed = true; },
    async request(method, args) {
      calls.push([method, args]);
      if (overrides[method]) return overrides[method](args);
      if (method === 'config/read') return { config: { mcp_servers: { unrelated: {} } } };
      if (method === 'app/list') return { data: [{ id: 'drive', name: 'Google Drive', isEnabled: true, isAccessible: true }] };
      if (method === 'app/read') return { data: [{ id: 'drive', name: 'Google Drive', toolSummaries: [
        { name: 'get_spreadsheet_metadata', isEnabled: true, isReadOnly: true },
        { name: 'delete_file', isEnabled: true, isReadOnly: false },
      ] }] };
      if (method === 'thread/start') return { thread: { id: 'ephemeral' } };
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'codex_apps', tools: { 'google_drive.get_spreadsheet_metadata': {} } }] };
      if (method === 'mcpServer/tool/call') return { structuredContent: { spreadsheetId: 'expected' } };
      throw new Error('Unexpected operation');
    },
  };
}

test('connected reads reuse a no-model ephemeral session and a strict tool allowlist', async () => {
  const client = clientFixture();
  const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'], clientFactory: () => client });
  assert.deepEqual(await session.call('google_drive.get_spreadsheet_metadata', { spreadsheet_id: 'expected' }), { spreadsheetId: 'expected' });
  await session.call('google_drive.get_spreadsheet_metadata', { spreadsheet_id: 'expected' });
  assert.equal(client.calls.filter(([method]) => method === 'thread/start').length, 1);
  assert.equal(client.calls.some(([method]) => method === 'turn/start'), false);
  const [, thread] = client.calls.find(([method]) => method === 'thread/start');
  assert.equal(thread.ephemeral, true);
  assert.equal(thread.sandbox, 'read-only');
  assert.equal(thread.config['apps.drive.tools.delete_file.enabled'], false);
  assert.equal(thread.config['apps.drive.tools.get_spreadsheet_metadata.enabled'], true);
  assert.equal(thread.config['mcp_servers.unrelated.enabled'], false);
  await assert.rejects(session.call('google_drive.delete_file', {}), { code: 'CONNECTED_TOOL_FORBIDDEN' });
  session.close();
  assert.equal(client.closed, true);
});

test('ambiguous or missing runtime routes fail before calling a service', async () => {
  for (const data of [[], [{ name: 'a', tools: { 'google_drive.get_spreadsheet_metadata': {} } }, { name: 'b', tools: { 'google_drive.get_spreadsheet_metadata': {} } }]]) {
    const client = clientFixture({ 'mcpServerStatus/list': () => ({ data }) });
    const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'], clientFactory: () => client });
    await assert.rejects(session.open(), { code: 'CONNECTED_TOOLS_UNAVAILABLE' });
    assert.equal(client.closed, true);
    assert.equal(client.calls.some(([method]) => method === 'mcpServer/tool/call'), false);
  }
});

function multiAccountClient(accounts) {
  return clientFixture({
    'mcpServerStatus/list': () => ({ data: [{ name: 'codex_apps', tools: {
      'google_drive.get_spreadsheet_metadata': {
        inputSchema: { required: ['link_id'] },
        _meta: { _codex_apps: { requires_explicit_link_id: true }, link_accounts: accounts },
      },
    } }] }),
    'mcpServer/tool/call': args => {
      if (args.arguments.link_id !== 'work-link') throw new Error('wrong provider account');
      return { structuredContent: { spreadsheetId: 'work-sheet' } };
    },
  });
}

test('connected calls select the configured email rather than the first account', async () => {
  const client = multiAccountClient([
    { link_id: 'personal-link', profile_email: 'personal@example.com' },
    { link_id: 'work-link', profile_email: 'work@example.com' },
  ]);
  const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'],
    account: 'work@example.com', clientFactory: () => client });
  const args = { spreadsheet_id: 'work-sheet' };
  assert.deepEqual(await session.call('google_drive.get_spreadsheet_metadata', args), { spreadsheetId: 'work-sheet' });
  assert.deepEqual(args, { spreadsheet_id: 'work-sheet' });
  const callsBeforeConflict = client.calls.length;
  await assert.rejects(session.call('google_drive.get_spreadsheet_metadata', { ...args, link_id: 'personal-link' }),
    { code: 'CONNECTED_ACCOUNT_MISMATCH' });
  assert.equal(client.calls.length, callsBeforeConflict);
  session.close();
});

test('missing, unspecified and ambiguous accounts never call the provider', async () => {
  for (const [account, accounts, code] of [
    [undefined, [{ link_id: 'work-link', profile_email: 'work@example.com' },
      { link_id: 'personal-link', profile_email: 'personal@example.com' }], 'CONNECTED_ACCOUNT_REQUIRED'],
    ['work@example.com', [{ link_id: 'personal-link', profile_email: 'personal@example.com' }], 'CONNECTED_ACCOUNT_UNAVAILABLE'],
    ['work@example.com', [{ link_id: 'work-link', profile_email: 'work@example.com' },
      { link_id: 'second-work-link', profile_email: 'work@example.com' }], 'CONNECTED_ACCOUNT_UNAVAILABLE'],
  ]) {
    const client = multiAccountClient(accounts);
    const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'], account, clientFactory: () => client });
    await assert.rejects(session.call('google_drive.get_spreadsheet_metadata', {}), { code });
    assert.equal(client.calls.some(([method]) => method === 'mcpServer/tool/call'), false);
    assert.equal(client.closed, true);
  }
});

test('a single connected account can supply a required link without ambiguity', async () => {
  const client = multiAccountClient([{ link_id: 'work-link', profile_email: 'work@example.com' }]);
  const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'], clientFactory: () => client });
  assert.deepEqual(await session.call('google_drive.get_spreadsheet_metadata', {}), { spreadsheetId: 'work-sheet' });
  session.close();
});

test('Calendar tools map to their native namespace without enabling event writes', async () => {
  const client = clientFixture({
    'app/list': () => ({data:[{id:'calendar',name:'Google Calendar',isEnabled:true,isAccessible:true}]}),
    'app/read': () => ({data:[{id:'calendar',name:'Google Calendar',toolSummaries:[
      {name:'get_profile',isEnabled:true,isReadOnly:true}, {name:'delete_event',isEnabled:true,isReadOnly:false},
    ]}]}),
    'mcpServerStatus/list': () => ({data:[{name:'codex_apps',tools:{'google_calendar.get_profile':{}}}]}),
    'mcpServer/tool/call': () => ({structuredContent:{email:'work@example.com'}}),
  });
  const session = new ConnectedTools({tools:['google_calendar.get_profile'],clientFactory:()=>client});
  assert.deepEqual(await session.call('google_calendar.get_profile',{}),{email:'work@example.com'});
  const [,started] = client.calls.find(([method])=>method==='thread/start');
  assert.equal(started.config['apps.calendar.tools.get_profile.enabled'],true);
  assert.equal(started.config['apps.calendar.tools.delete_event.enabled'],false);
  await assert.rejects(session.call('google_calendar.delete_event',{}),{code:'CONNECTED_TOOL_FORBIDDEN'});
  session.close();
});

test('service failures retain no secret-bearing response text in errors', async () => {
  const client = clientFixture({ 'mcpServer/tool/call': () => ({ isError: true, content: [{ type: 'text', text: 'secret-token' }] }) });
  const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'], clientFactory: () => client });
  try { await assert.rejects(session.call('google_drive.get_spreadsheet_metadata', {}), (error) => error.code === 'CONNECTED_TOOL_FAILED' && !error.message.includes('secret-token')); }
  finally { session.close(); }
});

test('sheet reader resolves renamed tabs by immutable ID and reads the complete bounded grid', async () => {
  const calls = [];
  const reader = createSheetsReader({ session: { async call(tool, args) {
    calls.push([tool, args]);
    return tool.endsWith('metadata') ? { spreadsheetId: 'expected', sheets: [{ properties: { sheetId: 42, title: "Client's tab", gridProperties: { rowCount: 996, columnCount: 27 } } }] }
      : { values: [['Client', 'Mockup link'], ['Example', 'url']] };
  }, close() {} } });
  assert.equal((await reader.readRows({ spreadsheetId: 'expected', sheetId: 42 })).title, "Client's tab");
  assert.deepEqual(calls[1][1], { spreadsheet_id: 'expected', sheet_name: "'Client''s tab'", range: 'A1:AA996' });
});

test('sheet reader refuses wrong identity, missing tabs and oversized grids before cell reads', async () => {
  for (const metadata of [
    { spreadsheetId: 'other', sheets: [] },
    { spreadsheetId: 'expected', sheets: [] },
    { spreadsheetId: 'expected', sheets: [{ properties: { sheetId: 42, title: 'Large', gridProperties: { rowCount: 2001, columnCount: 27 } } }] },
  ]) {
    let calls = 0;
    const reader = createSheetsReader({ session: { async call() { calls++; return metadata; }, close() {} } });
    await assert.rejects(reader.readRows({ spreadsheetId: 'expected', sheetId: 42 }));
    assert.equal(calls, 1);
  }
});


test('a failed transport is never replayed and a later read opens a fresh session', async () => {
  const failed = clientFixture({ 'mcpServer/tool/call': () => { throw new Error('lost transport'); } });
  const recovered = clientFixture();
  let factories = 0;
  const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'],
    clientFactory: () => factories++ === 0 ? failed : recovered });
  await assert.rejects(session.call('google_drive.get_spreadsheet_metadata', {}), { code: 'CONNECTED_TRANSPORT_FAILED' });
  assert.equal(failed.calls.filter(([m]) => m === 'mcpServer/tool/call').length, 1);
  assert.equal(factories, 1);
  assert.equal(failed.closed, true);
  assert.deepEqual(await session.call('google_drive.get_spreadsheet_metadata', {}), { spreadsheetId: 'expected' });
  assert.equal(factories, 2);
  session.close();
});

test('an already exited app server is reopened before a later call', async () => {
  const first = clientFixture(); const second = clientFixture(); let factories = 0;
  const session = new ConnectedTools({ tools: ['google_drive.get_spreadsheet_metadata'],
    clientFactory: () => factories++ === 0 ? first : second });
  await session.open(); first.closed = true;
  await session.call('google_drive.get_spreadsheet_metadata', {});
  assert.equal(factories, 2);
  assert.equal(first.calls.some(([m]) => m === 'mcpServer/tool/call'), false);
  session.close();
});
