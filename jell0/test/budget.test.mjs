// Dollar budget, pricing, usage recording, and the 429 shapes.
// Fake env with an in-memory SQLite D1. No network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import worker from '../src/index.js'
import { MODELS_BY_ID } from '../src/catalog.js'
import { priceUsd, estimateCall, utcBuckets, DEFAULT_HOURLY_USD, DEFAULT_DAILY_USD } from '../src/usage.js'
import { clearKeyCache } from '../src/keys.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const GLM53 = '@cf/zai-org/glm-5.3'
const GEMMA = '@cf/google/gemma-4-26b-a4b-it'
const ADMIN = 'jell0-admin-v2.budget-admin-token-0123456789abcdef-0123456789'
const KV_KEY = 'budget-kv-key-aaaaaaaaaaaaaaaa'
const UNIVERSAL = 'budget-universal-key-bbbbbbbbbbbb'
const h = s => createHash('sha256').update(s).digest('hex')
const bearer = k => ({ Authorization: 'Bearer ' + k })

function d1() {
  const db = new DatabaseSync(':memory:')
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } } },
  })
  return { raw: db, prepare: sql => stmt(sql) }
}

function makeEnv({ ai, hourly = '2.00', daily = '10.00', db } = {}) {
  const store = new Map([
    ['key:' + h(KV_KEY), JSON.stringify({ id: 'k-budget', label: 'budget', hint: KV_KEY.slice(-4), created: '2026-12-29T00:00:00.000Z' })],
    ['key:' + h(UNIVERSAL), JSON.stringify({ id: 'universal', label: 'universal (all editor projects and agents)', hint: UNIVERSAL.slice(-4), created: '2026-11-08T15:59:41Z' })],
  ])
  const aiCalls = []
  const usage = db || d1()
  const env = {
    JELL0_ADMIN_TOKEN: ADMIN,
    JELL0_HOURLY_USD: hourly,
    JELL0_DAILY_USD: daily,
    JELL0_MIRROR_COST_LEDGER: '0',
    AI: {
      async run(id, input) {
        aiCalls.push({ id, input })
        return ai ? ai(id, input, aiCalls.length) : {
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }
      },
    },
    JELL0_CONFIG: {
      async get(k) { return store.has(k) ? store.get(k) : null },
      async put(k, v) { store.set(k, v) },
      async delete(k) { store.delete(k) },
      async list({ prefix = '' } = {}) {
        return { keys: [...store.keys()].filter(n => n.startsWith(prefix)).map(name => ({ name, metadata: JSON.parse(store.get(name)) })), list_complete: true }
      },
    },
    JELL0_DB: usage,
    JELL0_IP_LIMIT: { async limit() { return { success: true } } },
    JELL0_KEY_LIMIT: { async limit() { return { success: true } } },
  }
  return { env, aiCalls, db: usage }
}

function req(path, { method = 'GET', body, headers = {} } = {}) {
  return new Request('https://jell0-router.example.workers.dev' + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const CHAT = { model: 'glm-5.3', max_tokens: 16, messages: [{ role: 'user', content: 'hello there' }] }
const MSG = { model: 'claude-opus-4-1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }

test('pricing: catalog rates, cached input, and the up-front estimate', () => {
  const glm = MODELS_BY_ID[GLM53]
  assert.equal(priceUsd(glm, { prompt_tokens: 1e6, completion_tokens: 0 }), 1.4)
  assert.equal(priceUsd(glm, { prompt_tokens: 0, completion_tokens: 1e6 }), 4.4)
  assert.equal(priceUsd(glm, { prompt_tokens: 1e6, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 1e6 } }), 0.26)
  const gemma = MODELS_BY_ID[GEMMA]
  assert.equal(priceUsd(gemma, { prompt_tokens: 1e6, completion_tokens: 1e6 }), 0.4)
  const est = estimateCall(glm, CHAT)
  assert.ok(est.usage.prompt_tokens > 0)
  assert.equal(est.usage.completion_tokens, 16)
  assert.ok(est.usd > 0)
  assert.equal(DEFAULT_HOURLY_USD, 2)
  assert.equal(DEFAULT_DAILY_USD, 10)
  const buckets = utcBuckets(Date.parse('2026-12-29T15:04:05Z'))
  assert.equal(buckets.hour, '2026-12-29T15')
  assert.equal(buckets.day, '2026-12-29')
})

test('usage recording: a successful call writes key, model, tokens and reconciled USD', async () => {
  clearKeyCache()
  const { env, db, aiCalls } = makeEnv()
  const r = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body: CHAT, headers: bearer(KV_KEY) }), env)
  assert.equal(r.status, 200)
  assert.equal(aiCalls.length, 1)
  const rows = db.raw.prepare('SELECT key_id, model, prompt_tokens, completion_tokens, usd, estimated, hour_utc, day_utc FROM jell0_usage').all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].key_id, 'k-budget')
  assert.equal(rows[0].model, GLM53)
  assert.equal(rows[0].prompt_tokens, 10)
  assert.equal(rows[0].completion_tokens, 4)
  assert.equal(rows[0].estimated, 0)
  const want = priceUsd(MODELS_BY_ID[GLM53], { prompt_tokens: 10, completion_tokens: 4 })
  assert.ok(Math.abs(rows[0].usd - want) < 1e-12)
  const hour = db.raw.prepare("SELECT usd FROM jell0_spend WHERE kind = 'hour'").get()
  assert.ok(Math.abs(hour.usd - want) < 1e-12)
})

