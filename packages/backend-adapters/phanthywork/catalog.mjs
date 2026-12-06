import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir, platform } from "node:os"
import { join } from "node:path"

export const MODEL_CATALOG_ENDPOINT = "https://code.phanthy.com/api/phanthy_code/models"
export const MODELS_DEV_ENDPOINT = "https://models.dev/api.json"
const DEFAULT_OUTPUT_TOKENS = 16_384
const VERIFIED_REASONING_MODELS = new Set(["deepseek-v4.1-flash"])

export function modelCacheFile(env = process.env) {
  const directory = env.PHANTHY_CONFIG_DIR || join(homedir(), ".phanthy-code")
  return join(directory, "phanthywork-models-cache.json")
}

export function modelsDevFallbackCacheFile(env = process.env) {
  const directory = env.PHANTHY_CONFIG_DIR || join(homedir(), ".phanthy-code")
  return join(directory, "models-dev-cache.json")
}

export function openCodeModelsCacheFiles(env = process.env) {
  const paths = []
  if (env.OPENCODE_MODELS_PATH) paths.push(env.OPENCODE_MODELS_PATH)
  if (env.XDG_CACHE_HOME) paths.push(join(env.XDG_CACHE_HOME, "opencode", "models.json"))
  if (platform() === "win32" && env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA, "opencode", "models.json"))
  paths.push(join(homedir(), ".cache", "opencode", "models.json"))
  return [...new Set(paths)]
}

