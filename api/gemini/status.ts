const collectGeminiApiKeyCount = (): number => {
  const collected = new Set<string>();
  const pushSplit = (raw: string | undefined) => {
    if (!raw) return;
    for (const part of raw.split(/[\s,;]+/)) {
      const trimmed = part.trim();
      if (trimmed) collected.add(trimmed);
    }
  };

  pushSplit(process.env.GEMINI_API_KEYS);
  pushSplit(process.env.GEMINI_API_KEY);

  for (const [key, val] of Object.entries(process.env)) {
    if (/^GEMINI_API_KEY_\d+$/i.test(key)) {
      pushSplit(val);
    }
  }

  pushSplit(process.env.API_KEY);

  return collected.size;
};

export default function handler(req: any, res: any) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const keyCount = collectGeminiApiKeyCount();
  return res.status(200).json({
    ready: keyCount > 0,
    keyCount,
  });
}
