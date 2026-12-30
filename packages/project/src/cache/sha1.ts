import { digestHex } from '@nanoforge-dev/editor-kernel';

/** sha1 of bytes as hex, like the server's. */
export const sha1Hex = (bytes: Uint8Array): Promise<string> => digestHex('SHA-1', bytes);
