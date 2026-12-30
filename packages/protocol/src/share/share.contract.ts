import { z } from 'zod';

import { defineContract } from '@nanoforge-dev/editor-rpc';

/**
 * Sharing a local editor on the LAN (ADR 0008): the host shares projects, guests join them with
 * the link. Host only; a hosted editor refuses it.
 */
export const ShareContract = defineContract('share', {
  methods: {
    /**
     * Shares an open project: the first share opens the editor on the LAN with a new guest token.
     * Resolves with the link guests open.
     */
    start: { input: z.object({ project: z.string() }), output: z.object({ link: z.string() }) },
    /** Ends the share: the guest token changes and the guests' connections close. */
    stop: { input: z.null(), output: z.null() },
  },
});
