import { describe, expect, it } from 'vitest';

import { ProjectsContract } from '../../src/project/project.contract';

describe('the template of a new project', () => {
  const { input } = ProjectsContract.methods.create;
  const accepts = (template: string) =>
    input.safeParse({ name: 'game', language: 'ts', template }).success;

  it.each(['2d-basic', 'org/repo', 'org/repo/2d-basic', 'org/.github'])('may be %j', (template) =>
    expect(accepts(template)).toBe(true),
  );

  /** The CLI gets it as an argument, and makes a URL or a path of it. */
  it.each([
    '',
    '..',
    'org/..',
    'org/../other',
    'org/',
    'org//template',
    'org/repo/a/b',
    'org/re po',
    'https://example.com/x',
  ])('may not be %j', (template) => expect(accepts(template)).toBe(false));
});
