import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createApiApp } from './src/server/app.js';
import { startDiscordGateway } from './src/server/gatewayWorker.js';

async function bootstrap() {
  const app = createApiApp();
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`[HarborCord] Server listening on http://0.0.0.0:${port}`);
  });

  if (
    process.env.DISCORD_BOT_TOKEN &&
    !process.env.CLOUDFLARE_GATEWAY_URL &&
    process.env.DISABLE_LOCAL_GATEWAY !== 'true'
  ) {
    void startDiscordGateway();
  }
}

bootstrap().catch((err) => {
  console.error('[HarborCord] Fatal startup error:', err);
  process.exit(1);
});
