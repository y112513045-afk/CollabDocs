#!/usr/bin/env node
// 一键备份：复制数据库与运行数据到 backend/backups/<时间戳>/
// 用法：npm run backup（或 node scripts/backup.js）
const fs = require('fs');
const path = require('path');
const src = path.resolve(__dirname, '..');
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const dir = path.join(src, 'backups', stamp);
fs.mkdirSync(dir, { recursive: true });

function copyTree(from, to) {
  if (!fs.existsSync(from)) return 0;
  const st = fs.statSync(from);
  let n = 0;
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from)) {
      try { n += copyTree(path.join(from, e), path.join(to, e)); }
      catch (e2) { console.warn('跳过（占用）:', path.join(from, e), e2.code || e2.message); }
    }
  } else {
    fs.copyFileSync(from, to);
    n = 1;
  }
  return n;
}

let total = 0;
total += copyTree(path.join(src, 'prisma', 'dev.db'), path.join(dir, 'dev.db'));
total += copyTree(path.join(src, 'data'), path.join(dir, 'data'));
if (!total) console.warn('警告：未找到可备份的数据文件');
console.log('备份完成：' + dir + '（' + total + ' 个文件）');
