import 'dotenv/config';
import http from 'node:http';
import { getGatewayStatus } from '../src/server/gatewayState.js';
import { startDiscordGateway } from '../src/server/gatewayWorker.js';

async function main() {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const forwardUrl = process.env.VERCEL_MESSAGE_EVENT_URL;
  const relaySecret = process.env.GATEWAY_RELAY_SECRET;

  // Bind a lightweight health server when PaaS hosts (Render/Koyeb/Fly) inject PORT
  const port = Number(process.env.PORT || 0);
  if (port > 0) {
    const healthServer = http.createServer((_req, res) => {
      const status = getGatewayStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: status.connected,
          mode: forwardUrl ? 'vercel-relay' : 'standalone',
          gateway: status,
        })
      );
    });
    healthServer.listen(port, '0.0.0.0', () => {
      console.log(`[HarborCord Gateway] Health server listening on :${port}`);
    });
  }

  if (!botToken) {
    console.error('Missing DISCORD_BOT_TOKEN.');
    if (port === 0) process.exit(1);
    return;
  }

  const client = await startDiscordGateway({
    botToken,
    forwardToVercelUrl: forwardUrl,
    relaySecret,
  });

  if (!client) {
    const status = getGatewayStatus();
    console.error(
      `[HarborCord Gateway] Connection failed (${status.lastStage}): ${status.lastError}`
    );
    // Keep health server alive on PaaS so diagnostics stay visible without tight restart loops
    if (port === 0) process.exit(1);
    return;
  }

  console.log(
    forwardUrl
      ? `Gateway relay active -> forwarding MESSAGE_CREATE events to ${forwardUrl}`
      : 'Gateway active -> handling MESSAGE_CREATE events directly.'
  );
}

main().catch((err) => {
  console.error('Gateway worker crashed:', err);
  if (!process.env.PORT) process.exit(1);
});
