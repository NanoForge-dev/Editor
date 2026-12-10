import { z } from 'zod';

/**
 * zod probes `new Function` when it builds its first object schema: a hosted editor's policy has
 * no `'unsafe-eval'`, so the browser reports the probe as a violation even though zod catches it.
 * This hook must run before any `z.object()`, module-level schemas included.
 */
z.config({ jitless: true });
