import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApiApp } from '../src/server/app.js';

const app = createApiApp();

export default function handler(req: IncomingMessage, res: ServerResponse) {
  return app(req as never, res as never);
}
