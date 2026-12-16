import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  defaultModelBaseUrl,
  defaultReasoningEffortLevels,
  modelFieldLimits,
  type ListModelsResponse,
  type ModelProviderSummary,
  type ModelSettings,
  type ModelSettingsStatus,
  type ProviderModelConfig,
  type ReasoningEffortLevel,
  type RevealModelProviderKeyResponse,
  type TestModelConnectionResponse,
} from '../shared/desktop';
import { createTaskModel } from './task-model';

type KeyStorage = {
  available(): Promise<boolean>;
  encrypt(key: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
};
type Connection = { name: string; baseUrl: string; apiKey: string };
type StoredProvider = {
  id: string;
  label: string;
  name: string;
  baseUrl: string;
  ciphertext: string;
  models?: ProviderModelConfig[];
};
type LoadedProvider = {
  id: string;
  label: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  ciphertext: string;
  models: ProviderModelConfig[];
};
type StoredSettings = {
  version: 1;
  connection: null | { name: string; baseUrl: string; ciphertext: string };
  activeProviderId?: string | null;
  providers?: StoredProvider[];
};
type State = {
  model: ModelSettings;
  modelIssue: string | null;
  apiKey?: string;
  ciphertext?: string;
  taskModel?: ReturnType<typeof createTaskModel>;
};

const missingIssue = '请打开「设置 → 模型」，配置模型连接并保存。也可以切换到演示模式。';
const storageIssue = '系统加密不可用。应用内保存需要 macOS 钥匙串或 Windows DPAPI。请检查系统密钥库及访问权限后重试。';
const readIssue = '无法读取已保存的模型配置。请在「设置 → 模型」重新保存或清除配置。';
const maxFileBytes = 512 * 1024;
const maxProviders = 30;
const maxModelListBytes = 2 * 1024 * 1024;
const maxListedModels = 500;
const maxReasoningLevels = 8;
const listModelsTimeoutMs = 15_000;
const controlCharacters = /[\u0000-\u001f\u007f]/;
const providerIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function fields(request: unknown, allowed: string[]): Record<string, unknown> {
  if (!request || typeof request !== 'object' || Object.getPrototypeOf(request) !== Object.prototype
    || Object.keys(request).some(key => !allowed.includes(key))) {
    throw new Error('模型配置的格式无效。');
  }
  return request as Record<string, unknown>;
}

function providerIdField(input: unknown) {
  if (typeof input !== 'string' || !providerIdPattern.test(input)) {
    throw new Error('模型提供商 ID 格式无效。');
  }
  return input;
}

function labelField(input: unknown) {
  if (typeof input !== 'string' || input.length > modelFieldLimits.label || controlCharacters.test(input) || !input.trim()) {
    throw new Error(`请填写提供商名称（1–${modelFieldLimits.label} 个字符，不能包含控制字符）。`);
  }
  return input.trim();
}

function nameField(input: unknown) {
  if (typeof input !== 'string' || input.length > modelFieldLimits.name || controlCharacters.test(input) || !input.trim()) {
    throw new Error('请填写模型名称（1–256 个字符，不能包含控制字符）。');
  }
  return input.trim();
}

function baseUrlField(input: unknown) {
  if (typeof input !== 'string' || input.length > modelFieldLimits.baseUrl || controlCharacters.test(input)) {
    throw new Error('Base URL 格式无效或超过 2048 个字符。');
  }
  const value = input.trim() || defaultModelBaseUrl;
  const url = URL.parse(value);
  const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || !url || /[?#\\]/.test(value) || url.username || url.password
    || authority.includes('@')) {
    throw new Error('请输入有效的 HTTP(S) Base URL，地址中不能包含凭据、查询参数或片段。');
  }
  if (url.href.length > modelFieldLimits.baseUrl) throw new Error('Base URL 编码后超过 2048 个字符。');
  return url.href.replace(/\/+$/, '');
}

function keyField(input: unknown) {
  if (typeof input !== 'string' || input.length > modelFieldLimits.apiKey || controlCharacters.test(input)
    || !/^[!-~]+$/.test(input.trim())) {
    throw new Error('请填写 API Key（1–4096 个可见 ASCII 字符，不能包含空格）。');
  }
  return input.trim();
}

function defaultLabelForUrl(baseUrl: string): string {
  const parsed = URL.parse(baseUrl);
  const host = parsed?.hostname.toLowerCase() ?? '';
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return '本机';
  if (host.includes('deepseek')) return 'DeepSeek';
  if (host.includes('openai')) return 'OpenAI';
  return host.slice(0, modelFieldLimits.label) || '自定义';
}

function assertNoKeyInFields(apiKey: string, values: string[]) {
  const expanded: string[] = [];
  for (const value of values) {
    expanded.push(value);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) expanded.push(decoded);
    } catch { /* literal percent escape */ }
  }
  if (expanded.some(value => value.includes(apiKey))) {
    throw new Error('提供商名称、模型名称和 Base URL 中不能包含 API Key。');
  }
}

