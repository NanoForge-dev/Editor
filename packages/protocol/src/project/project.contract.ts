import { z } from 'zod';

import { defineContract } from '@nanoforge-dev/editor-rpc';

import { ProjectId, ProjectModel, ProjectRef, RecentProject } from './project.schema';

/** An opened project. `trusted`: its code may run; otherwise it is open in restricted mode. */
const OpenedProject = z.object({ id: ProjectId, name: z.string(), trusted: z.boolean() });

/** A part of a template reference: a GitHub name, never `.` nor `..`. */
const TEMPLATE_PART = /^(?!\.{1,2}$)[\w.-]+$/;

/** A template of the editor's templates repository (`TEMPLATES_REPO`), by name. */
export const TemplateName = z.string().max(100).regex(TEMPLATE_PART, 'letters, digits, ., _ and -');

/** Any template repository: `org/repo` (its `default` template) or `org/repo/template`. */
const TemplateRef = z
  .string()
  .max(300)
  .refine((ref) => {
    const parts = ref.split('/');
    return (
      parts.length >= 2 && parts.length <= 3 && parts.every((part) => TEMPLATE_PART.test(part))
    );
  }, 'org/repo or org/repo/template');

const ProjectLanguage = z.enum(['ts', 'js']);

export const ProjectsContract = defineContract('projects', {
  methods: {
    open: {
      input: ProjectRef,
      output: OpenedProject,
    },
    /**
     * Local editors: checks that a folder could be opened, without opening it or running its
     * code. Throws as `open` does: FORBIDDEN (hosted editor, outside the root folder), NOT_FOUND.
     */
    locate: { input: z.object({ path: z.string() }), output: z.null() },
    recent: { input: z.null(), output: z.array(RecentProject) },
    forget: { input: z.object({ id: ProjectId }), output: z.null() },
    /**
     * Trusts a local project's folder: its code may run (config, plugins, builds, games…). The
     * project closes on the server: open it again.
     */
    trust: { input: z.object({ id: ProjectId }), output: z.null() },
    /** Whether an open project's code may run (see `trust`). */
    isTrusted: { input: z.object({ id: ProjectId }), output: z.boolean() },
    model: { input: z.object({ id: ProjectId }), output: ProjectModel },
    /**
     * Local editors: installs the project's dependencies with its package manager, found from
     * its lockfile. `manager` is null when no lockfile says which one to run; the output goes
     * to the project's console as a task.
     */
    install: {
      input: z.object({ id: ProjectId }),
      output: z.object({ manager: z.string().nullable(), ok: z.boolean() }),
    },
    /**
     * Offline editors: runs `nf new` under the projects root, then opens the project. With a
     * `template`, `nf new -t` renders it (TypeScript, strict): a name is a template of
     * `templates`, anything with a slash a custom one (`org/repo[/template]`), whose code runs
     * here when it is rendered. A project made from a custom template opens in restricted mode;
     * the others are trusted.
     */
    create: {
      input: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'lowercase letters, digits and dashes'),
        language: ProjectLanguage.default('ts'),
        /** Multiplayer: adds a server app. */
        server: z.boolean().default(false),
        /** Strict TypeScript. */
        strict: z.boolean().default(true),
        install: z.boolean().default(true),
        /** Installs the dependencies and runs the project's scripts. */
        packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).default('npm'),
        template: z.union([TemplateName, TemplateRef]).optional(),
      }),
      output: OpenedProject,
    },
    /**
     * The templates of the editor's templates repository (`TEMPLATES_REPO`). Null when there are
     * none to offer: the repository or its manifest can't be read, or the NanoForge CLI has no
     * `nf new --template`.
     */
    templates: {
      input: z.null(),
      output: z.object({ templates: z.array(z.object({ name: TemplateName })) }).nullable(),
    },
    /**
     * Hosted editors: whether an open project's repository must be set up first (`initialize`):
     * it has never been pushed (no commit, or a first commit whose push failed: `pushOnly`).
     */
    setupState: {
      input: z.object({ id: ProjectId }),
      output: z.object({ needed: z.boolean(), pushOnly: z.boolean() }),
    },
    /**
     * Hosted editors: sets up a project whose repository was never pushed (`setupState`). Runs
     * `nf new` (blank, or a template of `templates`), commits the files and pushes that first
     * commit to the project's repository, never forced. A first commit whose push failed is only
     * pushed again (the choice is then ignored). CONFLICT once the project is set up, or when its
     * repository got commits meanwhile: the project is then opened again with them.
     */
    initialize: {
      input: z.discriminatedUnion('kind', [
        z.object({
          id: ProjectId,
          kind: z.literal('blank'),
          language: ProjectLanguage,
          /** Multiplayer: adds a server app. */
          server: z.boolean(),
          strict: z.boolean(),
        }),
        z.object({ id: ProjectId, kind: z.literal('template'), template: TemplateName }),
      ]),
      output: OpenedProject,
    },
    /**
     * Local editors: the tutorial's project, made with `nf new` and the tutorial's own files
     * (a moving ball, a mistake to fix, the editor library), then opened. An existing folder of
     * that name is opened as it is when it is the tutorial's project, refused (CONFLICT)
     * otherwise.
     */
    createTutorial: {
      input: z.object({
        name: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'lowercase letters, digits and dashes')
          .default('my-first-game'),
        install: z.boolean().default(true),
      }),
      output: OpenedProject,
    },
    /** Online editors: projects of the signed-in account. */
    gateways: {
      input: z.null(),
      output: z.array(
        z.object({ gatewayId: z.string(), name: z.string(), description: z.string() }),
      ),
    },
  },
  streams: {
    /** The project model, re-sent whenever discovery re-runs. */
    model: { params: z.object({ id: ProjectId }), event: ProjectModel, coalesce: true },
  },
});
