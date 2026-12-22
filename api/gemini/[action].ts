import { handleGeminiRequest } from '../_lib/geminiCore.js';

export const config = {
  maxDuration: 60,
};

const extractAction = (req: any): string => {
  const rawAction = req?.query?.action;
  if (rawAction) {
    return Array.isArray(rawAction) ? String(rawAction[0] || '').trim() : String(rawAction).trim();
  }
  const rawUrl = String(req?.url || '');
  const pathOnly = rawUrl.split('?')[0];
  const match = pathOnly.match(/\/api\/gemini\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : '';
};

const readBody = async (req: any): Promise<Record<string, any> | undefined> => {
  if (typeof req?.body === 'string') {
    return JSON.parse(req.body);
  }
  if (req?.body && typeof req.body === 'object') {
    return req.body;
  }
  if (req && typeof req.on === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  }
  return {};
};

export default async function handler(req: any, res: any) {
  const action = extractAction(req);
  const method = String(req?.method || 'GET').toUpperCase();

  let body: Record<string, any> | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = await readBody(req);
    } catch {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
  }

  const result = await handleGeminiRequest(action, method, body);
  return res.status(result.status).json(result.data);
}
