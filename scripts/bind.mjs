#!/usr/bin/env node
/**
 * 命令行扫码绑定：在不启动控制台的情况下，直接扫码并把凭据写入 data/config.json。
 *
 * 用法：npm run bind
 * 说明：如果只想用 GUI，可以直接 npm start，然后在「概览 → 扫码绑定」里扫。
 */
import { qrConnect } from '@tencent-connect/qqbot-connector';
import { store } from '../src/store.mjs';
import { DATA_DIR, maskSecret } from '../src/config.mjs';

console.log('正在向 QQ 平台申请绑定二维码…\n');

try {
  const [{ appId, appSecret }] = await qrConnect({ source: store.getConfig().source });

  store.updateConfig({ bot: { appId, appSecret } });
  store.flush();

  console.log('\n绑定成功！');
  console.log(`  AppID      : ${appId}`);
  console.log(`  AppSecret  : ${maskSecret(appSecret)}（已写入本地配置，此处仅显示掩码）`);
  console.log(`  配置文件   : ${DATA_DIR}\\config.json`);
  console.log('\n接下来运行 npm start 启动控制台。');
} catch (err) {
  const message = err?.message ?? String(err);
  console.error(`\n绑定失败：${message}`);
  if (message === '已取消') {
    console.error('（也可以运行 npm start，在控制台页面里重新扫码）');
  }
  process.exit(1);
}