import crypto from 'node:crypto';
import type {
  LlmProviderId,
  TokenCallRecord,
} from '../../shared/types.js';
import type { SettingsStore, StoredLlmProvider } from '../store/settingsStore.js';
import type { TokenStore } from '../store/tokenStore.js';

export interface LlmGenerateParams {
  providerId: LlmProviderId;
  model?: string;
  systemPrompt: string;
  userPrompt: string;
  expectJson?: boolean;
  missionId?: string;
  stepId?: string;
  phase: TokenCallRecord['phase'];
  signal?: AbortSignal;
}

export interface LlmGenerateResult {
  text: string;
  usageRecord: TokenCallRecord;
}

interface RawDriverOutput {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedOnly?: boolean;
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_LLM_TIMEOUT_MS = 120_000;

async function fetchWithTimeoutAndRetry(
  url: string,
  init: RequestInit,
  callerSignal?: AbortSignal,
  timeoutMs = DEFAULT_LLM_TIMEOUT_MS,
  maxRetries = 2
): Promise<Response> {
  let lastErr: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? new Error('LLM 请求已取消');
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    try {
      const res = await fetch(url, { ...init, signal: combinedSignal });
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === maxRetries) {
        return res;
      }
    } catch (err) {
      lastErr = err;
      if (callerSignal?.aborted) {
        throw err;
      }
      if (timeoutSignal.aborted && attempt === maxRetries) {
        throw new Error(`大模型接口响应超时 (超过 ${Math.round(timeoutMs / 1000)} 秒)`);
      }
      if (attempt === maxRetries) {
        throw err;
      }
    }

    // Exponential backoff with small jitter before retrying transient 429/5xx/network hiccups
    const delayMs = 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      if (callerSignal) {
        callerSignal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(callerSignal.reason ?? new Error('LLM 请求已取消'));
          },
          { once: true }
        );
      }
    });
  }

  throw lastErr instanceof Error ? lastErr : new Error('LLM 请求失败');
}

