/**
 * dsh-rea-direct — 直连桥插件。
 *
 * 背景：DSH 内置的 @deepseek-ai/dsh-mcp-client 在本机始终不拉起 stdio 子进程
 * （配置齐备、无错误日志、无进程）。本插件绕开该路径：自己 spawn
 * `node rea.mjs mcp`，手写极简 MCP stdio 客户端（newline-delimited JSON-RPC），
 * 并把三个 DSH 工具注册给模型：
 *
 *   rea_direct_status  懒启动 + 汇报子进程/服务器/目录状态
 *   rea_direct_tools   列出 REA 工具目录（缓存；refresh 强制刷新）
 *   rea_direct_call    把一次调用透传给 REA 的 tools/call
 *
 * 路径配置（优先级 config > 环境变量 > 本机默认）：
 *   node   → REA_FILTER_NODE   ，默认 C:\Program Files\nodejs\node.exe
 *   script → REA_FILTER_SCRIPT  ，默认 profile 内 rea-agents scripts/rea.mjs
 */
import { spawn } from 'node:child_process';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'dsh-rea-direct';
export const inject = ['tools'];

// 宿主契约（app.asar 真源）：output 必须声明 { schema, render }，
// render(args, value) 必须返回 content block 数组。
const ANY_SCHEMA = { type: 'json' };
const renderJson = (_args, value) => [
  { type: 'text', text: JSON.stringify(value, null, 2) },
];

const HANDSHAKE_MS = 60000;
const CALL_MS = 600000;
const OUT_CAP = 60000;
const STDERR_CAP = 4000;

function defaultScript() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return (
    home + '/.dsh/profiles/desktop/node_modules/rea-agents/scripts/rea.mjs'
  );
}

class DirectRea {
  constructor(cfg) {
    this.cfg = cfg;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this.serverInfo = null;
    this.catalog = null;
    this.listedAt = 0;
    this.lastError = '';
    this.stderrTail = '';
  }

  _write(msg) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('rea-child not running');
    }
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  _request(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout ' + timeoutMs + 'ms for ' + method));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this._write({ jsonrpc: '2.0', id, method, params: params || {} });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  _failAll(err) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  async start() {
    this.stop();
    this.lastError = '';
    this.stderrTail = '';
    try {
      this.child = spawn(this.cfg.node, [this.cfg.script, 'mcp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
        windowsHide: true,
      });
    } catch (e) {
      this.lastError = 'spawn failed: ' + String(e);
      throw new Error(this.lastError);
    }
    let rest = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      rest += d;
      let i;
      while ((i = rest.indexOf('\n')) >= 0) {
        const line = rest.slice(0, i);
        rest = rest.slice(i + 1);
        const s = line.trim();
        if (!s) continue;
        let msg;
        try {
          msg = JSON.parse(s);
        } catch {
          continue;
        }
        if ((typeof msg.id === 'number' || typeof msg.id === 'string') && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error((msg.error && msg.error.message) || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d).slice(-STDERR_CAP);
    });
    this.child.on('exit', (code) => {
      this.ready = false;
      this.serverInfo = null;
      this.catalog = null;
      this._failAll(new Error('rea-child exited (code=' + String(code) + ')'));
    });
    this.child.on('error', (e) => {
      this.lastError = 'child error: ' + String(e);
      this.ready = false;
      this._failAll(e);
    });

    try {
      const r = await this._request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'dsh-rea-direct', version: '0.1.0' },
        },
        HANDSHAKE_MS,
      );
      this.serverInfo = (r && r.serverInfo) || null;
      this._write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      this.ready = true;
    } catch (e) {
      this.lastError = 'handshake failed: ' + String(e);
      this.stop();
      throw new Error(this.lastError);
    }
  }

  async ensure() {
    if (this.ready && this.child) return;
    await this.start();
  }

  async listTools(refresh) {
    await this.ensure();
    if (refresh || !this.catalog) {
      const r = await this._request('tools/list', {}, CALL_MS);
      this.catalog = r && Array.isArray(r.tools) ? r.tools : [];
      this.listedAt = Date.now();
    }
    return this.catalog;
  }

  async callTool(name, args) {
    await this.ensure();
    const r = await this._request('tools/call', { name: name, arguments: args || {} }, CALL_MS);
    return this._flatten(r);
  }

  _flatten(r) {
    if (!r || typeof r !== 'object') return { text: String(r === undefined ? '' : r), truncated: false, isError: false };
    const parts = Array.isArray(r.content) ? r.content : [];
    let text = '';
    for (const p of parts) {
      text += (p && p.type === 'text' ? (p.text || '') : JSON.stringify(p)) + '\n';
    }
    let truncated = false;
    if (text.length > OUT_CAP) {
      text = text.slice(0, OUT_CAP);
      truncated = true;
    }
    return { text: text, truncated: truncated, isError: !!r.isError };
  }

  stop() {
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        /* ignore */
      }
    }
    this.child = null;
    this.ready = false;
    this.catalog = null;
    this._failAll(new Error('bridge stopped'));
  }

  status(readyPromise) {
    return {
      ready: this.ready,
      pid: this.child && this.child.pid ? this.child.pid : 0,
      node: this.cfg.node,
      script: this.cfg.script,
      serverInfo: this.serverInfo || null,
      toolCount: this.catalog ? this.catalog.length : 0,
      listedAt: this.listedAt || 0,
      lastError: this.lastError || '',
      stderrTail: this.stderrTail || '',
    };
  }
}

