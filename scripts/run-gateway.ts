import 'dotenv/config';
import http from 'node:http';
import { getGatewayStatus } from '../src/server/gatewayState.js';
import { startDiscordGateway } from '../src/server/gatewayWorker.js';

async function main() {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const forwardUrl = process.env.VERCEL_MESSAGE_EVENT_URL;
  const relaySecret = process.env.GATEWAY_RELAY_SECRET;

  if (!botToken) {
    console.error('Missing DISCORD_BOT_TOKEN.');
    process.exit(1);
  }

  // Bind a lightweight health server when PaaS hosts (Render/Koyeb/Fly) inject PORT
  const port = Number(process.env.PORT || 0);
  if (port > 0) {
    const healthServer = http.createServer((_req, res) => {
      const status = getGatewayStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          mode: forwardUrl ? 'vercel-relay' : 'standalone',
          gateway: status,
        })
      );
    });
    healthServer.listen(port, '0.0.0.0', () => {
      console.log(`[HarborCord Gateway] Health server listening on :${port}`);
    });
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
