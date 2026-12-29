import { cp, lstat, mkdir, rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import type { Logger } from '@nanoforge-dev/editor-kernel';
import type { User } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { ApiClient } from '../api/api-client';
import type { EditorEnv } from '../env/editor-env.type';
import type { GitService } from '../git/git-service';
import type { CliService } from '../process/cli-service';
import { assertSameUser } from '../session/auth';
import type { Session } from '../session/session-store';
import { type NewProjectOptions, newProject, projectSlug } from './new-project';
import type { OpenProject, ProjectRegistry } from './project-registry';
import type { TemplateCatalog } from './template-catalog';

/** What a hosted project is set up with: `nf new`'s questions, or a template of the catalog. */
export type SetupChoice =
  | { kind: 'blank'; language: 'ts' | 'js'; server: boolean; strict: boolean }
  | { kind: 'template'; template: string };

const FIRST_COMMIT = 'chore: set up the project with nf new';
/** The author's email when the account has none: git needs one, and a hosted editor has no identity. */
const NO_REPLY = 'noreply@nanoforge.eu';
/** How long `nf new` may run: a template is downloaded from GitHub. */
const NF_NEW_TIMEOUT_MS = 5 * 60_000;

/** `needed`: the repository was never pushed. `pushOnly`: its first commit is made, only its push is left. */
export interface SetupState {
  needed: boolean;
  pushOnly: boolean;
}

/**
 * Sets up a hosted project whose repository was never pushed (the Project Dashboard creates it
 * empty): `nf new`, a first commit, and its push. The editor's only git write in a hosted
 * editor: one first commit, pushed with a fresh token, never forced (ADR 0009).
 */
export class ProjectSetup {
  /** Setups running, by project: a second call waits for the first. */
  private readonly _running = new Map<string, Promise<void>>();

  constructor(
    private readonly _env: EditorEnv,
    private readonly _git: GitService,
    private readonly _cli: CliService,
    private readonly _api: ApiClient,
    private readonly _templates: TemplateCatalog,
    private readonly _projects: ProjectRegistry,
    private readonly _logger: Logger,
  ) {}

  /**
   * Whether a hosted project's clone was never pushed (no commit, or one with no upstream), from
   * the clone alone: `initialize` asks the remote, and opening the project again follows it.
   */
  async state(project: OpenProject): Promise<SetupState> {
    const none = { needed: false, pushOnly: false };
    if (this._env.mode !== 'ONLINE' || !('gatewayId' in project.ref)) return none;
    const clone = this._clone(project);
    if (!this._git.isRepository(clone)) return none;
    const commits = await this._git.hasCommits(clone);
    if (commits && (await this._git.hasUpstream(clone))) return none;
    return { needed: true, pushOnly: commits };
  }

  /** Sets the project up (see the class). CONFLICT when it already is. */
  initialize(session: Session, project: OpenProject, choice: SetupChoice): Promise<void> {
    if (this._env.mode !== 'ONLINE')
      return Promise.reject(new RpcError('FORBIDDEN', 'Projects are set up in hosted editors'));
    let running = this._running.get(project.id);
    if (!running) {
      running = this._run(session, project, choice).finally(() => this._running.delete(project.id));
      this._running.set(project.id, running);
    }
    return running;
  }

  private async _run(session: Session, project: OpenProject, choice: SetupChoice): Promise<void> {
    const { user } = session;
    if (!('gatewayId' in project.ref) || !user)
      throw new RpcError('FORBIDDEN', 'Only projects of your NanoForge account are set up here');
    const { gatewayId } = project.ref;
    const state = await this.state(project);
    if (!state.needed) throw new RpcError('CONFLICT', `${project.name} is already set up`);
    const clone = this._clone(project);
    /**
     * Commits pushed meanwhile (another computer, the website): the repository's own history wins.
     * The project opens again, which clones it again; a first commit made here is kept aside. A
     * clone still waiting for its setup then means those commits are on another branch than the
     * repository's default one, which a new clone does not check out.
     */
    if (await this._git.remoteHasCommits(clone, await this._auth(session, user, gatewayId))) {
      assertSameUser(session, user.id);
      this._projects.close(project.id);
      const reopened = await this._projects.open(session, project.ref);
      if ((await this.state(reopened)).needed)
        throw new RpcError(
          'PRECONDITION_FAILED',
          "This project's repository has commits on another branch than its default one: set its default branch on GitHub, then open the project again",
        );
      throw new RpcError(
        'CONFLICT',
        "This project's repository already has commits: open the project to see them",
      );
    }
    /** A first commit whose push failed is only pushed again. */
    if (!state.pushOnly) {
      await this._generate(project, choice, () => assertSameUser(session, user.id));
      assertSameUser(session, user.id);
      await this._git.firstCommit(clone, FIRST_COMMIT, author(user));
    }
    /** Never forced: a repository that got commits since rejects it, and the next call follows them. */
    await this._git.push(clone, await this._auth(session, user, gatewayId));
    await project.rediscover();
  }

  /** The remote and a token asked of the API now, as `user`: the one of the clone may have expired. */
  private async _auth(session: Session, user: User, gatewayId: string) {
    assertSameUser(session, user.id);
    const gateway = await this._api.gatewayProject(session, gatewayId);
    return { url: gateway.gatewayProjectRegistryUrl, token: gateway.token };
  }

  /**
   * Runs `nf new` in a folder of its own, out of the clone (never `cwd` inside it: the clone may
   * hold an `nf` of its own), then copies what it wrote into the project. Links are left out,
   * and files already there are kept. `check` may refuse before anything is copied: files left
   * there would mix with those of the next setup.
   */
  private async _generate(
    project: OpenProject,
    choice: SetupChoice,
    check: () => void,
  ): Promise<void> {
    if (choice.kind === 'template') {
      const list = await this._templates.list();
      if (!list?.templates.some((template) => template.name === choice.template))
        throw new RpcError('NOT_FOUND', `No template named ${choice.template}`);
    }
    const temp = join(this._env.fsRoot, '.nf-init', project.id);
    await rm(temp, { recursive: true, force: true });
    await mkdir(dirname(temp), { recursive: true });
    try {
      await this._newProject({
        name: projectSlug(project.location),
        path: relative(this._env.fsRoot, temp),
        install: false,
        packageManager: 'npm',
        ...(choice.kind === 'blank'
          ? { language: choice.language, server: choice.server, strict: choice.strict }
          : {
              language: 'ts',
              strict: true,
              server: false,
              template: `${this._env.templatesRepo}/${choice.template}`,
            }),
      });
      check();
      await mkdir(project.root, { recursive: true });
      await cp(temp, project.root, {
        recursive: true,
        force: false,
        filter: async (source) =>
          !relative(temp, source).split(sep).includes('.git') &&
          !(await lstat(source)).isSymbolicLink(),
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  /** `nf new`, stopped after a while; its output goes to the server's log, not to the user. */
  private async _newProject(options: NewProjectOptions): Promise<void> {
    try {
      await newProject(
        this._cli,
        this._env.fsRoot,
        options,
        AbortSignal.timeout(NF_NEW_TIMEOUT_MS),
      );
    } catch (error) {
      if (!(error instanceof RpcError) || !error.data) throw error;
      const { output } = error.data as { output?: string };
      this._logger.warn(`nf new failed for ${options.name}:\n${output ?? ''}`);
      throw new RpcError(error.code, error.message);
    }
  }

  private _clone(project: OpenProject): string {
    return join(this._env.fsRoot, project.id);
  }
}

const author = (user: User) => ({ name: user.name, email: user.email || NO_REPLY });
