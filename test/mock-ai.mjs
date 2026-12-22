/**
 * 极简 OpenAI 兼容 mock 服务：用于验证控制台的 AI 链路（含流式）。
 */
import http from 'node:http';

const PORT = Number(process.env.MOCK_AI_PORT ?? 8799);

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch { /* 忽略 */ }

    if (parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const pieces = ['你好', '，我是', '本地 mock AI', '，流式输出正常。'];
      for (const piece of pieces) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const payload = JSON.stringify({
      id: 'mock-1',
      model: parsed.model ?? 'mock-model',
      choices: [{ message: { role: 'assistant', content: '连通正常（mock AI）' } }],
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock AI 已启动：http://127.0.0.1:${PORT}/v1`);
});