export class CommercialLlmClient {
  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly tokenStore: TokenStore
  ) {}

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    const provider = await this.settingsStore.getInternalProvider(params.providerId);
    if (!provider) {
      throw new Error(`未知的模型供应商: ${params.providerId}`);
    }
    if (!provider.apiKey || !provider.apiKey.trim()) {
      throw new Error(
        `尚未配置 ${provider.label} 的 API Key。请点击顶部「模型与 Token」填入 API Key 后再试。`
      );
    }

    const model = (params.model && params.model.trim()) || provider.defaultModel;
    const started = Date.now();

    let raw: RawDriverOutput;
    if (provider.protocol === 'gemini-native') {
      raw = await this.callGeminiNative(provider, model, params);
    } else if (provider.protocol === 'anthropic-native') {
      raw = await this.callAnthropicNative(provider, model, params);
    } else {
      raw = await this.callOpenAiCompatible(provider, model, params);
    }

    const durationMs = Date.now() - started;

    // Fallback token estimate if an intermediary gateway stripped usage fields
    if (raw.totalTokens === 0 && (params.userPrompt.length > 0 || raw.text.length > 0)) {
      const estIn = Math.max(1, Math.ceil((params.systemPrompt.length + params.userPrompt.length) / 3.5));
      const estOut = Math.max(1, Math.ceil(raw.text.length / 3.5));
      raw.inputTokens = estIn;
      raw.outputTokens = estOut;
      raw.totalTokens = estIn + estOut;
      raw.estimatedOnly = true;
    }

    const usageRecord: TokenCallRecord = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      missionId: params.missionId,
      stepId: params.stepId,
      actor: 'commander',
      phase: params.phase,
      providerId: provider.id,
      model,
      inputTokens: raw.inputTokens,
      outputTokens: raw.outputTokens,
      cachedTokens: raw.cachedTokens,
      reasoningTokens: raw.reasoningTokens,
      totalTokens: raw.totalTokens,
      durationMs,
      estimatedOnly: raw.estimatedOnly,
    };

    await this.tokenStore.recordCall(usageRecord);
    return { text: raw.text, usageRecord };
  }

  async probeConnection(params: {
    providerId: LlmProviderId;
    model?: string;
  }): Promise<{
    ok: boolean;
    providerLabel: string;
    model: string;
    latencyMs: number;
    usage: TokenCallRecord;
    replyPreview: string;
  }> {
    const provider = await this.settingsStore.getInternalProvider(params.providerId);
    const res = await this.generate({
      providerId: params.providerId,
      model: params.model || provider.defaultModel,
      systemPrompt: 'You are a connectivity check assistant. Respond with concise JSON.',
      userPrompt: 'Return {"status":"connected"}',
      expectJson: true,
      phase: 'probe',
    });
    return {
      ok: true,
      providerLabel: provider.label,
      model: res.usageRecord.model,
      latencyMs: res.usageRecord.durationMs,
      usage: res.usageRecord,
      replyPreview: res.text.slice(0, 160),
    };
  }

  private async callOpenAiCompatible(
    provider: StoredLlmProvider,
    model: string,
    params: LlmGenerateParams
  ): Promise<RawDriverOutput> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;

    const isReasoningModel = /reasoner|^o1|^o3|^o4/i.test(model);

    const buildBody = (withJsonFormat: boolean) => {
      const payload: Record<string, unknown> = {
        model,
        messages: [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPrompt },
        ],
      };
      if (!isReasoningModel) {
        payload.temperature = 0.2;
        if (withJsonFormat && params.expectJson) {
          payload.response_format = { type: 'json_object' };
        }
      }
      return payload;
    };

    let res = await fetchWithTimeoutAndRetry(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify(buildBody(true)),
      },
      params.signal
    );

    // Retry once without response_format if custom gateway does not support json_object
    if (!res.ok && res.status === 400 && params.expectJson && !isReasoningModel) {
      res = await fetchWithTimeoutAndRetry(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${provider.apiKey}`,
          },
          body: JSON.stringify(buildBody(false)),
        },
        params.signal
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `${provider.label} API 调用失败 (HTTP ${res.status}): ${errText.slice(0, 420)}`
      );
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: { content?: string | null; reasoning_content?: string | null };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        input_tokens?: number;
        output_tokens?: number;
        total_tokens?: number;
        prompt_cache_hit_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    const content = data.choices?.[0]?.message?.content ?? '';
    if (!content.trim()) {
      throw new Error(`${provider.label} 返回文本内容为空`);
    }

    const u = data.usage ?? {};
    const inputTokens = u.prompt_tokens ?? u.input_tokens ?? 0;
    const outputTokens = u.completion_tokens ?? u.output_tokens ?? 0;
    const cachedTokens =
      u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
    const reasoningTokens = u.completion_tokens_details?.reasoning_tokens ?? 0;
    const totalTokens = u.total_tokens ?? inputTokens + outputTokens;

    return {
      text: content,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      totalTokens,
    };
  }

  private async callGeminiNative(
    provider: StoredLlmProvider,
    model: string,
    params: LlmGenerateParams
  ): Promise<RawDriverOutput> {
    const baseUrl = provider.baseUrl.replace(/\/+$/, '');
    const cleanModel = model.replace(/^models\//, '');
    const endpoint = `${baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;

    const generationConfig: Record<string, unknown> = {
      temperature: 0.2,
    };
    if (params.expectJson) {
      generationConfig.responseMimeType = 'application/json';
    }

    const res = await fetchWithTimeoutAndRetry(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': provider.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: params.systemPrompt }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: params.userPrompt }],
            },
          ],
          generationConfig,
        }),
      },
      params.signal
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Google Gemini API 调用失败 (HTTP ${res.status}): ${errText.slice(0, 420)}`
      );
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string; thought?: boolean }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim();

    if (!text) {
      throw new Error('Google Gemini API 返回内容为空');
    }

    const meta = data.usageMetadata ?? {};
    const inputTokens = meta.promptTokenCount ?? 0;
    const outputTokens = meta.candidatesTokenCount ?? 0;
    const cachedTokens = meta.cachedContentTokenCount ?? 0;
    const reasoningTokens = meta.thoughtsTokenCount ?? 0;
    const totalTokens = meta.totalTokenCount ?? inputTokens + outputTokens + reasoningTokens;

    return {
      text,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      totalTokens,
    };
  }

  private async callAnthropicNative(
    provider: StoredLlmProvider,
    model: string,
    params: LlmGenerateParams
  ): Promise<RawDriverOutput> {
    const base = provider.baseUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/messages')
      ? base
      : base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;

    const res = await fetchWithTimeoutAndRetry(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': provider.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          temperature: 0.2,
          system: params.systemPrompt,
          messages: [{ role: 'user', content: params.userPrompt }],
        }),
      },
      params.signal
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Anthropic Claude API 调用失败 (HTTP ${res.status}): ${errText.slice(0, 420)}`
      );
    }

    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };

    const text = (data.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();

    if (!text) {
      throw new Error('Anthropic Claude API 返回内容为空');
    }

    const u = data.usage ?? {};
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheCreate = u.cache_creation_input_tokens ?? 0;
    const inputTokens = (u.input_tokens ?? 0) + cacheRead + cacheCreate;
    const outputTokens = u.output_tokens ?? 0;
    const totalTokens = inputTokens + outputTokens;

    return {
      text,
      inputTokens,
      outputTokens,
      cachedTokens: cacheRead,
      reasoningTokens: 0,
      totalTokens,
    };
  }
}
