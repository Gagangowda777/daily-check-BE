import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Inbox documents are written to a private uploads folder, never into MongoDB.
// The database keeps only a random key and the file's metadata, and every link
// handed to the browser is short-lived and signed.
const STORE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'uploads',
  'inbox-files'
)

const LINK_SECRET =
  process.env.FILE_URL_SECRET || process.env.JWT_SECRET || 'daily-check-file-links'
const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000

export const INBOX_FILE_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
}

const KEY_PATTERN = /^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/i

const sign = (key, expires) =>
  crypto.createHmac('sha256', LINK_SECRET).update(`${key}:${expires}`).digest('hex')

export async function saveInboxFile(buffer, extension) {
  await fs.mkdir(STORE_DIR, { recursive: true })
  const key = `${crypto.randomUUID()}.${extension.toLowerCase()}`
  await fs.writeFile(path.join(STORE_DIR, key), buffer, { flag: 'wx' })
  return key
}

export function inboxFileUrl(key) {
  const expires = Date.now() + LINK_TTL_MS
  return `/api/files/inbox/${key}?exp=${expires}&sig=${sign(key, expires)}`
}

export function verifyInboxFile(key, expires, signature) {
  if (!KEY_PATTERN.test(String(key || ''))) return false
  const expiry = Number(expires)
  if (!Number.isFinite(expiry) || expiry < Date.now()) return false
  const expected = Buffer.from(sign(key, expiry))
  const given = Buffer.from(String(signature || ''))
  return expected.length === given.length && crypto.timingSafeEqual(expected, given)
}

export const inboxFilePath = (key) => path.join(STORE_DIR, path.basename(String(key)))
