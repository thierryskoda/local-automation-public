import { AppServerClient } from './app-server.mjs';
import { AutomationError } from '../core/errors.mjs';

const MAX_PAGES = 10;
const TOOL_NAME = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

// The trusted coordinator can reuse connected accounts for mechanical reads and fixed-target
// effects without paying for a model turn or copying OAuth credentials into another store.
export class ConnectedTools {
  constructor({ tools, account, cwd = '/private/tmp', clientFactory = () => new AppServerClient() }) {
    if (!Array.isArray(tools) || tools.length === 0 || tools.length > 20
        || tools.some((tool) => !TOOL_NAME.test(tool)) || new Set(tools).size !== tools.length) {
      throw new AutomationError('CONNECTED_TOOLS_INVALID', 'Connected tool names must be an explicit bounded allowlist.');
    }
    this.allowed = new Set(tools);
    if (account !== undefined && (typeof account !== 'string' || !account || account.trim() !== account)) {
      throw new AutomationError('CONNECTED_ACCOUNT_INVALID', 'Connected account must be an explicit email.');
    }
    this.account = account?.toLowerCase();
    this.cwd = cwd;
    this.clientFactory = clientFactory;
    this.client = null;
    this.threadId = null;
    this.routes = new Map();
    this.links = new Map();
  }

