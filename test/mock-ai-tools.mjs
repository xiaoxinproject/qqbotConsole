/**
 * 支持 function calling 的 OpenAI 兼容 mock 服务（用于端到端验证）。
 *
 * 行为：
 *  - 请求里含 role=tool 的消息 → 返回收尾文本（非流式）
 *  - 否则 → 以 SSE 返回一次 send_image 工具调用
 */
import http from 'node:http';

const PORT = Number(process.env.MOCK_AI_PORT ?? 8799);
const KEYWORD = process.env.MOCK_AI_KEYWORD ?? '猫 表情包';

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
    return;
  }

  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { /* 忽略 */ }

    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const hasToolResult = messages.some((m) => m.role === 'tool');
    const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;

    // 第二轮：拿到工具结果后给一句话收尾
    if (hasToolResult) {
      const payload = JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '希望你喜欢这张～' } }],
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }

    // 第一轮：要求发图
    if (hasTools && parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      // 先说一句话
      for (const piece of ['好嘞', '，给你来一张']) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      // 再给出工具调用（name 故意切成两片，验证流式分片累积）
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'send_', arguments: '' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'image', arguments: JSON.stringify({ keyword: KEYWORD }) } }] } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 其它情况：普通文本
    const payload = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '连通正常（mock AI）' } }] });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock AI（支持工具调用）已启动：http://127.0.0.1:${PORT}/v1  关键词=${KEYWORD}`);
});