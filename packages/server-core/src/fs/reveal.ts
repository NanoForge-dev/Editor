import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** The command that shows an entry in the file manager of `platform`. */
export const revealCommand = (
  absolute: string,
  directory: boolean,
  platform: NodeJS.Platform = process.platform,
): [string, string[]] =>
  platform === 'darwin'
    ? /** Always `-R`: `open` on a folder named `x.app` launches the bundle in it. */
      ['open', ['-R', absolute]]
    : platform === 'win32'
      ? ['explorer', directory ? [absolute] : [`/select,${absolute}`]]
      : ['xdg-open', [directory ? absolute : dirname(absolute)]];

/** Opens the OS file manager on an entry (its folder for files; selected where supported). */
export const revealInFileManager = async (absolute: string): Promise<void> => {
  const [command, args] = revealCommand(absolute, (await stat(absolute)).isDirectory());
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
};
