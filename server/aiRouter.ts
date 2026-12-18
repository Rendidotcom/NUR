import { Router } from "express";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import {
  generateAgentActionsGemini,
  generateToolContentGemini,
  transcribeAudioGemini
} from "./geminiAdapter";
import {
  generateAgentActionsOllama,
  generateToolContentOllama,
  transcribeAudioOllama
} from "./ollamaAdapter";
import {
  generateAgentActionsVertex,
  generateToolContentVertex,
  transcribeAudioVertex
} from "./vertexAdapter";
import { CONFIG } from "../constants";
import { AiPreference } from "../types";
import { createLogger } from "../utils/logger";
import { sanitizeOllamaBaseUrl } from "./urlValidator";

export const aiRouter = Router();
const logger = createLogger('ai-router');

aiRouter.use(express.json({ limit: CONFIG.ai.request.bodyLimit }));

// Lightweight in-memory sliding-window rate limiter per IP
const rateLimitStore = new Map<string, number[]>();
const createRateLimiter = (maxRequests: number, windowMs: number) => (req: Request, res: Response, next: NextFunction) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const timestamps = (rateLimitStore.get(ip) || []).filter(t => now - t < windowMs);
  if (timestamps.length >= maxRequests) {
    return res.status(429).json({
      error: 'Terlalu banyak permintaan. Silakan tunggu sebentar.',
      code: 'rate_limited',
      retryable: true
    });
  }
  timestamps.push(now);
  rateLimitStore.set(ip, timestamps);
  if (rateLimitStore.size > 5000) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (oldestKey) rateLimitStore.delete(oldestKey);
  }
  next();
};

const aiGenerateLimiter = createRateLimiter(30, 60_000);
const aiPullLimiter = createRateLimiter(5, 60_000);

const GenerateRequestSchema = z.object({
  prompt: z.string().trim().min(1).max(20000),
  canvasImageBase64: z.string().max(15_000_000).optional().default(''),
  canvasObjects: z.array(z.any()).max(500).optional().default([]),
  viewport: z.object({
    width: z.number().finite().positive().max(20000),
    height: z.number().finite().positive().max(20000),
  }).optional().default({ width: 1920, height: 1080 }),
  highResInputImage: z.string().max(15_000_000).nullable().optional(),
  history: z.array(z.object({
    role: z.enum(['user', 'model']),
    text: z.string().max(20000)
  })).max(50).optional().default([]),
  pageContext: z.object({
    current: z.number().int().min(0),
    total: z.number().int().min(1)
  }).optional(),
  domElements: z.record(z.string(), z.any()).optional().default({}),
  aiPreference: z.enum(['auto', 'gemini', 'ollama', 'vertex']).optional(),
  ollamaBaseUrl: z.string().max(500).optional(),
  selectedGeminiModel: z.string().max(100).optional(),
  selectedOllamaModel: z.string().max(100).optional(),
  selectedVertexModel: z.string().max(100).optional(),
  intent: z.string().max(50).optional(),
  forceTools: z.boolean().optional(),
  lessonContext: z.any().optional()
});

const ToolContentRequestSchema = z.object({
  toolId: z.enum(['mindmap', 'quiz', 'website', 'summary']),
  prompt: z.string().trim().min(1).max(20000),
  aiPreference: z.enum(['auto', 'gemini', 'ollama', 'vertex']).optional(),
  ollamaBaseUrl: z.string().max(500).optional(),
  selectedGeminiModel: z.string().max(100).optional(),
  selectedOllamaModel: z.string().max(100).optional(),
  selectedVertexModel: z.string().max(100).optional(),
});

const TranscribeRequestSchema = z.object({
  base64Audio: z.string().min(1).max(15_000_000),
  aiPreference: z.enum(['auto', 'gemini', 'ollama', 'vertex']).optional(),
  ollamaBaseUrl: z.string().max(500).optional(),
  selectedGeminiModel: z.string().max(100).optional(),
  selectedOllamaModel: z.string().max(100).optional(),
  selectedVertexModel: z.string().max(100).optional(),
});

type AiMode = 'gemini' | 'ollama' | 'vertex';
type AiErrorCode = 'invalid_key' | 'no_internet' | 'rate_limited' | 'model_not_found' | 'local_unavailable' | 'server_error';

