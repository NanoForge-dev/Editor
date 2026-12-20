import { z } from 'zod';

import { defineContract } from '@nanoforge-dev/editor-rpc';

import { DisplayName, SessionInfo, User } from './session.schema';

export const SessionContract = defineContract('session', {
  methods: {
    info: { input: z.null(), output: SessionInfo, public: true },
    /** A guest joins a shared local editor under a display name (again to change it). */
    join: { input: z.object({ name: DisplayName }), output: User, public: true },
  },
});
