import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'zagi-plugin.json'), 'utf8'));
const distDir = path.join(root, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const outZip = path.join(distDir, `zagi-call-transcriber-${pkg.version}.zip`);
if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

execFileSync('zip', ['-r', outZip, 'zagi-plugin.json', 'package.json', 'icon.svg', 'README.md', 'backend', 'ui', 'bin'], {
  cwd: root,
  stdio: 'inherit',
});
console.log(`Packed: ${outZip}`);
