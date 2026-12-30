// Dollar budgets and usage recording for jell0. Every Workers AI call is
// priced from the catalog, reserved against the UTC hour and day caps before
// env.AI.run, then reconciled with the tokens the model actually billed.
// Totals live in jell0's own D1 (binding JELL0_DB). Optional mirror to the
// main leafylink cost_ledger is off unless JELL0_MIRROR_COST_LEDGER is "1"
// and a COST_LEDGER binding is present.

import { MODELS_BY_ID, estimateTokens, outputBudget } from './catalog.js'

export const DEFAULT_HOURLY_USD = 2
export const DEFAULT_DAILY_USD = 10

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jell0_usage (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    hour_utc TEXT NOT NULL,
    day_utc TEXT NOT NULL,
    key_id TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    usd REAL NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS jell0_usage_hour ON jell0_usage(hour_utc)`,
  `CREATE INDEX IF NOT EXISTS jell0_usage_day ON jell0_usage(day_utc)`,
  `CREATE INDEX IF NOT EXISTS jell0_usage_key_hour ON jell0_usage(key_id, hour_utc)`,
  `CREATE TABLE IF NOT EXISTS jell0_spend (
    kind TEXT NOT NULL,
    bucket TEXT NOT NULL,
    usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, bucket)
  )`,
]

const schemaReady = new WeakSet()

export function utcBuckets(nowMs = Date.now()) {
  const iso = new Date(nowMs).toISOString()
  return { hour: iso.slice(0, 13), day: iso.slice(0, 10) }
}

export function retryAfterSeconds(kind, nowMs = Date.now()) {
  const d = new Date(nowMs)
  const next = kind === 'day'
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
    : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1)
  return Math.max(1, Math.ceil((next - nowMs) / 1000))
}

function money(n) {
  const x = Number(n)
  return Number.isFinite(x) ? x : 0
}

function limitOf(raw, fallback) {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function budgetsOf(env = {}) {
  return {
    hourly: limitOf(env.JELL0_HOURLY_USD, DEFAULT_HOURLY_USD),
    daily: limitOf(env.JELL0_DAILY_USD, DEFAULT_DAILY_USD),
  }
}

function cachedOf(usage = {}) {
  const d = usage.prompt_tokens_details || usage.input_tokens_details || {}
  const n = Number(d.cached_tokens ?? d.cache_read_input_tokens ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// USD for one call. Prices in the catalog are USD per million tokens.
// Cached input uses price.cached when the catalog lists it, else the input price.
export function priceUsd(model, usage = {}) {
  const price = model && model.price ? model.price : { in: 0, cached: null, out: 0 }
  const prompt = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0)
  const completion = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0)
  const cached = Math.min(prompt, cachedOf(usage))
  const uncached = prompt - cached
  const cachedRate = price.cached != null ? price.cached : price.in
  return (uncached * price.in + cached * cachedRate + completion * price.out) / 1e6
}

// Up-front reservation: estimated prompt tokens plus the output budget this
// request will send (max_tokens, capped). Reconciled with actual usage later.
export function estimateCall(model, chatBody = {}) {
  const prompt = estimateTokens(chatBody)
  const completion = outputBudget(chatBody)
  const usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  return { usage, usd: priceUsd(model, usage), estimated: true }
}

export function usageFromReply(usage) {
  if (!usage || typeof usage !== 'object') return null
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens)
  const completion = Number(usage.completion_tokens ?? usage.output_tokens)
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null
  const out = {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
  }
  // All-zero usage is treated as missing: keep the reservation rather than
  // recording a free call when the model omitted token counts.
  if (out.prompt_tokens === 0 && out.completion_tokens === 0) return null
  out.total_tokens = usage.total_tokens ?? out.prompt_tokens + out.completion_tokens
  if (usage.prompt_tokens_details) out.prompt_tokens_details = usage.prompt_tokens_details
  else if (usage.input_tokens_details) out.prompt_tokens_details = usage.input_tokens_details
  return out
}

async function ensureSchema(db) {
  if (schemaReady.has(db)) return
  for (const sql of SCHEMA) await db.prepare(sql).run()
  schemaReady.add(db)
}

async function spendOf(db, kind, bucket) {
  const row = await db.prepare('SELECT usd FROM jell0_spend WHERE kind = ?1 AND bucket = ?2').bind(kind, bucket).first()
  return row ? money(row.usd) : 0
}

async function addSpend(db, kind, bucket, usd) {
  await db.prepare(
    'INSERT INTO jell0_spend (kind, bucket, usd) VALUES (?1, ?2, ?3) ON CONFLICT(kind, bucket) DO UPDATE SET usd = usd + excluded.usd',
  ).bind(kind, bucket, usd).run()
}

async function tryAdd(db, kind, bucket, usd, cap) {
  await db.prepare('INSERT OR IGNORE INTO jell0_spend (kind, bucket, usd) VALUES (?1, ?2, 0)').bind(kind, bucket).run()
  const r = await db.prepare(
    'UPDATE jell0_spend SET usd = usd + ?1 WHERE kind = ?2 AND bucket = ?3 AND usd + ?1 <= ?4',
  ).bind(usd, kind, bucket, cap).run()
  return !!(r && r.meta && r.meta.changes)
}

async function subSpend(db, kind, bucket, usd) {
  await db.prepare(
    'UPDATE jell0_spend SET usd = CASE WHEN usd > ?1 THEN usd - ?1 ELSE 0 END WHERE kind = ?2 AND bucket = ?3',
  ).bind(usd, kind, bucket).run()
}

function overBudget(kind, spent, cap, retry) {
  const err = new Error(
    'jell0: ' + kind + ' budget of $' + cap.toFixed(2) + ' is used up ($' + spent.toFixed(4) +
    ' spent this UTC ' + kind + '). Try again in ' + retry + ' seconds.',
  )
  err.budget = { kind, spent, cap, retry }
  return err
}

export class BudgetError extends Error {
  constructor(info) {
    super(info.message)
    this.name = 'BudgetError'
    this.kind = info.kind
    this.spent = info.spent
    this.cap = info.cap
    this.retry = info.retry
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

// Reserve estimated spend before a model call. No JELL0_DB (unit tests that
// never bound it) skips the cap. A bound D1 that cannot be read fails closed.
export async function reserveCall(env, { keyId, model, chatBody, nowMs = Date.now() } = {}) {
  const db = env && env.JELL0_DB
  if (!db || typeof db.prepare !== 'function') return null
  const catalog = typeof model === 'string' ? MODELS_BY_ID[model] : model
  if (!catalog) throw new UsageError('jell0: unknown model for usage pricing.')
  const estimate = estimateCall(catalog, chatBody)
  const { hour, day } = utcBuckets(nowMs)
  const caps = budgetsOf(env)
  try {
    await ensureSchema(db)
    const hourOk = await tryAdd(db, 'hour', hour, estimate.usd, caps.hourly)
    if (!hourOk) {
      const spent = await spendOf(db, 'hour', hour)
      const retry = retryAfterSeconds('hour', nowMs)
      throw new BudgetError({
        kind: 'hour', spent, cap: caps.hourly, retry,
        message: overBudget('hour', spent, caps.hourly, retry).message,
      })
    }
    const dayOk = await tryAdd(db, 'day', day, estimate.usd, caps.daily)
    if (!dayOk) {
      await subSpend(db, 'hour', hour, estimate.usd)
      const spent = await spendOf(db, 'day', day)
      const retry = retryAfterSeconds('day', nowMs)
      throw new BudgetError({
        kind: 'day', spent, cap: caps.daily, retry,
        message: overBudget('day', spent, caps.daily, retry).message,
      })
    }
    const id = crypto.randomUUID()
    await db.prepare(
      `INSERT INTO jell0_usage (id, at, hour_utc, day_utc, key_id, model, prompt_tokens, completion_tokens, cached_tokens, usd, estimated)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, 1)`,
    ).bind(id, nowMs, hour, day, keyId || 'unknown', catalog.id, estimate.usage.prompt_tokens, estimate.usage.completion_tokens, estimate.usd).run()
    console.log(JSON.stringify({
      event: 'jell0_usage_reserve', key_id: keyId || 'unknown', model: catalog.id,
      usd: estimate.usd, prompt_tokens: estimate.usage.prompt_tokens, completion_tokens: estimate.usage.completion_tokens,
      hour_utc: hour, day_utc: day,
    }))
    return { id, keyId: keyId || 'unknown', model: catalog, hour, day, reserved: estimate.usd, estimate, nowMs }
  } catch (e) {
    if (e instanceof BudgetError) throw e
    throw new UsageError('jell0: usage accounting is unavailable, so this call was not sent to Workers AI.')
  }
}

export async function releaseCall(env, hold) {
  if (!hold || !env || !env.JELL0_DB) return
  const db = env.JELL0_DB
  try {
    await subSpend(db, 'hour', hold.hour, hold.reserved)
    await subSpend(db, 'day', hold.day, hold.reserved)
    await db.prepare('DELETE FROM jell0_usage WHERE id = ?1').bind(hold.id).run()
  } catch {
    // A stuck reservation expires with the hour/day bucket; do not hide the model error.
  }
}

export async function reconcileCall(env, hold, usage) {
  if (!hold || !env || !env.JELL0_DB) return
  const db = env.JELL0_DB
  const actual = usageFromReply(usage)
  const billed = actual || hold.estimate.usage
  const usd = priceUsd(hold.model, billed)
  const cached = cachedOf(billed)
  const estimated = actual ? 0 : 1
  const delta = usd - hold.reserved
  try {
    if (delta !== 0) {
      await addSpend(db, 'hour', hold.hour, delta)
      await addSpend(db, 'day', hold.day, delta)
    }
    await db.prepare(
      `UPDATE jell0_usage SET prompt_tokens = ?2, completion_tokens = ?3, cached_tokens = ?4, usd = ?5, estimated = ?6 WHERE id = ?1`,
    ).bind(hold.id, billed.prompt_tokens, billed.completion_tokens, cached, usd, estimated).run()
    console.log(JSON.stringify({
      event: 'jell0_usage', key_id: hold.keyId, model: hold.model.id, usd,
      prompt_tokens: billed.prompt_tokens, completion_tokens: billed.completion_tokens,
      cached_tokens: cached, estimated, hour_utc: hold.hour, day_utc: hold.day,
    }))
    await mirrorLedger(env, hold, billed, usd, estimated)
  } catch {
    // The model already answered; keep the reservation rather than drop the reply.
  }
}

async function mirrorLedger(env, hold, usage, usd, estimated) {
  if (String(env.JELL0_MIRROR_COST_LEDGER || '0') !== '1') return
  const ledger = env.COST_LEDGER
  if (!ledger || typeof ledger.prepare !== 'function') return
  const units = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0)
  const meta = JSON.stringify({
    key_id: hold.keyId, hour_utc: hold.hour, day_utc: hold.day,
    prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens,
  })
  await ledger.prepare(
    `INSERT INTO cost_ledger (at, service, job_type, provider, model, client_id, task_id, job_id, units, unit_kind, usd, estimated, meta, source_key)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
  ).bind(
    hold.nowMs, 'jell0', 'llm', 'workers-ai', hold.model.id, hold.keyId, '', hold.id,
    units, 'tokens', usd, estimated, meta, 'jell0:' + hold.id,
  ).run()
}

