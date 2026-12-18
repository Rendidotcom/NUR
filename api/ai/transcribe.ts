export default async function handler(req: any, res: any) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN;
  if (allowedOrigin && req?.headers?.origin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch {}
    }
    body = body || {};

    const { base64Audio, selectedVertexModel } = body;
    if (typeof base64Audio !== 'string' || !base64Audio.trim() || base64Audio.length > 15_000_000) {
      return res.status(400).json({ error: 'Data audio tidak valid atau terlalu besar.' });
    }

    const projectId = (process.env.GOOGLE_CLOUD_PROJECT || process.env.VERTEX_PROJECT_ID || '').trim();
    if (!projectId) {
      return res.status(503).json({ error: 'Konfigurasi proyek AI belum tersedia.', code: 'missing_project', retryable: false });
    }

    const modelName = (selectedVertexModel || process.env.VERTEX_MODEL || 'gemini-3.7-flash').trim();

    const { GoogleAuth } = await import('google-auth-library');
    const adcRaw = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
    const credentials = adcRaw ? JSON.parse(adcRaw.trim()) : undefined;

    const auth = new GoogleAuth({
      ...(credentials ? { credentials } : {}),
      scopes: ['https://www.googleapis.com/auth/cloud-platform']
    });

    const client = await auth.getClient();
    const token = (await client.getAccessToken()).token;

    const location = (process.env.GOOGLE_CLOUD_LOCATION || process.env.VERTEX_LOCATION || 'global').trim();
    const cleanAudio = base64Audio.replace(/^data:audio\/\w+;base64,/, "").trim();

    const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
    const url = `https://${host}/v1/projects/${projectId}/locations/${location}/publishers/google/models/${modelName}:generateContent`;

    const vertexRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'audio/webm', data: cleanAudio } },
            { text: "Transkripsikan rekaman suara audio ini secara akurat ke dalam teks bahasa Indonesia. Tangkap istilah pembelajaran, instruksi papan tulis, rumus, atau pertanyaan secara jelas dan tepat. Kembalikan HANYA teks transkripsi murni tanpa tanda petik pembuka/penutup atau catatan tambahan." }
          ]
        }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 2048 }
      })
    });

    const data = await vertexRes.json();
    if (!vertexRes.ok) {
      throw new Error(data.error?.message || vertexRes.statusText);
    }

    let text = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    text = text.replace(/^["']|["']$/g, '').trim();
    return res.status(200).json({ text });
  } catch {
    return res.status(500).json({
      error: 'Gagal melakukan transkripsi audio.',
      code: 'server_error',
      retryable: true
    });
  }
}
