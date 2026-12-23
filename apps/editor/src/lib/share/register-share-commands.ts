import {
  type Container,
  CoreServices,
  type Disposable,
  DisposableStore,
} from '@nanoforge-dev/editor-kernel';
import { ProjectServiceToken } from '@nanoforge-dev/editor-project';
import { ShareContract } from '@nanoforge-dev/editor-protocol';
import { RpcClientToken } from '@nanoforge-dev/editor-rpc';
import {
  MENU_ITEMS,
  MenuItemSchema,
  NotificationServiceToken,
  notifyError,
} from '@nanoforge-dev/editor-ui';

/**
 * _File › Share this project on the LAN…_ and _Stop sharing_ (ADR 0008), for the host of a local
 * editor. The share warns before it shows the link: guests run the project's code on this
 * computer, and the link travels in clear on the LAN.
 */
export const registerShareCommands = (services: Container): Disposable => {
  const store = new DisposableStore();
  const commands = services.get(CoreServices.Commands);
  const extensions = services.get(CoreServices.Extensions);
  const projects = services.get(ProjectServiceToken);
  const share = () => services.get(RpcClientToken).api(ShareContract);
  const notifications = () => services.tryGet(NotificationServiceToken);

  const stop = async () => {
    try {
      await share().stop(null);
      notifications()?.notify('info', 'The editor is not shared anymore', {
        detail: 'Guests were disconnected. Sharing again makes a new link.',
      });
    } catch (error) {
      notifyError(notifications(), 'Could not stop sharing', error);
    }
  };

  const start = async (id: string) => {
    try {
      const { link } = await share().start({ project: id });
      notifications()?.notify('success', `Shared on the LAN: ${link}`, {
        detail: 'Guests open this link and pick a name. Stop sharing to disconnect them.',
        timeout: 0,
        actions: [
          {
            title: 'Copy link',
            run: () =>
              navigator.clipboard.writeText(link).then(
                () => void notifications()?.notify('info', 'Link copied'),
                (error: unknown) => notifyError(notifications(), 'Could not copy the link', error),
              ),
          },
          { title: 'Stop sharing', run: stop },
        ],
      });
    } catch (error) {
      notifyError(notifications(), 'Could not share the project', error);
    }
  };

  store.add(
    commands.register({
      id: 'share.start',
      title: 'Share this project on the LAN…',
      category: 'File',
      handler: () => {
        const project = projects.current.get();
        if (!project) {
          notifications()?.notify('info', 'Open a project to share it');
          return;
        }
        notifications()?.notify('warning', `Share ${project.model.get().name} on the LAN?`, {
          detail:
            'Anyone with the link can edit this project and run its code on this computer (Play, installs). The link travels in clear on the LAN: anyone listening there can use it too.',
          timeout: 0,
          actions: [
            { title: 'Share', run: () => start(project.id) },
            { title: 'Cancel', run: () => undefined },
          ],
        });
      },
    }),
  );
  store.add(
    commands.register({ id: 'share.stop', title: 'Stop sharing', category: 'File', handler: stop }),
  );
  for (const item of [
    { menu: 'file', command: 'share.start', group: 'share' },
    { menu: 'file', command: 'share.stop', group: 'share' },
  ])
    store.add(extensions.contribute(MENU_ITEMS, MenuItemSchema.parse(item), { owner: 'core' }));
  return store;
};
