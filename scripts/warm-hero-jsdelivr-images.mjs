import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPOSITORY = 'vabe44/31f5d518-epzl-cdn'
const DEFAULT_REF = 'main'
const DEFAULT_CONCURRENCY = 1
const DEFAULT_INTERVAL_MS = 10_000
const DEFAULT_ATTEMPTS = 5
const DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES = 3
const DEFAULT_RATE_LIMIT_SECOND_COOLDOWN_MINUTES = 5
const DEFAULT_RATE_LIMIT_RETRIES = null
const TARGET_FOLDERS = [
  'avatar',
  'hero_cards/full/lb2',
  'hero_cards/full/max',
  'hero_specials',
  'portraits',
]
const IMAGE_EXTENSIONS = new Set(['.avif', '.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp'])
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const helperPath = resolve(repoRoot, '.github/scripts/warm-jsdelivr-images.mjs')

function printHelp() {
  console.log(`Usage: node scripts/warm-hero-jsdelivr-images.mjs [options]

Warms committed jsDelivr images from:
  ${TARGET_FOLDERS.join('\n  ')}

Options:
  --dry-run                  Print selected URLs without requesting them
  --limit <count>            Warm only the first count of selected images
  --concurrency <count>      Maximum simultaneous requests (default: ${DEFAULT_CONCURRENCY})
  --interval-ms <ms>         Minimum delay between request starts (default: ${DEFAULT_INTERVAL_MS})
  --attempts <count>         Attempts per URL, including the first request (default: ${DEFAULT_ATTEMPTS})
  --rate-limit-cooldown-minutes <n>
                             First 403/429 cooldown (default: ${DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES})
  --rate-limit-second-cooldown-minutes <n>
                             Second 403/429 cooldown (default: ${DEFAULT_RATE_LIMIT_SECOND_COOLDOWN_MINUTES})
  --rate-limit-retries <n>   Finite cooldown retries after 403/429; 0 means unlimited (default: unlimited)
  --stop-on-rate-limit       Save state and stop immediately on 403/429
  --ref <git-ref>            Git ref and jsDelivr version (default: ${DEFAULT_REF})
  --retry-failed-only        Retry only files not marked successful in the state file
  --path <repo-relative>     Retry one exact image path; may be repeated
  --state-file <path>        Override the local state file location
  --help                     Show this help
`)
}

function readPositiveOption(args, index, name) {
  const value = args[index + 1]
  const parsed = Number.parseInt(value || '', 10)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} requires a positive integer`)
  }
  return { nextIndex: index + 1, value: parsed }
}

function readNonNegativeOption(args, index, name) {
  const value = args[index + 1]
  const parsed = Number.parseInt(value || '', 10)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} requires a non-negative integer`)
  }
  return { nextIndex: index + 1, value: parsed }
}

function parseArguments(args) {
  const options = {
    attempts: DEFAULT_ATTEMPTS,
    concurrency: DEFAULT_CONCURRENCY,
    dryRun: false,
    intervalMs: DEFAULT_INTERVAL_MS,
    limit: null,
    paths: [],
    rateLimitCooldownMinutes: DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES,
    rateLimitSecondCooldownMinutes: DEFAULT_RATE_LIMIT_SECOND_COOLDOWN_MINUTES,
    rateLimitRetries: DEFAULT_RATE_LIMIT_RETRIES,
    ref: DEFAULT_REF,
    retryFailedOnly: false,
    stateFile: null,
    stopOnRateLimit: false,
  }

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]

    if (argument === '--help') {
      printHelp()
      process.exit(0)
    }

    if (argument === '--dry-run') {
      options.dryRun = true
      continue
    }

    if (argument === '--retry-failed-only') {
      options.retryFailedOnly = true
      continue
    }

    if (argument === '--limit') {
      const result = readPositiveOption(args, index, argument)
      options.limit = result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--concurrency') {
      const result = readPositiveOption(args, index, argument)
      options.concurrency = result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--attempts') {
      const result = readPositiveOption(args, index, argument)
      options.attempts = result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--rate-limit-cooldown-minutes') {
      const result = readNonNegativeOption(args, index, argument)
      options.rateLimitCooldownMinutes = result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--rate-limit-retries') {
      const result = readNonNegativeOption(args, index, argument)
      options.rateLimitRetries = result.value === 0 ? null : result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--rate-limit-second-cooldown-minutes') {
      const result = readNonNegativeOption(args, index, argument)
      options.rateLimitSecondCooldownMinutes = result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--stop-on-rate-limit') {
      options.stopOnRateLimit = true
      continue
    }

    if (argument === '--interval-ms') {
      const result = readNonNegativeOption(args, index, argument)
      options.intervalMs = result.value
      index = result.nextIndex
      continue
    }

    if (argument === '--ref') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('--ref requires a git ref')
      }
      options.ref = value
      index += 1
      continue
    }

    if (argument === '--path') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('--path requires a repository-relative image path')
      }
      options.paths.push(value)
      index += 1
      continue
    }

    if (argument === '--state-file') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('--state-file requires a path')
      }
      options.stateFile = resolve(repoRoot, value)
      index += 1
      continue
    }

    throw new Error(`Unknown option: ${argument}`)
  }

  return options
}