test('usage recording: the universal key is stored as universal', async () => {
  clearKeyCache()
  const { env, db } = makeEnv()
  const r = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body: CHAT, headers: bearer(UNIVERSAL) }), env)
  assert.equal(r.status, 200)
  assert.equal(db.raw.prepare('SELECT key_id FROM jell0_usage').get().key_id, 'universal')
})

test('budget: over the hourly cap, OpenAI chat returns 429 with Retry-After and no model call', async () => {
  clearKeyCache()
  const { env, aiCalls } = makeEnv({ hourly: '0.0000001' })
  const r = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body: CHAT, headers: bearer(KV_KEY) }), env)
  assert.equal(r.status, 429)
  assert.ok(Number(r.headers.get('Retry-After')) >= 1)
  const j = await r.json()
  assert.equal(j.error.type, 'rate_limit_exceeded')
  assert.equal(j.error.code, 'budget_exceeded')
  assert.match(j.error.message, /hour budget/)
  assert.equal(aiCalls.length, 0)
})

test('budget: over the daily cap, Anthropic /v1/messages returns 429 in Anthropic shape', async () => {
  clearKeyCache()
  const { env, aiCalls } = makeEnv({ daily: '0.0000001' })
  const r = await worker.fetch(req('/v1/messages', { method: 'POST', body: MSG, headers: bearer(KV_KEY) }), env)
  assert.equal(r.status, 429)
  assert.ok(Number(r.headers.get('Retry-After')) >= 1)
  const j = await r.json()
  assert.equal(j.type, 'error')
  assert.equal(j.error.type, 'rate_limit_error')
  assert.match(j.error.message, /day budget/)
  assert.equal(aiCalls.length, 0)
})

test('budget: a call that fits is allowed, then the next call is refused once spend reaches the cap', async () => {
  clearKeyCache()
  const first = estimateCall(MODELS_BY_ID[GEMMA], { model: 'gemma', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] })
  const { env, aiCalls } = makeEnv({
    hourly: String(first.usd + 0.0000001),
    ai: () => ({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    }),
  })
  const body = { model: 'gemma', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }
  const a = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body, headers: bearer(KV_KEY) }), env)
  assert.equal(a.status, 200)
  const b = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body, headers: bearer(KV_KEY) }), env)
  // After reconcile the first call is cheaper than the reservation, so a second
  // reservation of the same size may still fit. Fill the hour instead.
  if (b.status === 200) {
    const { hour } = utcBuckets()
    env.JELL0_DB.raw.prepare("UPDATE jell0_spend SET usd = ? WHERE kind = 'hour' AND bucket = ?").run(Number(env.JELL0_HOURLY_USD), hour)
    const c = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body, headers: bearer(KV_KEY) }), env)
    assert.equal(c.status, 429)
    assert.equal(aiCalls.length, 2)
  } else {
    assert.equal(b.status, 429)
    assert.equal(aiCalls.length, 1)
  }
})

test('GET /usage: admin only; this hour and today by key and model', async () => {
  clearKeyCache()
  const { env } = makeEnv()
  assert.equal((await worker.fetch(req('/usage'), env)).status, 401)
  assert.equal((await worker.fetch(req('/usage', { headers: bearer(KV_KEY) }), env)).status, 401)
  await worker.fetch(req('/v1/chat/completions', { method: 'POST', body: CHAT, headers: bearer(UNIVERSAL) }), env)
  const r = await worker.fetch(req('/usage', { headers: bearer(ADMIN) }), env)
  assert.equal(r.status, 200)
  const j = await r.json()
  assert.equal(j.ok, true)
  assert.equal(j.hour.limit, 2)
  assert.equal(j.day.limit, 10)
  assert.ok(j.hour.usd > 0)
  assert.equal(j.hour.by_key[0].id, 'universal')
  assert.equal(j.hour.by_model[0].id, GLM53)
  assert.equal(j.day.by_key[0].id, 'universal')
})

test('migration: usage tables and spend totals are in the SQL file', () => {
  const sql = readFileSync(join(HERE, '..', 'migrations', '0001_jell0_usage.sql'), 'utf8')
  assert.match(sql, /CREATE TABLE IF NOT EXISTS jell0_usage/)
  assert.match(sql, /CREATE TABLE IF NOT EXISTS jell0_spend/)
  assert.match(sql, /key_id/)
  assert.match(sql, /hour_utc/)
  assert.match(sql, /day_utc/)
})

test('ledger mirror stays off unless the var is 1, and wrangler keeps the binding commented out', async () => {
  const toml = readFileSync(join(HERE, '..', 'wrangler.toml'), 'utf8')
  assert.match(toml, /JELL0_MIRROR_COST_LEDGER = "0"/)
  assert.match(toml, /# binding = "COST_LEDGER"/)
  assert.ok(!/^binding = "COST_LEDGER"/m.test(toml))
  assert.ok(!/database_id = "e2dcd27b/.test(toml), 'must not wire a real leafylink database id')
  clearKeyCache()
  let wrote = 0
  const { env } = makeEnv()
  env.COST_LEDGER = { prepare() { wrote++; return { bind() { return { async run() { wrote++ } } } } } }
  const r = await worker.fetch(req('/v1/chat/completions', { method: 'POST', body: CHAT, headers: bearer(KV_KEY) }), env)
  assert.equal(r.status, 200)
  assert.equal(wrote, 0)
})