export function apply(ctx, config) {
  const cfg = Object.assign(
    {
      node: process.env.REA_FILTER_NODE || 'node',
      script: process.env.REA_FILTER_SCRIPT || defaultScript(),
    },
    config && typeof config === 'object' ? config : {},
  );
  const engine = new DirectRea(cfg);
  ctx.effect(() => {
    return () => engine.stop();
  });

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'rea_direct_status',
        description:
          '直连 REA 桥状态：首次调用会懒启动 REA 子进程；返回 ready、serverInfo、工具数、最后错误、stderr 尾部。排查桥不通时先调这个。',
        parameters: {},
        output: { schema: ANY_SCHEMA, render: renderJson },
        timeoutMs: HANDSHAKE_MS + 30000,
        async execute() {
          try {
            await engine.ensure();
          } catch {
            /* 仍如实汇报 */
          }
          return Object.assign({ ok: engine.ready }, engine.status());
        },
      }),
    ),
  );

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'rea_direct_tools',
        description:
          '列出 REA 的 MCP 工具目录（缓存，refresh=true 强制刷新）。可选 contains 子串过滤。拿到名字后用 rea_direct_call 调用。',
        parameters: {
          contains: { type: 'string', description: '只返回名字含此子串的工具；缺省返回全部。' },
          refresh: { type: 'boolean', description: 'true = 强制重新 tools/list。' },
        },
        output: { schema: ANY_SCHEMA, render: renderJson },
        timeoutMs: CALL_MS,
        async execute(args) {
          try {
            const tools = await engine.listTools(!!(args && args.refresh));
            const needle = String((args && args.contains) || '');
            const items = tools
              .filter((t) => !needle || String(t.name || '').includes(needle))
              .map((t) => ({ name: String(t.name || ''), description: String(t.description || '').slice(0, 160) }));
            return { ok: true, total: tools.length, returned: items.length, tools: items };
          } catch (e) {
            return { ok: false, error: String(e), stderrTail: engine.stderrTail || '' };
          }
        },
      }),
    ),
  );

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'rea_direct_call',
        description:
          '把一次工具调用透传给 REA 子进程（tools/call）并返回文本结果。tool 用 rea_direct_tools 里的名字；args 传该工具的参数对象；无参数可省略。',
        parameters: {
          tool: { type: 'string', required: true, description: 'REA 工具名。' },
          args: { type: 'json', description: '传给该工具的参数对象。' },
        },
        output: { schema: ANY_SCHEMA, render: renderJson },
        timeoutMs: CALL_MS + 60000,
        async execute(input) {
          const tool = String((input && input.tool) || '');
          if (!tool) return { ok: false, error: '缺少 tool 参数' };
          try {
            const r = await engine.callTool(tool, input && input.args);
            return Object.assign({ ok: !r.isError }, r);
          } catch (e) {
            return { ok: false, error: String(e), stderrTail: engine.stderrTail || '' };
          }
        },
      }),
    ),
  );
}