function runGit(args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []

    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.on('error', rejectPromise)
    child.on('close', (code) => {
      const errorText = Buffer.concat(stderr).toString('utf8').trim()
      if (code !== 0) {
        rejectPromise(new Error(errorText || `git exited with code ${code}`))
        return
      }
      resolvePromise(Buffer.concat(stdout))
    })
  })
}

function isImagePath(filePath) {
  const dotIndex = filePath.lastIndexOf('.')
  return dotIndex !== -1 && IMAGE_EXTENSIONS.has(filePath.slice(dotIndex).toLowerCase())
}

function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\/+/, '')
}

function isTargetPath(filePath) {
  return TARGET_FOLDERS.some((folder) => filePath === folder || filePath.startsWith(`${folder}/`))
}

function defaultStateFile(ref) {
  const key = createHash('sha1').update(`${repoRoot}\0${REPOSITORY}\0${ref}`).digest('hex').slice(0, 12)
  const safeRef = ref.replace(/[^a-zA-Z0-9._-]+/g, '_')
  return resolve(tmpdir(), 'empuzzled-cdn-jsdelivr-warm', `${safeRef}-${key}.json`)
}

async function loadState(stateFile) {
  try {
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    if (!state || typeof state !== 'object' || !state.files || typeof state.files !== 'object') {
      throw new Error('state file has an invalid format')
    }
    return state
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`state file does not exist: ${stateFile}`)
    }
    throw new Error(`could not read state file ${stateFile}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function loadOrCreateState(stateFile, ref) {
  try {
    return await loadState(stateFile)
  } catch (error) {
    if (!error.message.startsWith('state file does not exist:')) {
      throw error
    }

    return {
      version: 1,
      repository: REPOSITORY,
      jsdelivrVersion: ref,
      updatedAt: new Date().toISOString(),
      files: {},
    }
  }
}

async function saveState(stateFile, state) {
  state.updatedAt = new Date().toISOString()
  await mkdir(dirname(stateFile), { recursive: true })
  const temporaryFile = `${stateFile}.${process.pid}.tmp`
  await writeFile(temporaryFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(temporaryFile, stateFile)
}

async function ensureStateCoverage(stateFile, filePaths, ref) {
  const state = await loadOrCreateState(stateFile, ref)
  for (const filePath of filePaths) {
    if (!state.files[filePath]) {
      state.files[filePath] = { status: 'unseen' }
    }
  }
  await saveState(stateFile, state)
}

async function getCommittedImagePaths(ref) {
  const output = await runGit([
    'ls-tree',
    '-r',
    '--name-only',
    '-z',
    ref,
    '--',
    ...TARGET_FOLDERS,
  ])

  return [...new Set(output.toString('utf8').split('\0').filter(Boolean).filter(isImagePath))].sort()
}

function runWarmer(filePaths, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const helperArguments = options.dryRun ? ['--dry-run'] : []
    const child = spawn(process.execPath, [helperPath, ...helperArguments], {
      cwd: repoRoot,
      env: {
        ...process.env,
        JSDELIVR_REPO: REPOSITORY,
        JSDELIVR_VERSION: options.ref,
        WARM_ATTEMPTS: String(options.attempts),
        WARM_CONCURRENCY: String(options.concurrency),
        WARM_MIN_INTERVAL_MS: String(options.intervalMs),
        WARM_RATE_LIMIT_COOLDOWN_MS: String(options.rateLimitCooldownMinutes * 60_000),
        WARM_RATE_LIMIT_SECOND_COOLDOWN_MS: String(options.rateLimitSecondCooldownMinutes * 60_000),
        WARM_RATE_LIMIT_RETRIES: options.rateLimitRetries === null ? 'unlimited' : String(options.rateLimitRetries),
        WARM_STATE_FILE: options.stateFile,
        WARM_STOP_ON_RATE_LIMIT: options.stopOnRateLimit ? '1' : '0',
        WARM_MODE: `targeted-${options.ref}`,
      },
      stdio: ['pipe', 'inherit', 'inherit'],
    })

    const stopChild = () => child.kill()
    process.once('SIGINT', stopChild)
    process.once('SIGTERM', stopChild)

    child.on('error', (error) => {
      process.removeListener('SIGINT', stopChild)
      process.removeListener('SIGTERM', stopChild)
      rejectPromise(error)
    })
    child.on('close', (code, signal) => {
      process.removeListener('SIGINT', stopChild)
      process.removeListener('SIGTERM', stopChild)

      if (signal) {
        resolvePromise(1)
        return
      }

      resolvePromise(code ?? 1)
    })

    child.stdin.end(`${filePaths.join('\0')}\0`)
  })
}

try {
  const options = parseArguments(process.argv.slice(2))
  options.stateFile = options.stateFile || defaultStateFile(options.ref)
  const filePaths = await getCommittedImagePaths(options.ref)
  const explicitPaths = [...new Set(options.paths.map(normalizePath))]

  for (const filePath of explicitPaths) {
    if (!isImagePath(filePath) || !isTargetPath(filePath)) {
      throw new Error(`path is outside the configured image folders or is not an image: ${filePath}`)
    }
    if (!filePaths.includes(filePath)) {
      throw new Error(`path is not committed at ref ${options.ref}: ${filePath}`)
    }
  }

  let savedState = null
  if (options.retryFailedOnly) {
    savedState = await loadState(options.stateFile)
  } else if (!options.dryRun) {
    await ensureStateCoverage(options.stateFile, filePaths, options.ref)
  }

  let selectedPaths
  if (explicitPaths.length > 0) {
    selectedPaths = explicitPaths
  } else if (options.retryFailedOnly) {
    selectedPaths = filePaths.filter((filePath) => ['failed', 'rate-limited', 'pending'].includes(savedState.files[filePath]?.status))
  } else {
    selectedPaths = filePaths
  }

  const unboundedSelectedCount = selectedPaths.length
  if (options.limit !== null) {
    selectedPaths = selectedPaths.slice(0, options.limit)
  }

  console.log(`[info] Ref: ${options.ref}`)
  console.log(`[info] Selected ${selectedPaths.length} image(s) from ${TARGET_FOLDERS.length} target folders`)
  console.log(`[info] State file: ${options.stateFile}`)
  const rateLimitRetryPolicy = options.rateLimitRetries === null ? 'retry indefinitely' : `retry ${options.rateLimitRetries} time(s)`
  console.log(`[info] Rate-limit policy: ${options.stopOnRateLimit ? 'stop immediately' : `wait ${options.rateLimitCooldownMinutes} then ${options.rateLimitSecondCooldownMinutes} minute(s), then ${rateLimitRetryPolicy}`}`)

  if (options.retryFailedOnly) {
    console.log(`[info] Retry-failed-only selected ${unboundedSelectedCount} pending/failed image(s)`)
  }

  if (options.limit !== null && options.limit < filePaths.length) {
    console.log(`[info] Limit applied: ${options.limit} of ${unboundedSelectedCount}`)
  }

  if (!options.dryRun && selectedPaths.length > 1) {
    const minimumSeconds = ((selectedPaths.length - 1) * options.intervalMs) / 1_000
    const pacingEstimate = minimumSeconds < 60
      ? `${minimumSeconds.toFixed(1)} second(s)`
      : `${(minimumSeconds / 60).toFixed(1)} minute(s)`
    console.log(`[info] Minimum pacing time before download/retry overhead: about ${pacingEstimate}`)
  }

  if (selectedPaths.length === 0) {
    console.log('[info] No pending or failed images remain in the state file')
    process.exitCode = 0
  } else {
    process.exitCode = await runWarmer(selectedPaths, options)
  }
} catch (error) {
  console.error(`[error] ${error instanceof Error ? error.message : String(error)}`)
  console.error('Use --help for usage.')
  process.exitCode = 1
}
