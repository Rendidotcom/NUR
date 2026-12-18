export default async function handler(req: any, res: any) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN;
  if (allowedOrigin && req?.headers?.origin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    const vertexProjectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.VERTEX_PROJECT_ID || '';
    const vertexModel = process.env.VERTEX_MODEL || 'gemini-3.7-flash';
    const geminiModel = process.env.GEMINI_MODEL || 'gemini-3.7-flash';

    const hasVertex = Boolean(vertexProjectId);
    const hasGemini = Boolean(process.env.GEMINI_API_KEY || process.env.API_KEY);

    const mode = hasVertex ? 'vertex' : hasGemini ? 'gemini' : 'unavailable';
    const model = mode === 'vertex' ? vertexModel : geminiModel;

    return res.status(200).json({
      mode,
      model,
      online: mode !== 'unavailable',
      reason: mode === 'unavailable' ? 'missing_credentials' : 'ok',
      vertexStatus: {
        online: hasVertex,
        reason: hasVertex ? 'configured' : 'missing_project'
      },
      geminiStatus: {
        online: hasGemini,
        reason: hasGemini ? 'ok' : 'missing_key'
      },
      ollamaStatus: {
        online: false,
        hasModel: false,
        models: []
      },
      envGeminiModel: geminiModel
    });
  } catch {
    return res.status(500).json({
      mode: 'unavailable',
      online: false,
      error: 'Gagal memeriksa status layanan AI.'
    });
  }
}