const isAiPreference = (value: unknown): value is AiPreference => (
  value === 'auto' || value === 'gemini' || value === 'ollama' || value === 'vertex'
);

const getConfiguredMode = (): AiPreference => {
  const AI_MODE = isAiPreference(process.env.AI_MODE) ? process.env.AI_MODE : 'auto';
  const GEMINI_KEY = process.env.GEMINI_API_KEY || process.env.API_KEY;
  const VERTEX_PROJECT = process.env.GOOGLE_CLOUD_PROJECT || process.env.VERTEX_PROJECT_ID || CONFIG.ai.vertex.projectId;

  if (AI_MODE === 'gemini' && !GEMINI_KEY) return 'auto';
  if (AI_MODE === 'vertex' && !VERTEX_PROJECT) return 'auto';
  return AI_MODE;
};

const getRuntimePreference = (preference?: unknown): AiPreference => (
  isAiPreference(preference) ? preference : getConfiguredMode()
);

const getPreferredAutoMode = (): AiMode => {
  if (process.env.GOOGLE_CLOUD_PROJECT || process.env.VERTEX_PROJECT_ID || CONFIG.ai.vertex.projectId) return 'vertex';
  return process.env.GEMINI_API_KEY || process.env.API_KEY ? 'gemini' : 'ollama';
};

const getOllamaUrl = (customUrl?: string) => {
  const serverUrl = sanitizeOllamaBaseUrl(
    process.env.OLLAMA_BASE_URL || process.env.OLLAMA_URL,
    CONFIG.ai.ollama.defaultBaseUrl,
    false
  );
  return sanitizeOllamaBaseUrl(customUrl, serverUrl, true);
};
const getOllamaModel = () => process.env.OLLAMA_MODEL || CONFIG.ai.ollama.model;
const getGeminiModel = () => process.env.GEMINI_MODEL || CONFIG.ai.gemini.model;

// ── Status probe cache (TTL: 15s) ────────────────────────────────────────────
// Prevents triple-probe (Gemini + Ollama + Vertex) on every /generate request.
const STATUS_CACHE_TTL_MS = 15_000;
type CachedStatus = Awaited<ReturnType<typeof _getAvailableMode>>;
const statusCache = new Map<string, { ts: number; value: CachedStatus }>();

const probeGemini = async () => {
  const key = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!key) {
    return { online: false, reason: 'missing_key' };
  }
  return { online: true, reason: 'ok' };
};

const probeVertex = async () => {
  const project = process.env.GOOGLE_CLOUD_PROJECT || process.env.VERTEX_PROJECT_ID || CONFIG.ai.vertex.projectId;
  if (!project) {
    return { online: false, reason: 'missing_project' };
  }
  return { online: true, reason: 'configured' };
};

const probeOllama = async (customUrl?: string, customModel?: string) => {
  const url = getOllamaUrl(customUrl);
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CONFIG.ai.ollama.probeTimeoutMs);
    const response = await fetch(`${url}/api/tags`, { signal: controller.signal });
    clearTimeout(timeout);

    if (!response.ok) return { online: false, reason: `http_${response.status}`, models: [] };

    const data = await response.json();
    const models = (data.models || []).map((m: any) => m.name);
    const configuredModel = customModel || getOllamaModel();
    
    // Check configured model, and alternative fallbacks requested by user: gemma-4-31b-it or gemma4:31b, or default gemma4:e2b
    const candidateModels = [configuredModel, 'gemma-4-31b-it', 'gemma4:31b', 'gemma4:e2b'];
    const activeModel = candidateModels.find(candidate => 
      models.includes(candidate) || models.some((m: string) => m.startsWith(candidate + ':'))
    );
    const hasRequiredModel = !!activeModel;

    return {
      online: true,
      reason: hasRequiredModel ? 'ok' : 'model_missing',
      models,
      hasRequiredModel,
      activeModel: activeModel || configuredModel
    };
  } catch (e: any) {
    return { online: false, reason: e?.name === 'AbortError' ? 'timeout' : 'local_unavailable', models: [] };
  }
};

