/**
 * 原子文件写入工具：先写临时文件再 rename 覆盖目标，
 * 避免 Windows 突然断电、进程被强杀或磁盘抖动时留下空文件/半截 JSON。
 */
import fs from 'node:fs';
import path from 'node:path';

export function writeJsonAtomic(filePath, data, spaces = 2) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, spaces), 'utf8');
  fs.renameSync(tmp, filePath);
}
