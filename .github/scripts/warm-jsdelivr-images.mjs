import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const IMAGE_EXTENSIONS = new Set([
  '.avif',
  '.gif',
  '.jpeg',
  '.jpg',
  '.png',
  '.svg',
  '.webp',
])

const DEFAULT_REPOSITORY = 'vabe44/31f5d518-epzl-cdn'
const DEFAULT_VERSION = 'main'
const DEFAULT_CONCURRENCY = 1
const DEFAULT_ATTEMPTS = 5
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_BASE_DELAY_MS = 3_000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_MIN_INTERVAL_MS = 10_000
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 1 * 60_000
const DEFAULT_RATE_LIMIT_SECOND_COOLDOWN_MS = 3 * 60_000
const DEFAULT_RATE_LIMIT_RETRIES = Number.POSITIVE_INFINITY

const repository = process.env.JSDELIVR_REPO || DEFAULT_REPOSITORY
const version = process.env.JSDELIVR_VERSION || DEFAULT_VERSION
const baseUrl = (process.env.JSDELIVR_BASE_URL || 'https://cdn.jsdelivr.net/gh').replace(/\/$/, '')
const concurrency = readPositiveInteger('WARM_CONCURRENCY', DEFAULT_CONCURRENCY)
const attempts = readPositiveInteger('WARM_ATTEMPTS', DEFAULT_ATTEMPTS)
const timeoutMs = readPositiveInteger('WARM_TIMEOUT_MS', DEFAULT_TIMEOUT_MS)
const baseDelayMs = readPositiveInteger('WARM_BASE_DELAY_MS', DEFAULT_BASE_DELAY_MS)
const maxDelayMs = readPositiveInteger('WARM_MAX_DELAY_MS', DEFAULT_MAX_DELAY_MS)
const minIntervalMs = readNonNegativeInteger('WARM_MIN_INTERVAL_MS', DEFAULT_MIN_INTERVAL_MS)
const rateLimitCooldownMs = readNonNegativeInteger('WARM_RATE_LIMIT_COOLDOWN_MS', DEFAULT_RATE_LIMIT_COOLDOWN_MS)
const rateLimitSecondCooldownMs = readNonNegativeInteger('WARM_RATE_LIMIT_SECOND_COOLDOWN_MS', DEFAULT_RATE_LIMIT_SECOND_COOLDOWN_MS)
const rateLimitRetries = readRateLimitRetries()
const dryRun = process.argv.includes('--dry-run') || process.env.WARM_DRY_RUN === '1'
const mode = process.env.WARM_MODE || 'unknown'
const stateFile = process.env.WARM_STATE_FILE || ''
const stopOnRateLimit = process.env.WARM_STOP_ON_RATE_LIMIT === '1'
let nextRequestAt = 0

