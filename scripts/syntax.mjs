import { stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const python = [];
let count = 0;
for (const root of [
  'agents',
  'bin',
  'connectors',
  'core',
  'deck',
  'routines',
  'scripts',
  'supervisor',
  'tests',
  'triggers',
]) {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    if (/\.(m?js|ts)$/.test(file)) {
      if (file.endsWith('.ts')) {
        const input = stripTypeScriptTypes(readFileSync(file, 'utf8'), { sourceUrl: file });
        execFileSync(process.execPath, ['--check', '--input-type=module'], {
          input,
          stdio: ['pipe', 'inherit', 'inherit'],
        });
      } else execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
      count++;
    }
    if (file.endsWith('.py')) python.push(file);
  }
}
execFileSync(
  'python3',
  [
    '-c',
    'import pathlib, sys\nfor name in sys.argv[1:]: compile(pathlib.Path(name).read_bytes(), name, "exec")',
    ...python,
  ],
  { stdio: 'inherit' },
);
console.log('Syntax checked', count, 'JS/TS and', python.length, 'Python files');
