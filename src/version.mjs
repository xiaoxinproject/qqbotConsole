/**
 * 版本号。
 *
 * 约定：本项目用「两位式」版本号（1.0、1.1、1.2 …），每次改造 +0.1，
 * 修 bug 用三位（1.1.1）。npm 的 version 字段必须是合法 semver（三段），
 * 所以 package.json 存三段形式（如 1.1.0），界面展示时只取前两段。
 *
 * package.json 是唯一真相源 —— 升级时只改那一处。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function readPkgVersion() {
  try {
    const raw = fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8');
    return String(JSON.parse(raw).version ?? '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** 完整版本（semver 三段，如 1.0.0） */
export const APP_VERSION_FULL = readPkgVersion();

/** 展示用版本（两位式，如 1.0） */
export const APP_VERSION = APP_VERSION_FULL.split('.').slice(0, 2).join('.');