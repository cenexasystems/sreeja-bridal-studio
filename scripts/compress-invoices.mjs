#!/usr/bin/env node
import dotenv from 'dotenv'
import { createClient } from '@supabase/supabase-js'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile, unlink, access } from 'node:fs/promises'
import path from 'node:path'

dotenv.config({ path: '.env.local' })

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const limitArg = process.argv.find(value => value.startsWith('--limit='))
const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : Infinity
if (Number.isNaN(limit) || limit < 1) throw new Error('--limit must be a positive integer')

const url = process.env.SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !serviceKey) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.')

const supabase = createClient(url, serviceKey, { auth: { persistSession: false } })
const backupRoot = path.resolve('invoice-backup')
const workRoot = path.resolve('.invoice-compress-work')
const processedPath = path.resolve('processed.json')
const gs = process.platform === 'win32' ? 'gswin64c' : 'gs'

async function listAll(prefix = '') {
  const objects = []
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await supabase.storage.from('invoices').list(prefix, { limit: 100, offset, sortBy: { column: 'name', order: 'asc' } })
    if (error) throw error
    for (const entry of data || []) {
      const objectPath = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.id === null) objects.push(...await listAll(objectPath))
      else if (entry.name.toLowerCase().endsWith('.pdf')) objects.push({ path: objectPath, metadata: entry.metadata || {} })
    }
    if (!data || data.length < 100) break
  }
  return objects
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', windowsHide: true })
  if (result.error) throw new Error(`Unable to run ${command}: ${result.error.message}`)
  return result
}

function pdfInfo(file) {
  const result = run('pdfinfo', [file])
  if (result.status !== 0) return null
  const pages = Number(result.stdout.match(/^Pages:\s+(\d+)/m)?.[1] || 0)
  return pages > 0 ? pages : null
}

const objects = await listAll()
await mkdir(backupRoot, { recursive: true })
const localByPath = new Map()

// Backup every object before any compression or upload. A failed backup aborts the run.
let backupIndex = 0
let backupFailure
async function backupWorker() {
  while (!backupFailure) {
    const object = objects[backupIndex++]
    if (!object) return
    try {
  const backupFile = path.join(backupRoot, ...object.path.split('/'))
  await mkdir(path.dirname(backupFile), { recursive: true })
  let alreadyBackedUp = false
  try {
    await access(backupFile)
    const existingBackup = await readFile(backupFile)
    if (existingBackup.subarray(0, 4).toString() !== '%PDF') throw new Error(`Existing backup is not a valid PDF: ${backupFile}`)
    alreadyBackedUp = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!alreadyBackedUp) {
    const { data, error } = await supabase.storage.from('invoices').download(object.path)
    if (error || !data) throw new Error(`Backup failed for ${object.path}: ${error?.message || 'empty download'}`)
    const bytes = Buffer.from(await data.arrayBuffer())
    if (bytes.subarray(0, 4).toString() !== '%PDF') throw new Error(`Backup failed for ${object.path}: downloaded content is not a PDF`)
    await writeFile(backupFile, bytes, { flag: 'wx' })
  }
  localByPath.set(object.path, backupFile)
    } catch (error) {
      backupFailure ||= error
    }
  }
}
await Promise.all(Array.from({ length: Math.min(8, objects.length) }, () => backupWorker()))
if (backupFailure) throw new Error(`Backup phase failed; no invoices were uploaded: ${backupFailure.message}`)
console.log(`Untouched backups saved for ${objects.length} PDFs in ${backupRoot}`)

let processed = new Set()
try { processed = new Set(JSON.parse(await readFile(processedPath, 'utf8'))) } catch (error) {
  if (error.code !== 'ENOENT') throw new Error(`Could not read ${processedPath}: ${error.message}`)
}
const pending = objects.filter(object => !processed.has(object.path))
const work = pending.slice(0, limit)
await mkdir(workRoot, { recursive: true })

let beforeTotal = 0
let afterTotal = 0
let savedTotal = 0
let changed = 0
let uncompressed = 0
const outcomes = []

for (const object of work) {
  const source = localByPath.get(object.path)
  const sourceBytes = await readFile(source)
  const input = path.join(workRoot, 'in.pdf')
  const output = path.join(workRoot, 'out.pdf')
  await writeFile(input, sourceBytes)
  try { await unlink(output) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const gsResult = run(gs, [
    '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.4', '-dPDFSETTINGS=/ebook',
    '-dDownsampleColorImages=true', '-dColorImageResolution=110',
    '-dAutoFilterColorImages=false', '-dColorImageFilter=/DCTEncode',
    '-dNOPAUSE', '-dQUIET', '-dBATCH', `-sOutputFile=${output}`, input,
  ])
  let candidate
  try { candidate = await readFile(output) } catch { candidate = null }
  const valid = gsResult.status === 0 && candidate && candidate.subarray(0, 4).toString() === '%PDF' && pdfInfo(output)
  const useCandidate = Boolean(valid && candidate.length < sourceBytes.length)
  const resultingBytes = useCandidate ? candidate : sourceBytes
  beforeTotal += sourceBytes.length
  afterTotal += resultingBytes.length
  savedTotal += sourceBytes.length - resultingBytes.length
  if (useCandidate) changed += 1
  else uncompressed += 1
  const record = { path: object.path, before: sourceBytes.length, estimatedAfter: resultingBytes.length, compressed: useCandidate, gsSucceeded: gsResult.status === 0 }
  outcomes.push(record)
  console.log(`${dryRun ? '[dry-run] ' : ''}${object.path}: ${formatSize(sourceBytes.length)} -> ${formatSize(resultingBytes.length)}${useCandidate ? '' : ' (unchanged)'}`)

  if (!dryRun) {
    if (useCandidate) {
      const { error } = await supabase.storage.from('invoices').upload(object.path, candidate, { upsert: true, contentType: 'application/pdf' })
      if (error) throw new Error(`Upload failed for ${object.path}: ${error.message}`)
    }
    processed.add(object.path)
    await writeFile(processedPath, `${JSON.stringify([...processed].sort(), null, 2)}\n`)
  }
}

console.log(`\nSummary (${dryRun ? 'dry run' : 'run'}): ${work.length} files processed; ${formatSize(beforeTotal)} before; ${formatSize(afterTotal)} after; ${formatSize(savedTotal)} saved; ${changed} compressed; ${uncompressed} unchanged or not smaller.`)
if (work.length < pending.length) console.log(`${pending.length - work.length} files remain. Resume with another run; processed.json prevents duplicate work.`)
if (outcomes.some(item => !item.gsSucceeded)) console.log('One or more Ghostscript commands returned an error; those files were left unchanged.')

function formatSize(bytes) { return `${(bytes / 1024 / 1024).toFixed(2)} MB` }