// Internal uncached implementation
const _getAvailableMode = async (
  customOllamaUrl?: string,
  customOllamaModel?: string
): Promise<{
  mode: AiMode | 'unavailable';
  model: string;
  online: boolean;
  reason: string;
  ollamaStatus?: { online: boolean; hasModel: boolean; models: string[]; activeModel?: string };
  geminiStatus?: { online: boolean; reason: string };
  vertexStatus?: { online: boolean; reason: string };
  envGeminiModel?: string | null;
}> => {
  const configuredMode = getConfiguredMode();
  const gemini = await probeGemini();
  const ollama = await probeOllama(customOllamaUrl, customOllamaModel);
  const vertex = await probeVertex();

  const geminiInfo = { online: gemini.online, reason: gemini.reason };
  const ollamaInfo = { online: ollama.online, hasModel: !!ollama.hasRequiredModel, models: ollama.models, activeModel: ollama.activeModel };
  const vertexInfo = { online: vertex.online, reason: vertex.reason };

  const preferredMode = configuredMode === 'auto' ? getPreferredAutoMode() : configuredMode;

  if (preferredMode === 'vertex' && vertex.online) {
    return { mode: 'vertex', model: CONFIG.ai.vertex.model, online: true, reason: 'ok', geminiStatus: geminiInfo, ollamaStatus: ollamaInfo, vertexStatus: vertexInfo, envGeminiModel: process.env.GEMINI_MODEL || null };
  }

  if (vertex.online) {
    return { mode: 'vertex', model: CONFIG.ai.vertex.model, online: true, reason: 'ok', geminiStatus: geminiInfo, ollamaStatus: ollamaInfo, vertexStatus: vertexInfo, envGeminiModel: process.env.GEMINI_MODEL || null };
  }

  if (preferredMode === 'gemini') {
    const key = process.env.GEMINI_API_KEY || process.env.API_KEY;
    if (gemini.online || key) {
      return { mode: 'gemini', model: getGeminiModel(), online: gemini.online, reason: gemini.reason, geminiStatus: geminiInfo, ollamaStatus: ollamaInfo, vertexStatus: vertexInfo, envGeminiModel: process.env.GEMINI_MODEL || null };
    }
    if (ollama.online && ollama.hasRequiredModel) {
      return { mode: 'ollama', model: ollama.activeModel || getOllamaModel(), online: true, reason: 'cloud_key_missing_using_local', geminiStatus: geminiInfo, ollamaStatus: ollamaInfo, vertexStatus: vertexInfo, envGeminiModel: process.env.GEMINI_MODEL || null };
    }
    return { mode: 'unavailable', model: getGeminiModel(), online: false, reason: gemini.reason, geminiStatus: geminiInfo, ollamaStatus: ollamaInfo, vertexStatus: vertexInfo, envGeminiModel: process.env.GEMINI_MODEL || null };
  }

  if (ollama.online && ollama.hasRequiredModel) {
    return { mode: 'ollama', model: ollama.activeModel || getOllamaModel(), online: true, reason: 'ok', geminiStatus: geminiInfo, ollamaStatus: ollamaInfo, vertexStatus: vertexInfo, envGeminiModel: process.env.GEMINI_MODEL || null };
  }
  return {
    mode: 'unavailable',
    model: ollama.activeModel || getOllamaModel(),
    online: false,
    reason: ollama.online ? 'model_missing' : ollama.reason,
    geminiStatus: geminiInfo,
    ollamaStatus: ollamaInfo,
    vertexStatus: vertexInfo,
    envGeminiModel: process.env.GEMINI_MODEL || null
  };
};

// Cached wrapper
const getAvailableMode = async (
  customOllamaUrl?: string,
  customOllamaModel?: string
): Promise<CachedStatus> => {
  const safeUrl = getOllamaUrl(customOllamaUrl);
  const cacheKey = `${safeUrl}|${customOllamaModel || ''}`;
  const cached = statusCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < STATUS_CACHE_TTL_MS) {
    return cached.value;
  }
  const value = await _getAvailableMode(safeUrl, customOllamaModel);
  statusCache.set(cacheKey, { ts: Date.now(), value });
  return value;
};

