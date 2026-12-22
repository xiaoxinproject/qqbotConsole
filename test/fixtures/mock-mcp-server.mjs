#!/usr/bin/env node
/**
 * 测试用的最小 MCP server（stdio 传输）。
 *
 * 只实现 MCP 自测需要的部分：
 *   initialize / tools/list / tools/call
 *
 * 通过环境变量控制行为，便于测各种边界：
 *   MOCK_MCP_TOOLS   额外工具数（默认 1）
 *   MOCK_MCP_CRASH   设为 1 时启动即崩溃（测「单 server 失败不影响其他」）
 *   MOCK_MCP_ERROR   设为 1 时 tools/call 返回 isError
 */
import process from 'node:process';

const extraTools = Number(process.env.MOCK_MCP_TOOLS ?? 1);

if (process.env.MOCK_MCP_CRASH === '1') {
  process.stderr.write('mock mcp: 按配置崩溃\n');
  process.exit(1);
}

/** 基础工具集 */
const tools = [
  {
    name: 'echo',
    description: '原样返回传入的 text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'add',
    description: '两数相加',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
    },
  },
];

for (let i = 0; i < extraTools; i += 1) {
  tools.push({
    name: `extra_${i}`,
    description: `额外工具 ${i}`,
    inputSchema: { type: 'object', properties: {} },
  });
}

const send = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

const handleToolCall = (name, args) => {
  if (process.env.MOCK_MCP_ERROR === '1') {
    return { content: [{ type: 'text', text: '故意失败' }], isError: true };
  }
  if (name === 'echo') {
    return { content: [{ type: 'text', text: String(args?.text ?? '') }] };
  }
  if (name === 'add') {
    const sum = Number(args?.a ?? 0) + Number(args?.b ?? 0);
    return { content: [{ type: 'text', text: String(sum) }] };
  }
  if (name.startsWith('extra_')) {
    return { content: [{ type: 'text', text: `extra ok: ${name}` }] };
  }
  return { content: [{ type: 'text', text: `未知工具 ${name}` }], isError: true };
};

let buffer = '';

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');

  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }

    // 通知：不需要回复
    if (msg.id === undefined) continue;

    try {
      switch (msg.method) {
        case 'initialize':
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-mcp', version: '9.9.9' },
            },
          });
          break;

        case 'tools/list':
          send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
          break;

        case 'tools/call': {
          const { name, arguments: args } = msg.params ?? {};
          send({ jsonrpc: '2.0', id: msg.id, result: handleToolCall(name, args ?? {}) });
          break;
        }

        case 'ping':
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          break;

        default:
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `未实现的方法：${msg.method}` },
          });
      }
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: String(err?.message ?? err) },
      });
    }
  }
});

// 保持进程存活，直到父进程关闭 stdin
process.stdin.on('end', () => process.exit(0));