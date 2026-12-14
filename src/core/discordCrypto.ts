import nacl from 'tweetnacl';

/**
 * Verifies Discord's Ed25519 request signature for serverless HTTP Interactions.
 */
export function verifyDiscordSignature(params: {
  rawBody: string | Buffer;
  signatureHex: string | undefined;
  timestamp: string | undefined;
  publicKeyHex: string | undefined;
}): boolean {
  const { rawBody, signatureHex, timestamp, publicKeyHex } = params;
  if (!signatureHex || !timestamp || !publicKeyHex) return false;

  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex)) return false;
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) return false;

  try {
    const messageBytes = Buffer.concat([
      Buffer.from(timestamp, 'utf8'),
      Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'),
    ]);
    const signatureBytes = Buffer.from(signatureHex, 'hex');
    const publicKeyBytes = Buffer.from(publicKeyHex, 'hex');

    return nacl.sign.detached.verify(
      new Uint8Array(messageBytes),
      new Uint8Array(signatureBytes),
      new Uint8Array(publicKeyBytes)
    );
  } catch {
    return false;
  }
}

export const DISCORD_INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5,
} as const;

export const DISCORD_RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  MODAL: 9,
} as const;

export const DISCORD_MESSAGE_FLAG_EPHEMERAL = 64;
