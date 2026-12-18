export default function handler(req: any, res: any) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN;
  if (allowedOrigin && req?.headers?.origin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req?.method === 'OPTIONS') {
    return res.status(200).end();
  }

  res.status(200).json({
    status: 'ok',
    environment: 'serverless',
    timestamp: new Date().toISOString()
  });
}
