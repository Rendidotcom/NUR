import net from 'net';

const BLOCKED_HOSTS = new Set([
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
  '0.0.0.0',
]);

const isPrivateOrLinkLocalIp = (ip: string): boolean => {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 0) return true; // 0.0.0.0/8
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrLinkLocalIp(lower.slice(7));
    }
    return false;
  }
  return false;
};

/**
 * Validates an Ollama base URL to prevent SSRF.
 * - Client-supplied URLs (`fromClient = true`) are restricted strictly to localhost / 127.0.0.1.
 * - Server-configured URLs (`fromClient = false`) still block link-local / cloud metadata hosts.
 */
export const sanitizeOllamaBaseUrl = (
  rawUrl: unknown,
  fallbackOrigin: string,
  fromClient = true
): string => {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return fallbackOrigin;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return fallbackOrigin;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return fallbackOrigin;
  }

  if (parsed.username || parsed.password) {
    return fallbackOrigin;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || BLOCKED_HOSTS.has(hostname)) {
    return fallbackOrigin;
  }

  if (fromClient) {
    if (hostname !== 'localhost' && hostname !== '127.0.0.1') {
      return fallbackOrigin;
    }
  } else {
    if (net.isIP(hostname) && isPrivateOrLinkLocalIp(hostname) && hostname !== '127.0.0.1') {
      return fallbackOrigin;
    }
  }

  return parsed.origin;
};
