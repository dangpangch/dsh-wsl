/**
 * Runs with the WSL distribution's Node. Reads a daemon artifact from stdin
 * and atomically installs it at an expected digest path. It speaks no DSH
 * protocol and performs no file or process operations for tools.
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

const MAX_BYTES = 16 * 1024 * 1024
const [target, expected] = process.argv.slice(-2)

function fail(message) {
  process.stderr.write(`dsh-desktop-wsl daemon stage: ${message}\n`)
  process.exit(1)
}

if (typeof target !== 'string' || !isAbsolute(target)) fail('target must be an absolute Linux path')
if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/u.test(expected)) fail('expected digest must be a lowercase SHA-256')

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function existingDigest() {
  try {
    const stat = lstatSync(target)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    return sha256(readFileSync(target))
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

const chunks = []
let total = 0
for await (const chunk of process.stdin) {
  total += chunk.length
  if (total > MAX_BYTES) fail(`artifact exceeds ${MAX_BYTES} bytes`)
  chunks.push(chunk)
}
const artifact = Buffer.concat(chunks, total)
const actual = sha256(artifact)
if (actual !== expected) fail(`artifact digest mismatch: expected ${expected}, received ${actual}`)

try {
  if (existingDigest() === expected) {
    process.stdout.write(`${JSON.stringify({ status: 'reused', path: target })}\n`)
    process.exit(0)
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(target), `.daemon-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  let temporaryExists = false
  try {
    writeFileSync(temporary, artifact, { flag: 'wx', mode: 0o600 })
    temporaryExists = true
    renameSync(temporary, target)
    temporaryExists = false
  } finally {
    if (temporaryExists) rmSync(temporary, { force: true })
  }
  process.stdout.write(`${JSON.stringify({ status: 'staged', path: target, bytes: artifact.length })}\n`)
} catch (error) {
  fail(`cannot install daemon artifact: ${error instanceof Error ? error.message : String(error)}`)
}

