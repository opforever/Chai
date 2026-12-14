import 'dotenv/config';
import { startDiscordGateway } from '../src/server/gatewayWorker.js';

async function main() {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const forwardUrl = process.env.VERCEL_MESSAGE_EVENT_URL;
  const relaySecret = process.env.GATEWAY_RELAY_SECRET;

  if (!botToken) {
    console.error('Missing DISCORD_BOT_TOKEN.');
    process.exit(1);
  }

  const client = await startDiscordGateway({
    botToken,
    forwardToVercelUrl: forwardUrl,
    relaySecret,
  });

  if (!client) {
    console.error('Failed to connect to Discord Gateway.');
    process.exit(1);
  }

  console.log(
    forwardUrl
      ? `Gateway relay active -> forwarding MESSAGE_CREATE events to ${forwardUrl}`
      : 'Gateway active -> handling MESSAGE_CREATE events directly.'
  );
}

main().catch((err) => {
  console.error('Gateway worker crashed:', err);
  process.exit(1);
});
