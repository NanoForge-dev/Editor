/**
 * A command no longer matches the state it left (an edit made in between): what a grouped step
 * already ran was reverted, and the history of the context is cleared.
 */
export class InvalidCommandError extends Error {
  constructor(readonly command: string) {
    super(`${command} changed since: not undone`);
    this.name = 'InvalidCommandError';
  }
}
