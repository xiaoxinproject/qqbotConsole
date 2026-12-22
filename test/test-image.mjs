// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 图片模块自测：真实搜索 + 真实下载（不连 QQ、不需要任何 Key）。
 */
import assert from 'node:assert/strict';
import { pathToFileURL as toUrl } from 'node:url';

const image = await import(toUrl(P('src/image.mjs')).href);
const { fetchMeme, findImageUrl, sniffImageType, ImageError, DEFAULT_MAX_BYTES } = image;

const results = [];
async function test(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`  PASS  ${name}  (${Date.now() - t}ms)`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

// ------------------------------------------------------------ 类型识别

await test('sniffImageType 正确识别各格式（按文件头而非 content-type）', () => {
  assert.equal(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(
    sniffImageType(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)])),
    'image/png',
  );
  assert.equal(sniffImageType(Buffer.from('GIF89a............', 'ascii')), 'image/gif');
  assert.equal(sniffImageType(Buffer.from('GIF87a............', 'ascii')), 'image/gif');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
  assert.equal(sniffImageType(webp), 'image/webp');
  assert.equal(sniffImageType(Buffer.from('BM............', 'ascii')), 'image/bmp');
});

await test('sniffImageType 拒绝 HTML 与过短内容（防盗链页不算图片）', () => {
  assert.equal(sniffImageType(Buffer.from('<!DOCTYPE html><html>...', 'ascii')), null);
  assert.equal(sniffImageType(Buffer.from('<html><head>...', 'ascii')), null);
  assert.equal(sniffImageType(Buffer.from('ab')), null);
  assert.equal(sniffImageType(Buffer.alloc(0)), null);
});

// ------------------------------------------------------------ 真实搜索 + 下载

