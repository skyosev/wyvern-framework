#!/usr/bin/env node
// Checks that Node can run the TypeScript files of a compiler configuration as they are, without a build.
import { execFile, spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { availableParallelism } from 'node:os'
import { relative, sep } from 'node:path'
import { promisify } from 'node:util'

// Otherwise every run prints that stripTypeScriptTypes is experimental.
process.removeAllListeners('warning')

const LONGEST_FILE_LIST = 64 * 1024 * 1024
const root = realpathSync(process.cwd())

const [project] = process.argv.slice(2)
if (project === undefined) stop('Usage: laravel-syntax <tsconfig>')

const files = await listFiles(project)
if (files.length === 0) stop(`${project} names no TypeScript file in ${root}.`)

const problems = new Map<string, string>()
const queue = files.values()
await Promise.all(
  Array.from({ length: availableParallelism() }, async () => {
    for (const file of queue) {
      const problem = await findProblem(file)
      if (problem !== undefined) problems.set(file, problem)
    }
  }),
)
for (const file of files) {
  const problem = problems.get(file)
  if (problem !== undefined) console.error(`${relative(root, file)}: ${problem}`)
}
if (problems.size > 0) process.exitCode = 1

/** The compiler gives the list, so that the configuration is the only place that names the files. */
async function listFiles(configuration: string): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)('tsc', ['-p', configuration, '--listFilesOnly'], {
      maxBuffer: LONGEST_FILE_LIST,
    })
    return stdout.split(/\r?\n/).filter(isOwnTypeScript)
  } catch (error) {
    const { stdout = '', stderr = '', message } = error as Error & { stdout?: string; stderr?: string }
    return stop(stdout + stderr || message)
  }
}

function isOwnTypeScript(file: string): boolean {
  const isOwn = file.startsWith(root + sep) && !file.slice(root.length).split(sep).includes('node_modules')
  return isOwn && /\.(?:[mc]?ts|tsx)$/.test(file) && !/\.d\.[mc]?ts$/.test(file)
}

async function findProblem(file: string): Promise<string | undefined> {
  if (file.endsWith('.tsx')) return 'Node cannot run a .tsx file.'
  try {
    return await parse(stripTypeScriptTypes(readFileSync(file, 'utf8')))
  } catch (error) {
    return String(error)
  }
}

/**
 * Parses the text without its types, as it will run. `node --check file.ts` is not enough: it accepts any file that
 * starts with an import, even one with a syntax error.
 */
function parse(source: string): Promise<string | undefined> {
  const { promise, resolve, reject } = Promise.withResolvers<string | undefined>()
  const child = spawn(process.execPath, ['--check', '--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'pipe'] })
  let output = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk))
  child.on('error', reject)
  child.on('close', (status) => {
    if (status === 0) resolve(undefined)
    else resolve(output.split('\n').find((line) => line.startsWith('SyntaxError')) ?? output)
  })
  child.stdin.on('error', reject)
  child.stdin.end(source)
  return promise
}

function stop(message: string): never {
  console.error(message)
  process.exit(1)
}