function readPositiveInteger(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function readNonNegativeInteger(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function readRateLimitRetries() {
  const rawValue = (process.env.WARM_RATE_LIMIT_RETRIES || '').trim().toLowerCase()
  if (!rawValue || rawValue === 'unlimited' || rawValue === '0') {
    return DEFAULT_RATE_LIMIT_RETRIES
  }

  const value = Number.parseInt(rawValue, 10)
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_RATE_LIMIT_RETRIES
}

function normalizePath(value) {
  return value
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .trim()
}

function isImagePath(filePath) {
  const dotIndex = filePath.lastIndexOf('.')
  return dotIndex !== -1 && IMAGE_EXTENSIONS.has(filePath.slice(dotIndex).toLowerCase())
}

function parseInput(rawInput) {
  const values = rawInput.includes('\0') ? rawInput.split('\0') : rawInput.split(/\r?\n/)
  return [...new Set(values.map(normalizePath).filter((filePath) => filePath && isImagePath(filePath)))].sort()
}

function buildUrl(filePath) {
  const encodedPath = filePath.split('/').map((segment) => encodeURIComponent(segment)).join('/')
  return `${baseUrl}/${repository}@${encodeURIComponent(version)}/${encodedPath}`
}

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

function formatDuration(delayMs) {
  if (delayMs < 60_000) {
    return `${(delayMs / 1_000).toFixed(1)} second(s)`
  }
  return `${(delayMs / 60_000).toFixed(1)} minute(s)`
}

async function sleepWithProgress(delayMs, message) {
  let remainingMs = delayMs

  while (remainingMs > 0) {
    const chunkMs = Math.min(remainingMs, 60_000)
    await sleep(chunkMs)
    remainingMs -= chunkMs

    if (remainingMs > 0) {
      console.log(`[cooldown] ${message}; about ${formatDuration(remainingMs)} remaining`)
    }
  }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseRetryAfter(header) {
  if (!header) {
    return 0
  }

  const seconds = Number(header)
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.ceil(seconds * 1000))
  }

  const timestamp = Date.parse(header)
  return Number.isNaN(timestamp) ? 0 : Math.max(0, timestamp - Date.now())
}

function getRateLimitCooldownMs(level) {
  return level <= 1 ? rateLimitCooldownMs : rateLimitSecondCooldownMs
}

async function loadState(filePaths) {
  const state = {
    version: 1,
    repository,
    jsdelivrVersion: version,
    updatedAt: new Date().toISOString(),
    files: {},
  }

  if (stateFile) {
    try {
      const saved = JSON.parse(await readFile(stateFile, 'utf8'))
      if (saved && typeof saved === 'object' && saved.files && typeof saved.files === 'object') {
        Object.assign(state, saved)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error
      }
    }
  }

  for (const filePath of filePaths) {
    state.files[filePath] = {
      ...(state.files[filePath] || {}),
      status: 'pending',
    }
  }

  return state
}

async function saveState(state) {
  if (!stateFile) {
    return
  }

  state.updatedAt = new Date().toISOString()
  await mkdir(dirname(stateFile), { recursive: true })
  const temporaryFile = `${stateFile}.${process.pid}.tmp`
  await writeFile(temporaryFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(temporaryFile, stateFile)
}

class HttpResponseError extends Error {
  constructor(response) {
    super(`HTTP ${response.status} ${response.statusText}`)
    this.name = 'HttpResponseError'
    this.retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
    this.status = response.status
  }
}

async function waitForRequestSlot() {
  const now = Date.now()
  const requestAt = Math.max(now, nextRequestAt)
  nextRequestAt = requestAt + minIntervalMs

  if (requestAt > now) {
    await sleep(requestAt - now)
  }
}

async function fetchImage(filePath) {
  await waitForRequestSlot()

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(buildUrl(filePath), {
      headers: {
        'user-agent': 'empuzzled-cdn-jsdelivr-warmer',
      },
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    })

    if (!response.ok) {
      throw new HttpResponseError(response)
    }

    // Consume the response body so the CDN request fully completes.
    await response.arrayBuffer()
    return {
      cacheStatus: response.headers.get('x-cache') || response.headers.get('cf-cache-status') || '',
      servedBy: response.headers.get('x-served-by') || '',
      status: response.status,
    }
  } finally {
    clearTimeout(timeout)
  }
}

async function waitForSavedRetry(filePath, stateEntry) {
  if (stopOnRateLimit || !stateEntry?.nextRetryAt) {
    return
  }

  const retryAt = Date.parse(stateEntry.nextRetryAt)
  if (!Number.isFinite(retryAt) || retryAt <= Date.now()) {
    return
  }

  const delayMs = retryAt - Date.now()
  console.log(`[cooldown] ${filePath} is deferred until ${new Date(retryAt).toISOString()}`)
  await sleepWithProgress(delayMs, `${filePath} retry window`)
}

async function warmWithRetries(filePath, stateEntry, onRateLimit) {
  let lastError
  let requestCount = 0
  let normalAttempt = 0
  let rateLimitAttempt = 0

  await waitForSavedRetry(filePath, stateEntry)

  while (normalAttempt < attempts) {
    requestCount += 1

    try {
      const response = await fetchImage(filePath)
      return {
        attempts: requestCount,
        cooldownLevel: 0,
        filePath,
        nextRetryAt: null,
        ok: true,
        rateLimited: false,
        ...response,
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)

      if (error instanceof HttpResponseError && [403, 429].includes(error.status)) {
        const nextCooldownLevel = rateLimitAttempt + 1
        const cooldownMs = Math.max(getRateLimitCooldownMs(nextCooldownLevel), error.retryAfterMs || 0)
        const nextRetryAt = new Date(Date.now() + cooldownMs).toISOString()

        const hasRateLimitRetryBudget = Number.isFinite(rateLimitRetries)
        if (stopOnRateLimit || (hasRateLimitRetryBudget && nextCooldownLevel > rateLimitRetries)) {
          await onRateLimit({
            attempts: requestCount,
            cooldownLevel: nextCooldownLevel,
            error: lastError,
            filePath,
            nextRetryAt,
            retryAfterMs: error.retryAfterMs,
            status: error.status,
          })
          return {
            attempts: requestCount,
            cooldownLevel: nextCooldownLevel,
            error: lastError,
            filePath,
            nextRetryAt,
            ok: false,
            rateLimited: true,
            retryAfterMs: error.retryAfterMs,
            status: error.status,
          }
        }

        rateLimitAttempt = nextCooldownLevel
        await onRateLimit({
          attempts: requestCount,
          cooldownLevel: rateLimitAttempt,
          error: lastError,
          filePath,
          nextRetryAt,
          retryAfterMs: error.retryAfterMs,
          status: error.status,
        })
        const retryBudget = Number.isFinite(rateLimitRetries) ? `${rateLimitAttempt}/${rateLimitRetries}` : `${rateLimitAttempt}/unlimited`
        console.log(`[cooldown] ${filePath}: ${lastError}; waiting ${formatDuration(cooldownMs)} before retry ${retryBudget}`)
        await sleepWithProgress(cooldownMs, `${filePath} rate-limit cooldown`)
        continue
      }

      normalAttempt += 1
      if (normalAttempt < attempts) {
        const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** (normalAttempt - 1)))
        const retryAfterMs = error instanceof HttpResponseError ? error.retryAfterMs : 0
        const jitter = Math.floor(Math.random() * 500)
        const retryDelay = Math.max(exponentialDelay, retryAfterMs) + jitter
        console.log(`[retry] ${filePath}: ${lastError}; retrying in ${retryDelay}ms`)
        await sleep(retryDelay)
      }
    }
  }

  return {
    attempts: requestCount,
    cooldownLevel: 0,
    error: lastError,
    filePath,
    nextRetryAt: null,
    ok: false,
    rateLimited: false,
  }
}