function positiveInteger(...values) {
  for (const value of values) {
    const parsed = Number(value)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return undefined
}

export function validateCatalog(value) {
  if (!value || value.schema_version !== 1 || !Array.isArray(value.models)) {
    throw new Error("Phanthy 模型目录格式无效")
  }
  const models = value.models.filter((model) => typeof model?.id === "string" && model.id.trim())
  if (models.length === 0) throw new Error("Phanthy 模型目录为空")
  const ids = models.map((model) => model.id)
  if (new Set(ids).size !== ids.length) throw new Error("Phanthy 模型目录包含重复 ID")
  const defaultModel = ids.includes(value.default_model) ? value.default_model : ids[0]
  return { schema_version: 1, models, default_model: defaultModel }
}

function normalizeModalities(value) {
  if (!value || (!Array.isArray(value.input) && !Array.isArray(value.output))) return undefined
  return {
    input: Array.isArray(value.input) && value.input.length > 0 ? [...new Set(value.input)] : ["text"],
    output: Array.isArray(value.output) && value.output.length > 0 ? [...new Set(value.output)] : ["text"],
  }
}

function glmReasoningVariants() {
  return Object.fromEntries(["low", "high", "max"].map((effort) => [effort, { reasoningEffort: effort }]))
}

function deepSeekReasoningVariants() {
  return {
    none: { reasoningEffort: "none" },
    thinking: { reasoningEffort: "high" },
  }
}

function findModelsDevModel(provider, modelId) {
  if (!provider?.models || typeof provider.models !== "object") return undefined
  if (provider.models[modelId]) return provider.models[modelId]
  return Object.values(provider.models).find((model) => model?.id === modelId)
}

export function resolveModelsDevModalities(modelId, database) {
  if (!database || typeof database !== "object") return undefined

  for (const providerId of ["opencode", "opencode-go"]) {
    const modalities = normalizeModalities(findModelsDevModel(database[providerId], modelId)?.modalities)
    if (modalities) return modalities
  }

  const candidates = Object.values(database)
    .map((provider) => normalizeModalities(findModelsDevModel(provider, modelId)?.modalities))
    .filter(Boolean)
  if (candidates.length === 0) return undefined

  const input = candidates[0].input.filter((modality) => candidates.every((candidate) => candidate.input.includes(modality)))
  const output = candidates[0].output.filter((modality) => candidates.every((candidate) => candidate.output.includes(modality)))
  return {
    input: input.length > 0 ? input : ["text"],
    output: output.length > 0 ? output : ["text"],
  }
}

export function toOpenCodeModels(catalog) {
  return Object.fromEntries(validateCatalog(catalog).models.map((model) => {
    const context = positiveInteger(model.context_window, model.limits?.context_window, model.limits?.max_input_tokens) || 200_000
    const output = positiveInteger(model.max_output_tokens, model.limits?.max_output_tokens) || DEFAULT_OUTPUT_TOKENS
    const capabilities = model.capabilities || {}
    const modalities = normalizeModalities(model.modalities) || { input: ["text"], output: ["text"] }
    // Codeo permits images when input modalities are omitted, and ORs in vision=true.
    // Match that image rule without implicitly enabling audio, video, or PDF input.
    if (!Array.isArray(model.modalities?.input) || capabilities.vision === true) {
      modalities.input = [...new Set([...modalities.input, "image"])]
    }
    const result = {
      name: model.label || model.name || model.id,
      limit: { context, output },
      modalities,
    }
    if (
      capabilities.thinking === true
      || capabilities.adaptive_thinking === true
      || capabilities.glm_reasoning_effort === true
      || capabilities.gpt_reasoning_effort === true
      || capabilities.effort === true
      || VERIFIED_REASONING_MODELS.has(model.id)
    ) {
      result.reasoning = true
    }
    if (capabilities.glm_reasoning_effort === true) {
      result.variants = glmReasoningVariants()
    }
    if (VERIFIED_REASONING_MODELS.has(model.id)) {
      result.variants = deepSeekReasoningVariants()
    }
    return [model.id, result]
  }))
}

async function writeJsonCache(path, value) {
  await mkdir(join(path, ".."), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}

async function readModelCache(path) {
  return validateCatalog(JSON.parse(await readFile(path, "utf8")))
}

function validateModelsDevDatabase(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("models.dev 数据格式无效")
  return value
}

export async function loadModelsDevCatalog({
  fetchImpl = fetch,
  cachePaths = openCodeModelsCacheFiles(),
  fallbackCachePath = modelsDevFallbackCacheFile(),
} = {}) {
  for (const path of cachePaths) {
    try {
      return { database: validateModelsDevDatabase(JSON.parse(await readFile(path, "utf8"))), source: path }
    } catch {}
  }

  try {
    const response = await fetchImpl(MODELS_DEV_ENDPOINT, { signal: AbortSignal.timeout(8_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const database = validateModelsDevDatabase(await response.json())
    await writeJsonCache(fallbackCachePath, database).catch(() => {})
    return { database, source: "remote" }
  } catch (error) {
    try {
      return {
        database: validateModelsDevDatabase(JSON.parse(await readFile(fallbackCachePath, "utf8"))),
        source: fallbackCachePath,
        error,
      }
    } catch {
      return { database: undefined, source: "unavailable", error }
    }
  }
}

export async function loadModelCatalog({
  getValidToken,
  fetchImpl = fetch,
  cachePath = modelCacheFile(),
  clientVersion = process.env.PHANTHY_CODEO_VERSION || "0.1.12",
} = {}) {
  if (typeof getValidToken !== "function") throw new Error("缺少 Phanthy Token 提供器")
  try {
    const token = await getValidToken()
    const response = await fetchImpl(MODEL_CATALOG_ENDPOINT, {
      headers: {
        authorization: `Bearer ${token}`,
        "user-agent": `phanthy-codeo/${clientVersion}`,
        "x-phanthy-product": "phanthy_code",
      },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const catalog = validateCatalog(await response.json())
    await writeJsonCache(cachePath, catalog).catch(() => {})
    return { catalog, source: "remote" }
  } catch (remoteError) {
    try {
      return { catalog: await readModelCache(cachePath), source: "cache", remoteError }
    } catch {
      throw new Error(`无法获取 Phanthy 模型目录：${remoteError instanceof Error ? remoteError.message : String(remoteError)}`)
    }
  }
}