function modelsEndpoint(baseUrl: string) {
  if (baseUrl.endsWith('/chat/completions')) {
    return `${baseUrl.slice(0, -'/chat/completions'.length)}/models`;
  }
  return baseUrl.endsWith('/models') ? baseUrl : `${baseUrl}/models`;
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('模型列表响应过大，无法解析。请手动填写模型名称。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function parseModelIds(payload: unknown, apiKey?: string): string[] {
  let rawList: unknown;
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.data)) rawList = record.data;
    else if (Array.isArray(record.models)) rawList = record.models;
  }
  if (!Array.isArray(rawList)) {
    throw new Error('模型服务返回的数据格式无法识别，请手动填写模型名称。');
  }
  const unique = new Set<string>();
  for (const item of rawList) {
    let candidate: unknown;
    if (typeof item === 'string') candidate = item;
    else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      candidate = typeof record.id === 'string' ? record.id : record.name;
    }
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > modelFieldLimits.name || controlCharacters.test(trimmed)) continue;
    if (apiKey && trimmed.includes(apiKey)) continue;
    unique.add(trimmed);
    if (unique.size >= maxListedModels) break;
  }
  return [...unique].sort((left, right) => left.localeCompare(right));
}

function optionalTokenCount(input: unknown, min: number, max: number, label: string): number | null | undefined {
  if (input === undefined) return undefined;
  if (input === null) return null;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) {
    throw new Error(`${label}必须是 ${min}–${max} 之间的整数。`);
  }
  return input;
}

const legacyDefaultReasoningLevels: readonly ReasoningEffortLevel[] = [
  { label: 'off', value: '' },
  { label: 'low', value: 'low' },
  { label: 'medium', value: 'medium' },
  { label: 'high', value: 'high' },
];

function isLegacyDefaultReasoningLevels(levels: readonly ReasoningEffortLevel[]): boolean {
  return levels.length === legacyDefaultReasoningLevels.length
    && levels.every((item, index) =>
      item.label === legacyDefaultReasoningLevels[index].label && item.value === legacyDefaultReasoningLevels[index].value);
}

function normalizeReasoningLevels(raw: unknown, apiKey?: string): ReasoningEffortLevel[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > maxReasoningLevels) {
    throw new Error(`推理等级最多配置 ${maxReasoningLevels} 个档位。`);
  }
  const levels: ReasoningEffortLevel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype) {
      throw new Error('推理等级配置格式无效。');
    }
    const record = item as Record<string, unknown>;
    if (typeof record.label !== 'string' || controlCharacters.test(record.label) || !record.label.trim() || record.label.trim().length > 32) {
      throw new Error('推理档位名称长度需为 1–32 个字符。');
    }
    if (typeof record.value !== 'string' || controlCharacters.test(record.value) || record.value.trim().length > 64) {
      throw new Error('推理 API 参数值不能超过 64 个字符。');
    }
    const label = record.label.trim();
    const value = record.value.trim();
    if (apiKey) assertNoKeyInFields(apiKey, [label, value]);
    levels.push({ label, value });
  }
  return levels;
}