async function warmImages(filePaths) {
  const state = await loadState(filePaths)
  await saveState(state)

  let nextIndex = 0
  let completed = 0
  const failures = []
  let stopReason = null
  const workerCount = Math.min(concurrency, filePaths.length)
  let stateWrite = Promise.resolve()

  function persistState() {
    stateWrite = stateWrite.then(() => saveState(state))
    return stateWrite
  }

  async function worker() {
    while (true) {
      if (stopReason) {
        return
      }

      const index = nextIndex
      nextIndex += 1

      if (index >= filePaths.length) {
        return
      }

      const filePath = filePaths[index]
      const onRateLimit = async (rateLimitResult) => {
        state.files[filePath] = {
          ...(state.files[filePath] || {}),
          attempts: rateLimitResult.attempts,
          cooldownLevel: rateLimitResult.cooldownLevel,
          httpStatus: rateLimitResult.status,
          lastAttemptAt: new Date().toISOString(),
          lastError: rateLimitResult.error,
          nextRetryAt: rateLimitResult.nextRetryAt,
          retryAfterMs: rateLimitResult.retryAfterMs || 0,
          status: 'rate-limited',
        }
        await persistState()
      }
      const result = await warmWithRetries(filePath, state.files[filePath], onRateLimit)
      completed += 1

      state.files[result.filePath] = {
        attempts: result.attempts,
        cacheStatus: result.cacheStatus || '',
        cooldownLevel: result.cooldownLevel || 0,
        lastAttemptAt: new Date().toISOString(),
        lastError: result.error || '',
        nextRetryAt: result.nextRetryAt || null,
        retryAfterMs: result.retryAfterMs || 0,
        servedBy: result.servedBy || '',
        status: result.ok ? 'success' : result.rateLimited ? 'rate-limited' : 'failed',
        httpStatus: result.status || null,
      }
      await persistState()

      if (!result.ok) {
        failures.push(result)
        if (result.rateLimited) {
          stopReason = result
          const retryAt = result.nextRetryAt ? ` Next retry window: ${result.nextRetryAt}.` : ''
          console.error(`[paused] ${result.filePath}: ${result.error}.${retryAt} Pending paths were saved.`)
        } else {
          console.error(`[failed] ${result.filePath}: ${result.error}`)
        }
      }

      if (completed === filePaths.length || completed % 100 === 0) {
        console.log(`[progress] ${completed}/${filePaths.length}`)
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  await stateWrite
  return {
    completed,
    failures: failures.sort((left, right) => left.filePath.localeCompare(right.filePath)),
    stateFile,
    stopReason,
  }
}

async function writeSummary({ completed, failures, filePaths, stateFile: summaryStateFile, stopReason }) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY
  if (!summaryFile) {
    return
  }

  const completedCount = completed ?? filePaths.length
  const succeeded = Math.max(0, completedCount - failures.length)
  const lines = [
    '## jsDelivr image cache warm-up',
    '',
    `- Mode: ${mode}`,
    `- Requested: ${filePaths.length}`,
    `- Completed: ${completedCount}`,
    `- Succeeded: ${succeeded}`,
    `- Failed: ${failures.length}`,
    `- Concurrency: ${concurrency}`,
    `- Minimum request interval: ${minIntervalMs}ms`,
    `- Rate-limit cooldowns: ${Math.ceil(rateLimitCooldownMs / 60_000)} then ${Math.ceil(rateLimitSecondCooldownMs / 60_000)} minute(s)`,
    `- Rate-limit retries: ${Number.isFinite(rateLimitRetries) ? rateLimitRetries : 'unlimited'}`,
  ]

  if (summaryStateFile) {
    lines.push(`- State file: \`${summaryStateFile}\``)
  }

  if (stopReason) {
    lines.push(`- Paused on HTTP ${stopReason.status}; rerun with the failed-only mode.`)
  }

  if (failures.length > 0) {
    lines.push('', '### Failed files', ...failures.map(({ error, filePath }) => `- \`${filePath}\` — ${error}`))
  }

  await appendFile(summaryFile, `${lines.join('\n')}\n`)
}

const filePaths = parseInput(await readStdin())

console.log(`[info] ${mode} run: ${filePaths.length} image file(s) selected`)

if (dryRun) {
  for (const filePath of filePaths) {
    console.log(`[dry-run] ${buildUrl(filePath)}`)
  }
  await writeSummary({ completed: filePaths.length, failures: [], filePaths })
  process.exit(0)
}

if (filePaths.length === 0) {
  console.log('[info] No image files need warming')
  await writeSummary({ completed: 0, failures: [], filePaths })
  process.exit(0)
}

const result = await warmImages(filePaths)
await writeSummary({
  completed: result.completed,
  failures: result.failures,
  filePaths,
  stateFile: result.stateFile,
  stopReason: result.stopReason,
})

if (result.failures.length > 0 || result.stopReason) {
  process.exitCode = 1
}
