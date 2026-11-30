import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPOSITORY = 'vabe44/31f5d518-epzl-cdn'
const DEFAULT_REF = 'main'
const DEFAULT_CONCURRENCY = 2
const DEFAULT_INTERVAL_MS = 500
const DEFAULT_ATTEMPTS = 5
const TARGET_FOLDERS = [
  'hero_cards/full/lb2',
  'hero_cards/full/max',
  'hero_specials',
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
  --ref <git-ref>            Git ref and jsDelivr version (default: ${DEFAULT_REF})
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
    ref: DEFAULT_REF,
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
  const filePaths = await getCommittedImagePaths(options.ref)
  const selectedPaths = options.limit === null ? filePaths : filePaths.slice(0, options.limit)

  console.log(`[info] Ref: ${options.ref}`)
  console.log(`[info] Selected ${selectedPaths.length} image(s) from ${TARGET_FOLDERS.length} target folders`)

  if (options.limit !== null && options.limit < filePaths.length) {
    console.log(`[info] Limit applied: ${options.limit} of ${filePaths.length}`)
  }

  if (!options.dryRun && selectedPaths.length > 1) {
    const minimumSeconds = ((selectedPaths.length - 1) * options.intervalMs) / 1_000
    const pacingEstimate = minimumSeconds < 60
      ? `${minimumSeconds.toFixed(1)} second(s)`
      : `${(minimumSeconds / 60).toFixed(1)} minute(s)`
    console.log(`[info] Minimum pacing time before download/retry overhead: about ${pacingEstimate}`)
  }

  process.exitCode = await runWarmer(selectedPaths, options)
} catch (error) {
  console.error(`[error] ${error instanceof Error ? error.message : String(error)}`)
  console.error('Use --help for usage.')
  process.exitCode = 1
}
