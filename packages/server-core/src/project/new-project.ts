import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { CliService } from '../process/cli-service';

export interface NewProjectOptions {
  /** The project's package name: lowercase letters, digits and dashes. */
  name: string;
  /** Where `nf new` writes it, relative to `cwd`. */
  path: string;
  language: 'ts' | 'js';
  server: boolean;
  install: boolean;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  /** Strict TypeScript. */
  strict: boolean;
  /** `org/repo[/template]`: `nf new -t` renders it (server and docker are only its variables). */
  template?: string;
}

/**
 * `nf new` in `cwd`, given every option: the server has no terminal to answer. `cwd` is never
 * inside a project: the CLI is looked for from there up (`CliService.resolveBinary`), and a
 * repository's own `node_modules/.bin/nf` must not run.
 */
export const newProject = async (
  cli: CliService,
  cwd: string,
  options: NewProjectOptions,
  /** Stops it (TIMEOUT). */
  signal?: AbortSignal,
): Promise<void> => {
  const run = cli.run(
    [
      'new',
      '--name',
      options.name,
      '--path',
      options.path,
      /** One argument: a ref may start with a dash. */
      ...(options.template ? [`--template=${options.template}`] : []),
      '--language',
      options.language,
      '--package-manager',
      options.packageManager,
      options.strict ? '--strict' : '--no-strict',
      options.server ? '--server' : '--no-server',
      '--no-git',
      '--no-docker',
      options.install ? '--no-skip-install' : '--skip-install',
    ],
    { cwd, ...(signal && { signal }) },
  );
  const result = await run.done.catch((error: unknown) => {
    if ((error as { name?: string }).name === 'AbortError')
      throw new RpcError('TIMEOUT', 'nf new took too long and was stopped');
    throw error;
  });
  if (result.exitCode === 0) return;
  const output = (result.stderr || result.stdout).slice(-2000);
  if (options.template && /unknown option '(?:-t|--template)['=]/.test(output))
    throw new RpcError(
      'PRECONDITION_FAILED',
      'Update the NanoForge CLI to use templates (npm install -g @nanoforge-dev/cli)',
      { output },
    );
  const reason = output
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  throw new RpcError('INTERNAL', `nf new failed${reason ? `: ${reason}` : ''}`, { output });
};

/** A package name for `nf new` from a project's display name (`My Game!` → `my-game`). */
export const projectSlug = (name: string): string =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '') || 'game';
