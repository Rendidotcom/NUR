export default async function handler(req: any, res: any) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN;
  if (allowedOrigin && req?.headers?.origin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  return res.status(403).json({
    success: false,
    error: 'Pengunduhan model lokal dinonaktifkan di mode serverless.'
  });
}