await test('fetchMeme 用百度源真实拿到一张合法图片', async () => {
  const out = await fetchMeme('哈哈哈 表情包', { source: 'baidu' });
  assert.ok(out.buffer.length > 1024, `图片太小：${out.buffer.length}B`);
  assert.ok(out.buffer.length <= DEFAULT_MAX_BYTES, '不应超过上限');
  assert.ok(sniffImageType(out.buffer), '必须是可识别的图片格式');
  assert.equal(out.source, 'baidu');
  assert.match(out.sourceUrl, /^https?:\/\//);
  console.log(`        → ${(out.bytes / 1024).toFixed(0)}KB ${out.contentType}  ${out.sourceUrl.slice(0, 70)}`);
});

await test('fetchMeme 用必应源真实拿到一张合法图片', async () => {
  const out = await fetchMeme('无语 表情包', { source: 'bing' });
  assert.ok(out.buffer.length > 1024);
  assert.ok(sniffImageType(out.buffer));
  assert.equal(out.source, 'bing');
  console.log(`        → ${(out.bytes / 1024).toFixed(0)}KB ${out.contentType}  ${out.sourceUrl.slice(0, 70)}`);
});

await test('fetchMeme auto 模式可用（双源兜底）', async () => {
  const out = await fetchMeme('开心 表情','auto' === 'auto' ? {} : {});
  assert.ok(sniffImageType(out.buffer));
  assert.ok(['baidu', 'bing'].includes(out.source));
  console.log(`        → 命中源：${out.source}`);
});

await test('findImageUrl 只取 URL 不下载', async () => {
  const out = await findImageUrl('猫 表情包');
  assert.match(out.url, /^https?:\/\//);
  assert.ok(['baidu', 'bing'].includes(out.source));
  console.log(`        → ${out.url.slice(0, 70)}`);
});

// ------------------------------------------------------------ 边界与失败

await test('空关键词报 bad-input，不发请求', async () => {
  await assert.rejects(() => fetchMeme('   '), (e) => e instanceof ImageError && e.kind === 'bad-input');
  await assert.rejects(() => findImageUrl(''), (e) => e.kind === 'bad-input');
});

await test('上限极小时拒绝超大图（边读边计数，不把整张图读完）', async () => {
  await assert.rejects(
    () => fetchMeme('风景', { source: 'baidu', maxBytes: 100 }),
    (e) => e instanceof ImageError && /过大|没能找到/.test(e.message),
  );
});

await test('全部下载失败时给出可诊断的错误（含原因）', async () => {
  // 用极小的 maxBytes 让每个候选都失败，检查 detail 里有原因
  try {
    await fetchMeme('风景照片', { source: 'baidu', maxBytes: 1 });
    assert.fail('应当抛错');
  } catch (err) {
    assert.equal(err.kind, 'not-found');
    assert.ok(err.detail.length > 0, 'detail 应当记录失败原因');
    assert.match(err.detail, /过大|下载失败/);
  }
});

await test('指定不存在的源 → 明确的 not-found，不静默成功', async () => {
  await assert.rejects(
    () => fetchMeme('猫', { source: 'nope' }),
    (e) => e instanceof ImageError && e.kind === 'not-found',
  );
});

await test('关键词会做长度与空白规整', async () => {
  const out = await fetchMeme('   哈哈    哈哈   '.padEnd(200, '啊'), { source: 'baidu' });
  assert.ok(sniffImageType(out.buffer), '规整后仍应能搜到图');
});

// ------------------------------------------------------------ 下载安全性

await test('下载时会按文件头复核类型：HTML 页面不被当成图片', async () => {
  // 构造一个代理：让 fetch 返回 HTML，验证 downloadImage 拒绝
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('image.baidu.com/search/acjson')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ thumbURL: 'https://example.invalid/notimage.png' }] }),
        json: async () => ({}),
      };
    }
    // 图片下载请求 → 返回 HTML 伪装
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html' : null) },
      body: null,
      arrayBuffer: async () => Buffer.from('<!DOCTYPE html><html><body>login</body></html>', 'ascii'),
      text: async () => '<html></html>',
    };
  };
  try {
    await assert.rejects(() => fetchMeme('测试', { source: 'baidu' }), (e) => e instanceof ImageError);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('真实网络：把一张真实图片转成 data URL（看图通路）', async () => {
  const { fetchImageAsDataUrl } = await import(toUrl(P('src/image.mjs')).href);
  // 先真实搜一张，再把它转 data URL（模拟用户发来图片的处理链路）
  const meme = await fetchMeme('猫 表情包', { source: 'baidu' });
  const out = await fetchImageAsDataUrl(meme.sourceUrl, { maxBytes: 8 * 1024 * 1024 });
  assert.ok(out.dataUrl.startsWith('data:image/'), `应当是 data URL，实际：${out.dataUrl.slice(0, 30)}`);
  assert.equal(out.contentType, meme.contentType);
  const base64 = out.dataUrl.split(';base64,')[1];
  assert.ok(Buffer.from(base64, 'base64').length > 2048, '还原后的字节数应当够大');
  console.log(`        → ${out.contentType}，data URL ${(out.dataUrl.length / 1024).toFixed(0)}KB`);
});

await test('fetchImageAsDataUrl 拒绝非 http 地址与非法内容', async () => {
  const { fetchImageAsDataUrl } = await import(toUrl(P('src/image.mjs')).href);
  await assert.rejects(() => fetchImageAsDataUrl(''), (e) => e.kind === 'bad-input');
  await assert.rejects(() => fetchImageAsDataUrl('file:///etc/passwd'), (e) => e.kind === 'bad-input');

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    body: null,
    arrayBuffer: async () => Buffer.from('<!DOCTYPE html><html>', 'ascii'),
  });
  try {
    await assert.rejects(() => fetchImageAsDataUrl('https://example.invalid/x.png'), (e) => e.kind !== 'bad-input');
  } finally {
    globalThis.fetch = realFetch;
  }
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\n图片模块自测失败' : '\n图片模块自测全部通过');
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();