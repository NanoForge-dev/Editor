import { z } from 'zod';

import type { Logger } from '@nanoforge-dev/editor-kernel';
import { TemplateName } from '@nanoforge-dev/editor-protocol';

import type { EditorEnv } from '../env/editor-env.type';
import type { CliService } from '../process/cli-service';

/** How long the manifest may take to arrive: the New project dialog waits for it. */
const FETCH_TIMEOUT_MS = 5_000;
/** How long a read manifest (or its absence) is kept. */
const CACHE_MS = 5 * 60_000;

/** The root `nanoforge.manifest.json` of a template repository (CLI `nf new -t`). */
const TemplateManifest = z.object({
  type: z.literal('template'),
  templates: z.array(z.object({ name: TemplateName, path: z.string().min(1) })),
});

export type TemplateList = { templates: { name: string }[] } | null;

/**
 * The templates of `TEMPLATES_REPO`, read from its manifest on GitHub, and offered only when the
 * NanoForge CLI can render them (`nf new --template`, asked once per server).
 */
export class TemplateCatalog {
  private _cached: { list: Promise<TemplateList>; until: number } | undefined;
  private _cliSupport: Promise<boolean> | undefined;

  constructor(
    private readonly _env: EditorEnv,
    private readonly _cli: CliService,
    private readonly _logger: Logger,
    private readonly _fetch: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly _now: () => number = Date.now,
  ) {}

  /** Null when there are none to offer: no manifest, a malformed one, or a CLI without `-t`. */
  list(): Promise<TemplateList> {
    if (!this._cached || this._now() >= this._cached.until)
      this._cached = { list: this._read(), until: this._now() + CACHE_MS };
    return this._cached.list;
  }

  /** Whether `nf new` takes `--template`: older CLIs refuse the option. Asked again after a failure. */
  cliSupportsTemplates(): Promise<boolean> {
    this._cliSupport ??= this._cli
      .run(['new', '--help'], { cwd: this._env.fsRoot, silent: true })
      .done.then((result) => {
        if (result.exitCode !== 0) throw new Error(`nf new --help exited with ${result.exitCode}`);
        return result.stdout.includes('--template');
      })
      .catch((error: unknown) => {
        this._cliSupport = undefined;
        this._logger.warn('Could not ask the NanoForge CLI whether it has templates', error);
        return false;
      });
    return this._cliSupport;
  }

  private async _read(): Promise<TemplateList> {
    const url = `https://raw.githubusercontent.com/${this._env.templatesRepo}/HEAD/nanoforge.manifest.json`;
    try {
      const [response, supported] = await Promise.all([
        this._fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
        this.cliSupportsTemplates(),
      ]);
      if (!supported || !response.ok) return null;
      const manifest = TemplateManifest.safeParse(await response.json());
      if (!manifest.success) {
        this._logger.warn(`${this._env.templatesRepo} has no valid template manifest`);
        return null;
      }
      return { templates: manifest.data.templates.map(({ name }) => ({ name })) };
    } catch (error) {
      this._logger.warn(`Could not read the templates of ${this._env.templatesRepo}`, error);
      return null;
    }
  }
}
