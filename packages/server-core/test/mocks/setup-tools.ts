import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A stand-in for `nf new`, in `dir`: it writes a small project at `--path` (with a link and a
 * `.git` folder, which a copy must leave out) and logs each run's options to `nf-new.log` (one
 * JSON line). Switches, files of `dir`:
 *  - `old-cli`: `--help` does not name `--template`, which is then an unknown option;
 *  - `nf-fails`: it fails, printing a server path;
 *  - `nf-slow`: it waits a minute before writing anything.
 */
const FAKE_NF = (dir: string) => `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const old = existsSync(${JSON.stringify(join(dir, 'old-cli'))});
if (args[0] !== 'new') process.exit(1);
if (!args.includes('--help') && existsSync(${JSON.stringify(join(dir, 'nf-fails'))})) {
  console.error('Error at /srv/secret/path\\nerror: the schematic failed');
  process.exit(1);
}
if (!args.includes('--help') && existsSync(${JSON.stringify(join(dir, 'nf-slow'))})) {
  setTimeout(() => process.exit(0), 60_000);
  return;
}
if (args.includes('--help')) {
  console.log('Usage: nf new [options]\\n  --name <name>' + (old ? '' : '\\n  -t, --template <template>'));
  process.exit(0);
}
const value = (name) => args[args.indexOf(name) + 1];
const template = args.find((arg) => arg.startsWith('--template='));
if (template && old) {
  console.error("error: unknown option '" + template + "'");
  process.exit(1);
}
const options = {
  cwd: process.cwd(),
  name: value('--name'),
  path: value('--path'),
  language: value('--language'),
  packageManager: value('--package-manager'),
  strict: args.includes('--strict') ? true : args.includes('--no-strict') ? false : undefined,
  server: args.includes('--server') ? true : args.includes('--no-server') ? false : undefined,
  template: template && template.slice('--template='.length),
  git: !args.includes('--no-git'),
  install: !args.includes('--skip-install'),
};
appendFileSync(${JSON.stringify(join(dir, 'nf-new.log'))}, JSON.stringify(options) + '\\n');
const root = join(process.cwd(), options.path);
mkdirSync(join(root, 'src'), { recursive: true });
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: options.name }));
writeFileSync(join(root, 'nanoforge.config.ts'), 'export default { type: "client" };\\n');
writeFileSync(join(root, 'src/main.' + options.language), 'export const main = async () => {};\\n');
mkdirSync(join(root, 'src/.git'), { recursive: true });
writeFileSync(join(root, 'src/.git/config'), '[core]\\n');
symlinkSync('/etc/passwd', join(root, 'passwd'));
`;

export type NfRun = {
  cwd: string;
  name: string;
  path: string;
  language: string;
  packageManager: string;
  strict?: boolean;
  server?: boolean;
  template?: string;
  git: boolean;
  install: boolean;
};

/** Writes the fake `nf` in `dir`; returns its path. */
export const writeFakeNf = (dir: string): string => {
  const file = join(dir, 'nf.cjs');
  writeFileSync(file, FAKE_NF(dir));
  chmodSync(file, 0o755);
  return file;
};

/** The runs of the fake `nf new` in `dir`. */
export const nfRuns = (dir: string): NfRun[] => {
  const log = join(dir, 'nf-new.log');
  return existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as NfRun)
    : [];
};

/**
 * A git wrapper, in `dir`: it runs the real git with `url` served by the local `remote`, and
 * logs each call's arguments and `GIT_CONFIG_*` settings to `git.log`. A push fails while
 * `dir/push-fails` exists.
 */
export const writeFakeGit = (dir: string, url: string, remote: string): string => {
  const file = join(dir, 'git.sh');
  const log = join(dir, 'git.log');
  writeFileSync(
    file,
    `#!/bin/sh
{ printf 'ARGS %s\\n' "$*"; env | grep -E '^GIT_CONFIG_(KEY|VALUE)_' | sort; } >> '${log}'
if [ "$1" = push ] && [ -f '${join(dir, 'push-fails')}' ]; then
  echo 'fatal: unable to access the remote' >&2
  exit 128
fi
exec git -c 'url.${remote}.insteadOf=${url}' "$@"
`,
  );
  chmodSync(file, 0o755);
  return file;
};

/** The git calls the wrapper of `dir` logged: arguments and the settings passed in the environment. */
export const gitCalls = (dir: string): { args: string; env: string[] }[] => {
  const log = join(dir, 'git.log');
  if (!existsSync(log)) return [];
  const calls: { args: string; env: string[] }[] = [];
  for (const line of readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
    if (line.startsWith('ARGS ')) calls.push({ args: line.slice(5), env: [] });
    else calls.at(-1)?.env.push(line);
  }
  return calls;
};