async function groupSpend(db, column, bucketCol, bucket) {
  const sql = 'SELECT ' + column + ' AS name, SUM(usd) AS usd, SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens, COUNT(*) AS calls FROM jell0_usage WHERE ' + bucketCol + ' = ?1 GROUP BY ' + column + ' ORDER BY usd DESC'
  const r = await db.prepare(sql).bind(bucket).all()
  return (r && r.results ? r.results : []).map(row => ({
    id: row.name,
    usd: money(row.usd),
    prompt_tokens: Number(row.prompt_tokens) || 0,
    completion_tokens: Number(row.completion_tokens) || 0,
    calls: Number(row.calls) || 0,
  }))
}

export async function usageReport(env, nowMs = Date.now()) {
  const db = env && env.JELL0_DB
  if (!db || typeof db.prepare !== 'function') {
    throw new UsageError('jell0: the usage database is not connected.')
  }
  await ensureSchema(db)
  const { hour, day } = utcBuckets(nowMs)
  const caps = budgetsOf(env)
  const hourUsd = await spendOf(db, 'hour', hour)
  const dayUsd = await spendOf(db, 'day', day)
  return {
    ok: true,
    hour: {
      bucket: hour,
      usd: hourUsd,
      limit: caps.hourly,
      by_key: await groupSpend(db, 'key_id', 'hour_utc', hour),
      by_model: await groupSpend(db, 'model', 'hour_utc', hour),
    },
    day: {
      bucket: day,
      usd: dayUsd,
      limit: caps.daily,
      by_key: await groupSpend(db, 'key_id', 'day_utc', day),
      by_model: await groupSpend(db, 'model', 'day_utc', day),
    },
  }
}

export function budgetMessage(err) {
  if (err && err.message) return err.message
  return 'jell0: Workers AI spend is over the dollar budget. Try again later.'
}
