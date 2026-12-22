import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { handleGeminiRequest } from './api/_lib/geminiCore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local .env / .env.local if running locally outside AI Studio / Vercel env vars
const loadLocalEnvFiles = () => {
  const proc = process as unknown as { loadEnvFile?: (filePath?: string) => void };
  if (typeof proc.loadEnvFile !== 'function') return;
  for (const envFile of ['.env.local', '.env']) {
    const fullPath = path.join(__dirname, envFile);
    if (fs.existsSync(fullPath)) {
      try {
        proc.loadEnvFile(fullPath);
      } catch {
        // Ignore malformed optional env files
      }
    }
  }
};
loadLocalEnvFiles();

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/api/gemini/:action', async (req, res) => {
    const result = await handleGeminiRequest(String(req.params.action || ''), 'GET', undefined);
    res.status(result.status).json(result.data);
  });

  app.post('/api/gemini/:action', async (req, res) => {
    const result = await handleGeminiRequest(String(req.params.action || ''), 'POST', req.body);
    res.status(result.status).json(result.data);
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.use((req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