  async open() {
    if (this.client && !this.client.closed) return this;
    if (this.client) this.close();
    const client = this.clientFactory();
    try {
      await client.initialize();
      const { config } = await client.request('config/read', { cwd: this.cwd });
      const policy = {
        'apps._default.enabled': false,
        'features.apps': true,
        'features.plugins': false,
        'features.remote_plugin': false,
        'features.hooks': false,
        web_search: 'disabled',
        notify: [],
      };
      for (const name of Object.keys(config?.mcp_servers ?? {})) policy[`mcp_servers.${name}.enabled`] = false;
      const apps = [];
      let cursor = null;
      const seen = new Set();
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await client.request('app/list', cursor ? { cursor } : {});
        if (!Array.isArray(result.data)) throw new Error('invalid app inventory');
        apps.push(...result.data.filter((app) => app?.isEnabled && app?.isAccessible));
        if (!result.nextCursor) { cursor = null; break; }
        if (seen.has(result.nextCursor)) throw new Error('stalled app inventory');
        cursor = result.nextCursor;
        seen.add(cursor);
      }
      if (cursor) throw new Error('incomplete app inventory');
      if (apps.length) {
        const details = await client.request('app/read', { appIds: apps.map((app) => app.id), includeTools: true });
        const entries = details.data ?? details.apps;
        if (!Array.isArray(entries) || entries.length !== apps.length) throw new Error('incomplete tool inventory');
        for (const app of entries) {
          if (typeof app.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(app.id)
              || !Array.isArray(app.toolSummaries)) throw new Error('invalid app inventory');
          let enabled = false;
          for (const tool of app.toolSummaries) {
            const namespace = { 'Google Drive': 'google_drive', 'Google Calendar': 'google_calendar',
              Gmail: 'gmail', Sites: 'sites' }[app.name];
            const wanted = this.allowed.has(tool.name) || (namespace && this.allowed.has(`${namespace}.${tool.name}`));
            policy[`apps.${app.id}.tools.${tool.name}.enabled`] = wanted && tool.isEnabled === true;
            policy[`apps.${app.id}.tools.${tool.name}.approval_mode`] = wanted ? 'auto' : 'approve';
            enabled ||= wanted && tool.isEnabled === true;
          }
          policy[`apps.${app.id}.enabled`] = enabled;
        }
      }
      const started = await client.request('thread/start', {
        cwd: this.cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', config: policy,
      });
      if (typeof started.thread?.id !== 'string') throw new Error('missing ephemeral thread');
      this.threadId = started.thread.id;
      cursor = null;
      seen.clear();
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await client.request('mcpServerStatus/list', { threadId: this.threadId, detail: 'full', cursor });
        if (!Array.isArray(result.data)) throw new Error('invalid server inventory');
        for (const server of result.data) {
          for (const tool of this.allowed) {
            if (Object.hasOwn(server.tools ?? {}, tool)) {
              if (this.routes.has(tool)) throw new Error('ambiguous tool route');
              const definition = server.tools[tool];
              const accounts = definition._meta?.link_accounts;
              const requiresLink = definition._meta?._codex_apps?.requires_explicit_link_id === true
                || definition.inputSchema?.required?.includes('link_id');
              // Account ordering and provider link IDs can change after reconnection.
              // Resolve the configured email from fresh metadata; never choose the first link.
              if (requiresLink || this.account && Array.isArray(accounts)) {
                if (!this.account && (!Array.isArray(accounts) || accounts.length !== 1)) {
                  throw new AutomationError('CONNECTED_ACCOUNT_REQUIRED', 'Select the intended connected account before calling this tool.');
                }
                let matches = Array.isArray(accounts) ? accounts : [];
                if (this.account) matches = matches.filter(entry => entry?.profile_email?.toLowerCase() === this.account);
                if (matches.length !== 1 || typeof matches[0].link_id !== 'string' || !matches[0].link_id) {
                  throw new AutomationError('CONNECTED_ACCOUNT_UNAVAILABLE', 'The intended connected account is missing or ambiguous.');
                }
                this.links.set(tool, matches[0].link_id);
              }
              this.routes.set(tool, server.name);
            }
          }
        }
        if (!result.nextCursor) { cursor = null; break; }
        if (seen.has(result.nextCursor)) throw new Error('stalled server inventory');
        cursor = result.nextCursor;
        seen.add(cursor);
      }
      if (cursor || this.routes.size !== this.allowed.size) throw new Error('required connected tool unavailable');
      this.client = client;
      return this;
    } catch (error) {
      client.close();
      this.threadId = null;
      this.routes.clear();
      this.links.clear();
      if (['CONNECTED_ACCOUNT_REQUIRED', 'CONNECTED_ACCOUNT_UNAVAILABLE'].includes(error?.code)) throw error;
      throw new AutomationError('CONNECTED_TOOLS_UNAVAILABLE', 'The required connected tools could not be opened.');
    }
  }

  async call(tool, args) {
    if (!this.allowed.has(tool)) throw new AutomationError('CONNECTED_TOOL_FORBIDDEN', 'The requested tool is outside this coordinator\'s allowlist.');
    await this.open();
    const linkId = this.links.get(tool);
    if (linkId && args?.link_id !== undefined && args.link_id !== linkId) {
      throw new AutomationError('CONNECTED_ACCOUNT_MISMATCH', 'The call does not match the selected connected account.');
    }
    let result;
    try {
      result = await this.client.request('mcpServer/tool/call', {
        threadId: this.threadId, server: this.routes.get(tool), tool,
        arguments: linkId ? { ...args, link_id: linkId } : args,
      });
    } catch {
      // Never replay a possibly mutating call. A later explicit call (normally
      // a reconciliation read) may establish a fresh transport.
      this.close();
      throw new AutomationError('CONNECTED_TRANSPORT_FAILED', 'The connected operation lost its transport; reconcile effects before retrying.');
    }
    if (result.isError) throw new AutomationError('CONNECTED_TOOL_FAILED', 'A connected operation failed; reconcile external effects before retrying.');
    if (result.structuredContent !== undefined) return result.structuredContent;
    for (const content of result.content ?? []) {
      if (content.type === 'text') {
        try { return JSON.parse(content.text); } catch { /* Human-facing completion text is not data. */ }
      }
    }
    throw new AutomationError('CONNECTED_TOOL_RESULT_INVALID', 'The connected operation returned no structured result.');
  }

  close() {
    this.client?.close();
    this.client = null;
    this.threadId = null;
    this.routes.clear();
    this.links.clear();
  }
}
