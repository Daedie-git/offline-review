import * as crypto from 'crypto';

/** A fresh CSP nonce for one webview document. */
export function getNonce(): string {
    return crypto.randomBytes(16).toString('base64');
}