function normalizeProviderModel(raw: unknown, apiKey?: string): ProviderModelConfig {
  const input = fields(raw, ['id', 'displayName', 'contextWindow', 'maxOutputTokens', 'reasoningEnabled', 'reasoningEffort', 'reasoningLevels']);
  const id = nameField(input.id);
  let displayName: string | undefined;
  if (input.displayName !== undefined) {
    if (typeof input.displayName !== 'string' || input.displayName.length > modelFieldLimits.displayName || controlCharacters.test(input.displayName)) {
      throw new Error(`模型显示名称不能超过 ${modelFieldLimits.displayName} 个字符且不能包含控制字符。`);
    }
    const trimmed = input.displayName.trim();
    if (trimmed) displayName = trimmed;
  }
  const contextWindow = optionalTokenCount(input.contextWindow, 1024, 10_000_000, '上下文窗口');
  const maxOutputTokens = optionalTokenCount(input.maxOutputTokens, 1, 1_000_000, '最大输出 token 数');
  const reasoningEnabled = input.reasoningEnabled === true ? true : undefined;
  let reasoningEffort: string | undefined;
  if (input.reasoningEffort !== undefined) {
    if (typeof input.reasoningEffort !== 'string' || input.reasoningEffort.length > 64 || controlCharacters.test(input.reasoningEffort)) {
      throw new Error('推理强度参数无效。');
    }
    reasoningEffort = input.reasoningEffort.trim();
  }
  const reasoningLevels = normalizeReasoningLevels(input.reasoningLevels, apiKey);
  if (apiKey) {
    assertNoKeyInFields(apiKey, [id, ...(displayName ? [displayName] : []), ...(reasoningEffort ? [reasoningEffort] : [])]);
  }
  return {
    id,
    ...(displayName ? { displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reasoningEnabled ? { reasoningEnabled } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(reasoningLevels ? { reasoningLevels } : {}),
  };
}

function normalizeProviderModels(raw: unknown, activeName: string, apiKey?: string): ProviderModelConfig[] {
  if (raw === undefined) return [{ id: activeName }];
  if (!Array.isArray(raw) || raw.length > maxListedModels) {
    throw new Error(`模型列表格式无效或超过 ${maxListedModels} 个上限。`);
  }
  const byId = new Map<string, ProviderModelConfig>();
  for (const item of raw) {
    const normalized = normalizeProviderModel(item, apiKey);
    if (!byId.has(normalized.id)) byId.set(normalized.id, normalized);
  }
  if (!byId.has(activeName)) {
    return [{ id: activeName }, ...byId.values()];
  }
  return [...byId.values()];
}

function mergeActiveModel(existing: ProviderModelConfig[] | undefined, activeName: string, reasoningEffort?: string): ProviderModelConfig[] {
  const list = existing?.length ? existing.map(item => ({ ...item })) : [];
  const index = list.findIndex(item => item.id === activeName);
  if (index === -1) {
    list.unshift({
      id: activeName,
      ...(reasoningEffort !== undefined ? {
        reasoningEnabled: true,
        reasoningEffort,
        reasoningLevels: [...defaultReasoningEffortLevels],
      } : {}),
    });
  } else if (reasoningEffort !== undefined) {
    list[index] = {
      ...list[index],
      reasoningEffort,
      ...(reasoningEffort ? {
        reasoningEnabled: true,
        reasoningLevels: list[index].reasoningLevels?.length ? list[index].reasoningLevels : [...defaultReasoningEffortLevels],
      } : {}),
    };
  }
  return list;
}

function configured(
  source: 'environment' | 'application',
  { name, baseUrl, apiKey }: Connection,
  ciphertext?: string,
  modelConfig?: ProviderModelConfig,
): State {
  assertNoKeyInFields(apiKey, [name, baseUrl]);
  const maxOutputTokens = typeof modelConfig?.maxOutputTokens === 'number' ? modelConfig.maxOutputTokens : undefined;
  const reasoningEffort = modelConfig?.reasoningEnabled && modelConfig.reasoningEffort
    ? modelConfig.reasoningEffort : undefined;
  return {
    model: { source, name, baseUrl, hasApiKey: true }, modelIssue: null, apiKey, ciphertext,
    taskModel: createTaskModel({
      model: name,
      baseUrl,
      apiKey,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }),
  };
}

function unavailable(source: ModelSettings['source'], modelIssue = missingIssue, hasApiKey = false): State {
  return { model: { source, name: '', baseUrl: defaultModelBaseUrl, hasApiKey }, modelIssue };
}

export function environmentModelSettings(env: NodeJS.ProcessEnv): State & { providers: ModelProviderSummary[]; activeProviderId: null } {
  const { XINGZHOU_MODEL_NAME: name, XINGZHOU_MODEL_BASE_URL: baseUrl, XINGZHOU_MODEL_API_KEY: apiKey } = env;
  if (name === undefined && baseUrl === undefined && apiKey === undefined) {
    return { ...unavailable('none'), providers: [], activeProviderId: null };
  }
  try {
    return {
      ...configured('environment', {
        name: nameField(name), baseUrl: baseUrlField(baseUrl ?? ''), apiKey: keyField(apiKey),
      }),
      providers: [],
      activeProviderId: null,
    };
  } catch {
    return {
      ...unavailable('environment', '启动环境中的模型配置无效，请在「设置 → 模型」保存模型连接，或修正 XINGZHOU_MODEL_* 后重启。', !!apiKey?.trim()),
      providers: [],
      activeProviderId: null,
    };
  }
}

export function createModelSettings(userData: string, keys: KeyStorage, env: NodeJS.ProcessEnv) {
  const file = join(userData, 'model-settings.json');
  let state: State = environmentModelSettings(env);
  let providers: LoadedProvider[] = [];
  let activeProviderId: string | null = null;
  let pending = Promise.resolve();
  let closing = false;

  const status = (): ModelSettingsStatus => ({
    model: state.model,
    modelIssue: state.modelIssue,
    providers: providers.map(({ id, label, name, baseUrl, models }) => ({
      id,
      label,
      name,
      baseUrl,
      hasApiKey: true,
      active: id === activeProviderId,
      models: models.map(item => ({
        ...item,
        ...(item.reasoningLevels ? { reasoningLevels: item.reasoningLevels.map(level => ({ ...level })) } : {}),
      })),
    })),
    activeProviderId,
  });

  async function persist(settings: StoredSettings) {
    const temporary = join(userData, `model-settings-${randomUUID()}.tmp`);
    const contents = JSON.stringify(settings) + '\n';
    if (Buffer.byteLength(contents) > maxFileBytes) throw new Error('模型配置超过存储大小限制。');
    let created = false;
    try {
      await mkdir(userData, { recursive: true });
      const handle = await open(temporary, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(contents);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
    } catch {
      if (created) await rm(temporary, { force: true }).catch(() => {});
      throw new Error('无法保存模型配置。请检查应用数据目录的权限和剩余空间后重试。');
    }
  }

  function buildStored(list: LoadedProvider[], nextActiveId: string | null): StoredSettings {
    if (list.length === 0) return { version: 1, connection: null };
    const active = list.find(item => item.id === nextActiveId) ?? list[0];
    return {
      version: 1,
      connection: { name: active.name, baseUrl: active.baseUrl, ciphertext: active.ciphertext },
      activeProviderId: active.id,
      providers: list.map(({ id, label, name, baseUrl, ciphertext, models }) => ({
        id, label, name, baseUrl, ciphertext, models,
      })),
    };
  }

  async function encrypt(apiKey: string) {
    try {
      if (!await keys.available()) throw new Error();
      const encrypted = await keys.encrypt(apiKey);
      if (!encrypted.length || encrypted.equals(Buffer.from(apiKey))) throw new Error();
      return encrypted.toString('base64');
    } catch {
      throw new Error(storageIssue);
    }
  }

  async function decryptCiphertext(ciphertext: unknown): Promise<{ apiKey: string; ciphertext: string; shouldReEncrypt: boolean }> {
    if (typeof ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) throw new Error();
    const bytes = Buffer.from(ciphertext, 'base64');
    if (bytes.toString('base64') !== ciphertext) throw new Error();
    const decrypted = await keys.decrypt(bytes);
    if (bytes.equals(Buffer.from(decrypted.result))) throw new Error();
    return { apiKey: keyField(decrypted.result), ciphertext, shouldReEncrypt: decrypted.shouldReEncrypt };
  }

  async function load() {
    try {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
      if (!handle) return;
      let stored: StoredSettings;
      try {
        if (!(await handle.stat()).isFile()) throw new Error();
        const data = Buffer.alloc(maxFileBytes + 1);
        const { bytesRead } = await handle.read(data);
        if (bytesRead > maxFileBytes) throw new Error();
        stored = JSON.parse(data.toString('utf8', 0, bytesRead));
      } finally {
        await handle.close();
      }
      if (stored.version !== 1) throw new Error();

      const rawProviders: StoredProvider[] = [];
      if (Array.isArray(stored.providers)) {
        if (stored.providers.length > maxProviders) throw new Error();
        for (const entry of stored.providers) {
          if (!entry || typeof entry !== 'object') throw new Error();
          rawProviders.push({
            id: providerIdField(entry.id),
            label: labelField(entry.label),
            name: nameField(entry.name),
            baseUrl: baseUrlField(entry.baseUrl),
            ciphertext: entry.ciphertext,
            models: entry.models,
          });
        }
      } else if (stored.connection !== null && stored.connection !== undefined) {
        const { name, baseUrl, ciphertext } = stored.connection;
        const normalizedUrl = baseUrlField(baseUrl);
        rawProviders.push({
          id: 'default',
          label: defaultLabelForUrl(normalizedUrl),
          name: nameField(name),
          baseUrl: normalizedUrl,
          ciphertext,
        });
      }

      if (rawProviders.length === 0) {
        providers = [];
        activeProviderId = null;
        state = unavailable('application');
        return;
      }

      if (new Set(rawProviders.map(item => item.id)).size !== rawProviders.length) throw new Error();
      state = unavailable('application', storageIssue, true);
      if (!await keys.available()) return;

      const loaded: LoadedProvider[] = [];
      let needsReEncrypt = false;
      try {
        for (const item of rawProviders) {
          const decrypted = await decryptCiphertext(item.ciphertext);
          assertNoKeyInFields(decrypted.apiKey, [item.label, item.name, item.baseUrl]);
          const normalizedModels = normalizeProviderModels(item.models, item.name, decrypted.apiKey)
            .map(model => model.reasoningLevels && isLegacyDefaultReasoningLevels(model.reasoningLevels)
              ? { ...model, reasoningLevels: defaultReasoningEffortLevels.map(level => ({ ...level })) }
              : model);
          if (decrypted.shouldReEncrypt) needsReEncrypt = true;
          loaded.push({
            id: item.id,
            label: item.label,
            name: item.name,
            baseUrl: item.baseUrl,
            apiKey: decrypted.apiKey,
            ciphertext: decrypted.ciphertext,
            models: normalizedModels,
          });
        }
      } catch {
        providers = [];
        activeProviderId = null;
        state = unavailable('application', '无法解密已保存的 API Key。请检查系统密钥库权限，或重新填写 API Key 并保存。', true);
        return;
      }

      const active = (typeof stored.activeProviderId === 'string'
        ? loaded.find(item => item.id === stored.activeProviderId)
        : undefined) ?? loaded[0];
      providers = loaded;
      activeProviderId = active.id;
      const activeModelConfig = active.models.find(item => item.id === active.name);
      state = configured('application', { name: active.name, baseUrl: active.baseUrl, apiKey: active.apiKey }, active.ciphertext, activeModelConfig);

      if (needsReEncrypt) {
        try {
          const rotated = await Promise.all(loaded.map(async item => ({
            ...item,
            ciphertext: await encrypt(item.apiKey),
          })));
          await persist(buildStored(rotated, active.id));
          providers = rotated;
          const rotatedActive = rotated.find(item => item.id === active.id) ?? rotated[0];
          state = { ...state, ciphertext: rotatedActive.ciphertext };
        } catch { /* the decrypted keys remain usable in this session */ }
      }
    } catch {
      providers = [];
      activeProviderId = null;
      // A corrupt or inaccessible application file must never silently reactivate the environment.
      state = unavailable('application', readIssue);
    }
  }

  function update(operation: () => Promise<void>) {
    if (closing) return Promise.reject(new Error('桌面端正在退出。'));
    const completed = pending.then(operation);
    pending = completed.catch(() => {});
    return completed.then(status);
  }

  return {
    load,
    status,
    active: () => state.taskModel,
    async save(request: unknown) {
      const input = fields(request, ['name', 'baseUrl', 'apiKey']);
      const name = nameField(input.name);
      const baseUrl = baseUrlField(input.baseUrl);
      const submittedKey = Object.hasOwn(input, 'apiKey') ? keyField(input.apiKey) : undefined;
      return update(async () => {
        const current = providers.find(item => item.id === activeProviderId) ?? providers[0];
        const apiKey = submittedKey ?? keyField(state.model.source === 'application' ? state.apiKey : undefined);
        const label = current?.label ?? defaultLabelForUrl(baseUrl);
        assertNoKeyInFields(apiKey, [label, name, baseUrl]);
        const ciphertext = await encrypt(apiKey);
        const id = current?.id ?? 'default';
        const models = mergeActiveModel(current?.models, name);
        const updatedProvider: LoadedProvider = { id, label, name, baseUrl, apiKey, ciphertext, models };
        const nextList = current
          ? providers.map(item => item.id === current.id ? updatedProvider : item)
          : [updatedProvider];
        const activeModelConfig = models.find(item => item.id === name);
        const nextState = configured('application', { name, baseUrl, apiKey }, ciphertext, activeModelConfig);
        await persist(buildStored(nextList, id));
        providers = nextList;
        activeProviderId = id;
        state = nextState;
      });
    },
    async saveProvider(request: unknown) {
      const input = fields(request, ['id', 'label', 'name', 'baseUrl', 'apiKey', 'activate', 'models']);
      const id = Object.hasOwn(input, 'id') && input.id !== undefined ? providerIdField(input.id) : undefined;
      const label = labelField(input.label);
      const name = nameField(input.name);
      const baseUrl = baseUrlField(input.baseUrl);
      const submittedKey = Object.hasOwn(input, 'apiKey') && input.apiKey !== undefined ? keyField(input.apiKey) : undefined;
      const activate = typeof input.activate === 'boolean' ? input.activate : true;
      const rawModels = Object.hasOwn(input, 'models') ? input.models : undefined;
      return update(async () => {
        const existing = id ? providers.find(item => item.id === id) : undefined;
        if (id && !existing) throw new Error('要编辑的模型提供商不存在。');
        if (!existing && providers.length >= maxProviders) {
          throw new Error(`最多保存 ${maxProviders} 个自定义模型提供商。`);
        }
        const apiKey = submittedKey ?? keyField(existing?.apiKey);
        assertNoKeyInFields(apiKey, [label, name, baseUrl]);
        const models = rawModels !== undefined
          ? normalizeProviderModels(rawModels, name, apiKey)
          : mergeActiveModel(existing?.models, name);
        const ciphertext = submittedKey || !existing ? await encrypt(apiKey) : existing.ciphertext;
        const providerId = existing?.id ?? `provider_${randomUUID()}`;
        const saved: LoadedProvider = { id: providerId, label, name, baseUrl, apiKey, ciphertext, models };
        const nextList = existing
          ? providers.map(item => item.id === providerId ? saved : item)
          : [...providers, saved];
        const shouldActivate = activate || !activeProviderId || activeProviderId === providerId;
        const nextActiveId = shouldActivate ? providerId : activeProviderId;
        const activeEntry = nextList.find(item => item.id === nextActiveId) ?? saved;
        const activeModelConfig = activeEntry.models.find(item => item.id === activeEntry.name);
        const nextState = configured('application', {
          name: activeEntry.name, baseUrl: activeEntry.baseUrl, apiKey: activeEntry.apiKey,
        }, activeEntry.ciphertext, activeModelConfig);
        await persist(buildStored(nextList, activeEntry.id));
        providers = nextList;
        activeProviderId = activeEntry.id;
        state = nextState;
      });
    },
    async activateProvider(request: unknown) {
      const input = fields(request, ['id']);
      const id = providerIdField(input.id);
      return update(async () => {
        const target = providers.find(item => item.id === id);
        if (!target) throw new Error('模型提供商不存在。');
        const activeModelConfig = target.models.find(item => item.id === target.name);
        const nextState = configured('application', {
          name: target.name, baseUrl: target.baseUrl, apiKey: target.apiKey,
        }, target.ciphertext, activeModelConfig);
        await persist(buildStored(providers, target.id));
        activeProviderId = target.id;
        state = nextState;
      });
    },
    async deleteProvider(request: unknown) {
      const input = fields(request, ['id']);
      const id = providerIdField(input.id);
      return update(async () => {
        const existing = providers.find(item => item.id === id);
        if (!existing) throw new Error('模型提供商不存在。');
        const nextList = providers.filter(item => item.id !== id);
        const nextActive = nextList.find(item => item.id === activeProviderId) ?? nextList[0] ?? null;
        await persist(buildStored(nextList, nextActive?.id ?? null));
        providers = nextList;
        activeProviderId = nextActive?.id ?? null;
        state = nextActive
          ? configured(
            'application',
            { name: nextActive.name, baseUrl: nextActive.baseUrl, apiKey: nextActive.apiKey },
            nextActive.ciphertext,
            nextActive.models.find(item => item.id === nextActive.name),
          )
          : unavailable('application');
      });
    },
    async select(request: unknown) {
      const input = fields(request, ['name', 'reasoningEffort']);
      const name = nameField(input.name);
      let reasoningEffort: string | undefined;
      if (Object.hasOwn(input, 'reasoningEffort') && input.reasoningEffort !== undefined) {
        if (typeof input.reasoningEffort !== 'string' || input.reasoningEffort.length > 64 || controlCharacters.test(input.reasoningEffort)) {
          throw new Error('推理强度参数无效。');
        }
        reasoningEffort = input.reasoningEffort.trim();
      }
      return update(async () => {
        if (!state.apiKey || state.modelIssue || state.model.source === 'none') {
          throw new Error(state.modelIssue ?? missingIssue);
        }
        const { source, baseUrl } = state.model;
        if (source === 'application') {
          const current = providers.find(item => item.id === activeProviderId) ?? providers[0];
          const ciphertext = current?.ciphertext ?? state.ciphertext ?? await encrypt(state.apiKey);
          const id = current?.id ?? 'default';
          const label = current?.label ?? defaultLabelForUrl(baseUrl);
          assertNoKeyInFields(state.apiKey, [label, name, baseUrl, ...(reasoningEffort ? [reasoningEffort] : [])]);
          const models = mergeActiveModel(current?.models, name, reasoningEffort);
          const updated: LoadedProvider = { id, label, name, baseUrl, apiKey: state.apiKey, ciphertext, models };
          const nextList = current
            ? providers.map(item => item.id === id ? updated : item)
            : [updated];
          const activeModelConfig = models.find(item => item.id === name);
          const nextState = configured('application', { name, baseUrl, apiKey: state.apiKey }, ciphertext, activeModelConfig);
          await persist(buildStored(nextList, id));
          providers = nextList;
          activeProviderId = id;
          state = nextState;
        } else {
          state = configured(
            'environment',
            { name, baseUrl, apiKey: state.apiKey },
            undefined,
            reasoningEffort ? { id: name, reasoningEnabled: true, reasoningEffort } : undefined,
          );
        }
      });
    },
    async clear() {
      return update(async () => {
        await persist({ version: 1, connection: null });
        providers = [];
        activeProviderId = null;
        state = unavailable('application');
      });
    },
    async revealProviderKey(request: unknown): Promise<RevealModelProviderKeyResponse> {
      if (closing) throw new Error('桌面端正在退出。');
      const input = fields(request, ['id']);
      const id = providerIdField(input.id);
      const target = providers.find(item => item.id === id);
      if (!target) throw new Error('模型提供商不存在。');
      return { apiKey: target.apiKey };
    },
    async testConnection(request: unknown): Promise<TestModelConnectionResponse> {
      if (closing) throw new Error('桌面端正在退出。');
      const input = fields(request, ['baseUrl', 'apiKey', 'providerId', 'modelName']);
      const baseUrl = baseUrlField(input.baseUrl);
      const submittedKey = Object.hasOwn(input, 'apiKey') && input.apiKey !== undefined ? keyField(input.apiKey) : undefined;
      const providerId = Object.hasOwn(input, 'providerId') && input.providerId !== undefined ? providerIdField(input.providerId) : undefined;
      const providerKey = providerId ? providers.find(item => item.id === providerId)?.apiKey : undefined;
      const canReuseActiveKey = state.model.source === 'application'
        || (state.model.source === 'environment' && baseUrl === state.model.baseUrl);
      const apiKey = submittedKey ?? providerKey ?? (canReuseActiveKey ? state.apiKey : undefined);
      if (!apiKey) throw new Error('请先填写 API Key 再测试连接。');
      assertNoKeyInFields(apiKey, [baseUrl]);

      const startedAt = Date.now();
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, listModelsTimeoutMs);
      try {
        let response: Response;
        try {
          response = await fetch(modelsEndpoint(baseUrl), {
            method: 'GET',
            headers: {
              accept: 'application/json',
              authorization: `Bearer ${apiKey}`,
            },
            signal: controller.signal,
          });
        } catch {
          if (timedOut) throw new Error('连接测试超时，请检查 Base URL 和网络连接。');
          throw new Error('无法连接到模型服务，请检查 Base URL 和网络连接。');
        }
        if (response.status === 401 || response.status === 403) {
          throw new Error(`鉴权失败（HTTP ${response.status}），请检查 API Key 是否正确。`);
        }
        if (!response.ok) {
          throw new Error(`连接测试失败（HTTP ${response.status}），请检查 Base URL 和 API Key。`);
        }
        const raw = await readLimitedText(response, maxModelListBytes);
        let modelCount = 0;
        try {
          modelCount = parseModelIds(JSON.parse(raw), apiKey).length;
        } catch {
          // 某些网关 /models 返回非标准格式但 200 OK，也视为连通
        }
        return { ok: true, modelCount, latencyMs: Math.max(1, Date.now() - startedAt) };
      } finally {
        clearTimeout(timer);
      }
    },
    async listModels(request: unknown): Promise<ListModelsResponse> {
      if (closing) throw new Error('桌面端正在退出。');
      const input = fields(request, ['baseUrl', 'apiKey', 'providerId']);
      const baseUrl = baseUrlField(input.baseUrl);
      const submittedKey = Object.hasOwn(input, 'apiKey') && input.apiKey !== undefined ? keyField(input.apiKey) : undefined;
      const providerId = Object.hasOwn(input, 'providerId') && input.providerId !== undefined ? providerIdField(input.providerId) : undefined;
      const providerKey = providerId ? providers.find(item => item.id === providerId)?.apiKey : undefined;
      const canReuseActiveKey = state.model.source === 'application'
        || (state.model.source === 'environment' && baseUrl === state.model.baseUrl);
      const apiKey = submittedKey ?? providerKey ?? (canReuseActiveKey ? state.apiKey : undefined);
      if (apiKey) {
        assertNoKeyInFields(apiKey, [baseUrl]);
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, listModelsTimeoutMs);
      try {
        let response: Response;
        try {
          response = await fetch(modelsEndpoint(baseUrl), {
            method: 'GET',
            headers: {
              accept: 'application/json',
              ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            },
            signal: controller.signal,
          });
        } catch {
          if (timedOut) throw new Error('拉取模型列表超时，请检查 Base URL 和网络连接。');
          throw new Error('无法连接到模型服务，请检查 Base URL 和网络连接。');
        }
        if (!response.ok) {
          throw new Error(`拉取模型列表失败（HTTP ${response.status}）。请检查 Base URL 和 API Key。`);
        }
        const raw = await readLimitedText(response, maxModelListBytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error('模型服务返回的内容不是有效的 JSON，请手动填写模型名称。');
        }
        return { models: parseModelIds(parsed, apiKey) };
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      closing = true;
      return pending;
    },
  };
}