aiRouter.post("/pull-model", aiPullLimiter, async (req, res) => {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_MODEL_PULL !== 'true') {
    return res.status(403).json({ success: false, error: 'Pengunduhan model jarak jauh dinonaktifkan di mode produksi.' });
  }
  const url = getOllamaUrl();
  try {
    const response = await fetch(`${url}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: getOllamaModel(), stream: false })
    });

    if (response.ok) {
      res.json({ success: true, message: `Model ${getOllamaModel()} sedang diunduh atau sudah ada.` });
    } else {
      res.status(response.status).json({ success: false, error: `Gagal menarik model: ${response.statusText}` });
    }
  } catch (e: any) {
    res.status(500).json({ success: false, error: 'Gagal menghubungi layanan Ollama lokal.' });
  }
});

const classifyAiError = (error: any): { code: AiErrorCode; status: number; message: string; retryable: boolean } => {
  const raw = String(error?.message || error || '').toLowerCase();
  const status = Number(error?.status || error?.cause?.status || 500);

  if (status === 401 || status === 403 || raw.includes('api key') || raw.includes('permission denied')) {
    return { code: 'invalid_key', status: 401, retryable: false, message: 'Kunci API Gemini tidak valid atau tidak memiliki izin.' };
  }
  if (status === 404 || raw.includes('not found') || raw.includes('model')) {
    return { code: 'model_not_found', status: 404, retryable: false, message: 'Model AI yang dikonfigurasi tidak ditemukan.' };
  }
  if (raw.includes('spending cap') || raw.includes('spend cap') || raw.includes('resource_exhausted')) {
    return { 
      code: 'rate_limited', 
      status: 429, 
      retryable: false, 
      message: 'Batas anggaran bulanan (spending cap) untuk kunci API Gemini Anda di Google AI Studio telah terlampaui. Silakan gunakan penyedia AI lain (seperti Vertex AI atau Ollama lokal) di menu Pengaturan, atau perbarui kunci API Anda.' 
    };
  }
  if (status === 429 || raw.includes('quota') || raw.includes('rate')) {
    return { code: 'rate_limited', status: 429, retryable: true, message: 'Kuota atau batas permintaan AI sedang tercapai. Coba lagi sebentar.' };
  }
  if (raw.includes('fetch failed') || raw.includes('network') || raw.includes('timeout') || raw.includes('econnrefused')) {
    return { code: raw.includes('localhost') || raw.includes('11434') ? 'local_unavailable' : 'no_internet', status: 503, retryable: true, message: raw.includes('localhost') || raw.includes('11434') ? 'Ollama lokal belum dapat dihubungi.' : 'Koneksi internet ke layanan AI sedang bermasalah.' };
  }

  return { code: 'server_error', status, retryable: false, message: 'Layanan AI mengalami kesalahan tak terduga.' };
};

const sendAiError = (res: Response, error: unknown) => {
  const classified = classifyAiError(error);
  res.status(classified.status).json({
    error: classified.message,
    code: classified.code,
    retryable: classified.retryable,
    detail: process.env.NODE_ENV === 'production' ? undefined : error instanceof Error ? error.message : String(error)
  });
};

const getCandidateModes = (
  configuredMode: AiPreference,
  status: CachedStatus
): AiMode[] => {
  const candidateModes: AiMode[] = [];
  const geminiKeyExists = !!(process.env.GEMINI_API_KEY || process.env.API_KEY);

  if (configuredMode !== 'auto') {
    candidateModes.push(configuredMode as AiMode);
    if (configuredMode !== 'vertex' && status.vertexStatus?.online) {
      candidateModes.push('vertex');
    }
    if (configuredMode !== 'gemini' && (status.geminiStatus?.online || geminiKeyExists)) {
      candidateModes.push('gemini');
    }
    if (configuredMode !== 'ollama' && status.ollamaStatus?.online && status.ollamaStatus?.hasModel) {
      candidateModes.push('ollama');
    }
  } else {
    if (status.mode !== 'unavailable') {
      candidateModes.push(status.mode as AiMode);
    }
    if (status.vertexStatus?.online && !candidateModes.includes('vertex')) {
      candidateModes.push('vertex');
    }
    if ((status.geminiStatus?.online || geminiKeyExists) && !candidateModes.includes('gemini')) {
      candidateModes.push('gemini');
    }
    if (status.ollamaStatus?.online && status.ollamaStatus?.hasModel && !candidateModes.includes('ollama')) {
      candidateModes.push('ollama');
    }
  }
  return candidateModes;
};

aiRouter.get("/status", async (_req, res) => {
  res.json(await getAvailableMode());
});

aiRouter.post("/status", async (req, res) => {
  const { ollamaBaseUrl, selectedOllamaModel } = req.body || {};
  const safeOllamaUrl = typeof ollamaBaseUrl === 'string' ? getOllamaUrl(ollamaBaseUrl) : undefined;
  const safeOllamaModel = typeof selectedOllamaModel === 'string' ? selectedOllamaModel.slice(0, 100) : undefined;
  res.json(await getAvailableMode(safeOllamaUrl, safeOllamaModel));
});

aiRouter.post("/generate", aiGenerateLimiter, async (req, res) => {
  try {
    const parsed = GenerateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Input permintaan AI tidak valid.', code: 'invalid_input', retryable: false });
    }
    const { prompt, canvasImageBase64, canvasObjects, viewport, highResInputImage, history, pageContext, domElements, aiPreference, ollamaBaseUrl, selectedGeminiModel, selectedOllamaModel, selectedVertexModel, intent, forceTools, lessonContext } = parsed.data;
    const safeOllamaUrl = getOllamaUrl(ollamaBaseUrl);
    const configuredMode = getRuntimePreference(aiPreference);
    const status = await getAvailableMode(safeOllamaUrl, selectedOllamaModel);

    const candidateModes = getCandidateModes(configuredMode, status);

    if (candidateModes.length === 0 || status.mode === 'unavailable') {
      let reason = 'no_internet';
      let serviceName = 'AI';

      if (configuredMode === 'gemini') {
        reason = status.geminiStatus?.reason || 'no_internet';
        serviceName = 'Gemini';
      } else if (configuredMode === 'vertex') {
        reason = status.vertexStatus?.reason || 'no_internet';
        serviceName = 'Vertex AI';
      } else {
        reason = status.ollamaStatus?.online ? 'model_missing' : 'local_unavailable';
        serviceName = 'Ollama';
      }

      return res.status(503).json({
        error: `Layanan ${serviceName} tidak tersedia.`,
        code: reason === 'invalid_key' || reason === 'missing_project' || reason === 'missing_key' ? 'invalid_key' : 'no_internet',
        retryable: true
      });
    }

    let result;
    let lastError: any = null;
    let success = false;

    for (const mode of candidateModes) {
      let modeSuccess = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          logger.info(`Attempting /generate with mode: ${mode}${attempt > 0 ? ' (retry)' : ''}`);
          if (mode === 'vertex') {
            result = await generateAgentActionsVertex(
              prompt, canvasImageBase64, canvasObjects, viewport, highResInputImage, history, pageContext, domElements, intent, forceTools, lessonContext, selectedVertexModel
            );
          } else if (mode === 'gemini') {
            result = await generateAgentActionsGemini(
              prompt, canvasImageBase64, canvasObjects, viewport, highResInputImage, history, pageContext, domElements, undefined, intent, forceTools, lessonContext, selectedGeminiModel
            );
          } else if (mode === 'ollama') {
            result = await generateAgentActionsOllama(
              prompt, canvasImageBase64, canvasObjects, viewport, highResInputImage, history, pageContext, domElements, safeOllamaUrl, intent, forceTools, lessonContext, selectedOllamaModel || status.ollamaStatus?.activeModel
            );
          }
          modeSuccess = true;
          break;
        } catch (err: any) {
          const is500 = err?.status === 500 || err?.message?.includes('"code":500');
          if (attempt === 0 && is500) {
            logger.warn(`[Retry] 500 from ${mode}, retrying in 1.2s...`);
            await new Promise(r => setTimeout(r, 1200));
            continue;
          }
          logger.warn(`Generate failed with mode: ${mode}. Error: ${JSON.stringify({ error: err.message || err })}`);
          lastError = err;
          break;
        }
      }
      if (modeSuccess) { success = true; break; }
    }

    if (!success) {
      throw lastError || new Error('Semua penyedia AI yang dikonfigurasi gagal memproses permintaan.');
    }

    res.json(result);
  } catch (error: any) {
    logger.error("Generate error", error);
    sendAiError(res, error);
  }
});

aiRouter.post("/tool-content", aiGenerateLimiter, async (req, res) => {
  try {
    const parsed = ToolContentRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Input alat AI tidak valid.', code: 'invalid_input', retryable: false });
    }
    const { toolId, prompt, aiPreference, ollamaBaseUrl, selectedGeminiModel, selectedOllamaModel, selectedVertexModel } = parsed.data;
    const safeOllamaUrl = getOllamaUrl(ollamaBaseUrl);
    const configuredMode = getRuntimePreference(aiPreference);
    const status = await getAvailableMode(safeOllamaUrl, selectedOllamaModel);

    const candidateModes = getCandidateModes(configuredMode, status);

    if (candidateModes.length === 0 || status.mode === 'unavailable') {
      return res.status(503).json({ error: 'Layanan AI belum tersedia.', code: 'no_internet', retryable: true });
    }

    let result;
    let lastError: any = null;
    let success = false;

    for (const mode of candidateModes) {
      try {
        logger.info(`Attempting /tool-content with mode: ${mode}`);
        if (mode === 'vertex') {
          result = await generateToolContentVertex(toolId, prompt, selectedVertexModel);
        } else if (mode === 'gemini') {
          result = await generateToolContentGemini(toolId, prompt, undefined, selectedGeminiModel);
        } else if (mode === 'ollama') {
          result = await generateToolContentOllama(toolId, prompt, safeOllamaUrl, selectedOllamaModel || status.ollamaStatus?.activeModel);
        }
        success = true;
        break;
      } catch (err: any) {
        logger.warn(`Tool-content failed with mode: ${mode}. Error: ${err.message || err}`);
        lastError = err;
      }
    }

    if (!success) {
      throw lastError || new Error("Semua penyedia AI yang dikonfigurasi gagal memproses konten alat.");
    }

    res.json({ result });
  } catch (error: any) {
    logger.error("Tool content error", error);
    sendAiError(res, error);
  }
});

aiRouter.post("/transcribe", aiGenerateLimiter, async (req, res) => {
  try {
    const parsed = TranscribeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Data audio tidak valid atau terlalu besar.', code: 'invalid_input', retryable: false });
    }
    const { base64Audio, aiPreference, ollamaBaseUrl, selectedGeminiModel, selectedOllamaModel, selectedVertexModel } = parsed.data;
    const safeOllamaUrl = getOllamaUrl(ollamaBaseUrl);
    const configuredMode = getRuntimePreference(aiPreference);
    const status = await getAvailableMode(safeOllamaUrl, selectedOllamaModel);

    const candidateModes = getCandidateModes(configuredMode, status);

    if (candidateModes.length === 0 || status.mode === 'unavailable') {
      return res.status(503).json({ error: 'Transkripsi suara membutuhkan Gemini atau layanan lokal yang tersedia.', code: 'no_internet', retryable: true });
    }

    let text = "";
    let lastError: any = null;
    let success = false;

    for (const mode of candidateModes) {
      try {
        logger.info(`Attempting /transcribe with mode: ${mode}`);
        if (mode === 'vertex') {
          text = await transcribeAudioVertex(base64Audio, 'audio/webm', selectedVertexModel);
        } else if (mode === 'gemini') {
          text = await transcribeAudioGemini(base64Audio, undefined, selectedGeminiModel);
        } else if (mode === 'ollama') {
          text = await transcribeAudioOllama(base64Audio, safeOllamaUrl, selectedOllamaModel || status.ollamaStatus?.activeModel);
        }
        success = true;
        break;
      } catch (err: any) {
        logger.warn(`Transcribe failed with mode: ${mode}. Error: ${err.message || err}`);
        lastError = err;
      }
    }

    if (!success) {
      throw lastError || new Error("Semua penyedia AI yang dikonfigurasi gagal melakukan transkripsi.");
    }

    res.json({ text });
  } catch (error: any) {
    logger.error("Transcribe error", error);
    sendAiError(res, error);
  }
});
