/**
 * economyLuaScripts.js — Atomic Redis Lua scripts for StateStore Economy & Game Transactions.
 * Extracted verbatim from StateStore static properties to keep financial script definitions
 * modular without changing script semantics or keys.
 */

export const PRUNE_COMPLETED_ECON_OPS_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end

local raw = redis.call('GET', KEYS[1])
if not raw or raw == '' then
    return cjson.encode({ ok = true, pruned = 0, retained = 0 })
end

local ok, user = pcall(cjson.decode, raw)
if not ok or type(user) ~= 'table' or type(user._ops) ~= 'table' then
    return cjson.encode({ ok = true, pruned = 0, retained = 0 })
end

local cutoffMs = tonumber(ARGV[1]) or 0
local protectedCount = tonumber(ARGV[2]) or 0
local protected = {}
for i = 1, protectedCount do
    local opId = ARGV[2 + i]
    if opId and opId ~= '' then
        protected[tostring(opId)] = true
    end
end

local kept = {}
local keptCount = 0
local prunedCount = 0
for k, v in pairs(user._ops) do
    local keyStr = tostring(k)
    local ts = (type(v) == 'table' and tonumber(v.t)) or 0
    if protected[keyStr] or ts > cutoffMs then
        kept[keyStr] = v
        keptCount = keptCount + 1
    else
        prunedCount = prunedCount + 1
    end
end

if prunedCount == 0 then
    return cjson.encode({ ok = true, pruned = 0, retained = keptCount })
end

if keptCount == 0 then
    user._ops = nil
else
    user._ops = kept
end

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local okSet, errSet = pcall(redis.call, 'SET', KEYS[1], updated)
if not okSet then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(errSet) })
end

return cjson.encode({ ok = true, pruned = prunedCount, retained = keptCount })
`;

export const ATOMIC_GAME_REFUND_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[2], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end
if not check_type(KEYS[3], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_CLAIM_KEY' })
end

local opId = tostring(ARGV[4] or '')
local nowMs = tonumber(ARGV[5]) or 0

local existingLegacyClaim = redis.call('GET', KEYS[3])
if existingLegacyClaim and existingLegacyClaim ~= '' then
    return cjson.encode({ ok = true, alreadyRefunded = true, applied = false })
end

local amount = tonumber(ARGV[2])
if not amount or amount <= 0 or amount ~= math.floor(amount) then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end

local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end

local ops = (type(user._ops) == 'table' and user._ops) or {}
if opId ~= '' and ops[opId] ~= nil then
    return cjson.encode({ ok = true, alreadyRefunded = true, applied = false })
end

local currency = ARGV[1]
local current = tonumber(user[currency] or 0)
if not current or current < 0 then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end
user[currency] = math.max(0, math.floor(current + amount))
-- Never prune _ops here; unresolved sessions/txs must retain idempotency forever until explicit safe GC
if opId ~= '' then
    ops[opId] = { d = math.floor(amount), c = currency, t = nowMs }
end
user._ops = ops

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Single authoritative aggregate write (balance + idempotency ledger)
local ok1, err1 = pcall(redis.call, 'SET', KEYS[1], updated)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end

-- Secondary leaderboard index is strictly best-effort & rebuildable via rebuildEconomyMemberIndex
local okIdx = pcall(redis.call, 'SADD', KEYS[2], ARGV[3])

return cjson.encode({
    ok = true,
    alreadyRefunded = false,
    applied = true,
    user = user,
    indexSkipped = not okIdx
})
`;

export const ATOMIC_GAME_DEBIT_TX_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_TX_KEY' })
end
if not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local rawEcon = redis.call('GET', KEYS[2])
local user = { silver = 0, gold = 0, diamond = 0 }
if rawEcon and rawEcon ~= '' then
    local okEcon, parsed = pcall(cjson.decode, rawEcon)
    if not okEcon or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end

local opId = tostring(tx.opId or ARGV[5] or '')
local debitOpId = 'debit_tx:' .. opId
local ops = (type(user._ops) == 'table' and user._ops) or {}
if (opId ~= '' and ops[debitOpId] ~= nil) or tx.state == 'BET_DEBITED' or tx.state == 'MESSAGE_CREATED' or tx.state == 'SESSION_ACTIVE' or tx.state == 'COMPLETED' then
    return cjson.encode({ ok = true, alreadyDebited = true, user = user, tx = tx })
end
if tx.state ~= 'PENDING' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local currency = ARGV[1]
local debit = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[4]) or 0
local current = tonumber(user[currency] or 0)
if not debit or debit <= 0 or debit ~= math.floor(debit) then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end
if not current or current < debit then
    return cjson.encode({ ok = false, error = 'INSUFFICIENT_FUNDS', user = user })
end

user[currency] = math.max(0, math.floor(current - debit))
-- Never prune _ops during live debit; protected safe GC handles completed ops separately
if opId ~= '' then
    ops[debitOpId] = { d = -math.floor(debit), c = currency, t = nowMs }
end
user._ops = ops

tx.state = 'BET_DEBITED'
tx.updatedAt = nowMs

local okEncUser, updatedEcon = pcall(cjson.encode, user)
local okEncTx, updatedTx = pcall(cjson.encode, tx)
if not okEncUser or not okEncTx then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Single authoritative aggregate write (balance + debit ledger inside econKey)
local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedEcon)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end

-- Best-effort txKey state transition & rebuildable index (recovery reconciles via econKey._ops)
pcall(redis.call, 'SET', KEYS[1], updatedTx)
pcall(redis.call, 'SADD', KEYS[3], ARGV[3])

return cjson.encode({ ok = true, alreadyDebited = false, user = user, tx = tx })
`;

export const ATOMIC_ACTIVATE_GAME_SESSION_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') or not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

if tx.state == 'SESSION_ACTIVE' then
    return cjson.encode({ ok = true, alreadyActive = true, tx = tx })
end
if tx.state ~= 'BET_DEBITED' and tx.state ~= 'MESSAGE_CREATED' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local existingSess = redis.call('GET', KEYS[2])
if existingSess and existingSess ~= '' then
    -- GAME_SESSION_KEY_EXISTS guard: ensure tx marks SESSION_ACTIVE idempotently
    tx.state = 'SESSION_ACTIVE'
    tx.messageId = ARGV[2]
    tx.updatedAt = tonumber(ARGV[3]) or 0
    local okEnc, updatedTx = pcall(cjson.encode, tx)
    if okEnc then pcall(redis.call, 'SET', KEYS[1], updatedTx) end
    return cjson.encode({ ok = true, alreadyActive = true, tx = tx })
end

tx.state = 'SESSION_ACTIVE'
tx.messageId = ARGV[2]
tx.updatedAt = tonumber(ARGV[3]) or 0
local okEnc, updatedTx = pcall(cjson.encode, tx)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], ARGV[1])
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_SESSION', details = tostring(err1) })
end
pcall(redis.call, 'SET', KEYS[1], updatedTx)

return cjson.encode({ ok = true, alreadyActive = false, tx = tx })
`;

export const ATOMIC_IN_GAME_WAGER_SESSION_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') or not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local rawSess = redis.call('GET', KEYS[2])
if not rawSess or rawSess == '' then
    return cjson.encode({ ok = false, error = 'SESSION_NOT_FOUND' })
end
local okSess, sess = pcall(cjson.decode, rawSess)
if not okSess or type(sess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_SESSION_DATA' })
end

local expectedVersion = tonumber(ARGV[1]) or 0
local opId = tostring(ARGV[3] or tx.opId or '')
local nowMs = tonumber(ARGV[4]) or 0

local ops = (type(sess.appliedWagerOps) == 'table' and sess.appliedWagerOps) or {}
for _, existingOp in ipairs(ops) do
    if tostring(existingOp) == opId and opId ~= '' then
        return cjson.encode({ ok = true, alreadyApplied = true, session = sess, tx = tx })
    end
end

local currentVersion = tonumber(sess.version or 0) or 0
if currentVersion ~= expectedVersion then
    return cjson.encode({ ok = false, error = 'VERSION_CONFLICT', version = currentVersion })
end

if tx.state ~= 'BET_DEBITED' and tx.state ~= 'MESSAGE_CREATED' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local okNext, nextSess = pcall(cjson.decode, ARGV[2])
if not okNext or type(nextSess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_NEXT_SESSION' })
end
nextSess.version = currentVersion + 1
local nextOps = {}
for _, existingOp in ipairs(ops) do
    table.insert(nextOps, existingOp)
end
if opId ~= '' then
    table.insert(nextOps, opId)
end
nextSess.appliedWagerOps = nextOps

local okEncSess, updatedSess = pcall(cjson.encode, nextSess)
if not okEncSess then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedSess)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_SESSION', details = tostring(err1) })
end

tx.state = 'COMPLETED'
tx.updatedAt = nowMs
local okEncTx, updatedTx = pcall(cjson.encode, tx)
if okEncTx then
    pcall(redis.call, 'SET', KEYS[1], updatedTx)
end

return cjson.encode({ ok = true, alreadyApplied = false, session = nextSess, tx = tx })
`;

export const ATOMIC_REFUND_TX_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_TX_KEY' })
end
if not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local nowMs = tonumber(ARGV[1]) or 0
local opId = tostring(tx.opId or ARGV[2] or '')
local refundOpId = 'refund_tx:' .. opId
local debitOpId = 'debit_tx:' .. opId

local rawEcon = redis.call('GET', KEYS[2])
local user = { silver = 0, gold = 0, diamond = 0 }
if rawEcon and rawEcon ~= '' then
    local okEcon, parsed = pcall(cjson.decode, rawEcon)
    if not okEcon or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end
local ops = (type(user._ops) == 'table' and user._ops) or {}

if (opId ~= '' and ops[refundOpId] ~= nil) or tx.state == 'REFUNDED' or tx.state == 'REJECTED' then
    return cjson.encode({ ok = true, alreadyRefunded = true, applied = false, tx = tx })
end
if tx.state == 'SESSION_ACTIVE' or tx.state == 'COMPLETED' then
    return cjson.encode({ ok = false, error = 'OWNED_BY_SESSION', tx = tx })
end

local hasDebitLedger = (opId ~= '' and ops[debitOpId] ~= nil)
if tx.state == 'PENDING' and not hasDebitLedger then
    tx.state = 'REJECTED'
    tx.updatedAt = nowMs
    local okEnc, updatedTx = pcall(cjson.encode, tx)
    if not okEnc then return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' }) end
    local ok1, err1 = pcall(redis.call, 'SET', KEYS[1], updatedTx)
    if not ok1 then return cjson.encode({ ok = false, error = 'WRITE_FAILED_TX', details = tostring(err1) }) end
    return cjson.encode({ ok = true, alreadyRefunded = false, applied = false, rejectedPending = true, tx = tx })
end

if not hasDebitLedger and tx.state ~= 'BET_DEBITED' and tx.state ~= 'MESSAGE_CREATED' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local amount = tonumber(tx.amount)
local currency = tostring(tx.currency or '')
local userId = tostring(tx.userId or '')
if not amount or amount <= 0 or amount ~= math.floor(amount) or currency == '' or userId == '' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local current = tonumber(user[currency] or 0)
if not current or current < 0 then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end

user[currency] = math.max(0, math.floor(current + amount))
-- Never prune _ops during live refund; unresolved settlements/txs retain idempotency safely
if opId ~= '' then
    ops[refundOpId] = { d = math.floor(amount), c = currency, t = nowMs }
end
user._ops = ops

tx.state = 'REFUNDED'
tx.refundedAt = nowMs
tx.updatedAt = nowMs

local okEncUser, updatedEcon = pcall(cjson.encode, user)
local okEncTx, updatedTx = pcall(cjson.encode, tx)
if not okEncUser or not okEncTx then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Single authoritative aggregate write (balance + refund ledger inside econKey)
local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedEcon)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end

pcall(redis.call, 'SET', KEYS[1], updatedTx)
pcall(redis.call, 'SADD', KEYS[3], userId)

return cjson.encode({ ok = true, alreadyRefunded = false, applied = true, user = user, tx = tx })
`;

export const CAD_LUA = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

const LUA_PRUNE_OPS_HELPER = `
local function prune_ops(ops, maxKeys)
    if type(ops) ~= 'table' then return {} end
    local count = 0
    local entries = {}
    for k, v in pairs(ops) do
        count = count + 1
        local ts = (type(v) == 'table' and tonumber(v.t)) or 0
        local isTransfer = (string.sub(tostring(k), 1, 7) == 'tx_out:' or string.sub(tostring(k), 1, 6) == 'tx_in:') and 1 or 0
        table.insert(entries, { k = k, t = ts, p = isTransfer })
    end
    if count <= maxKeys then return ops end
    -- Evict oldest non-transfer ops first, then oldest transfer ops if still over cap
    table.sort(entries, function(a, b)
        if a.p ~= b.p then return a.p < b.p end
        return a.t < b.t
    end)
    local toRemove = count - maxKeys
    for i = 1, toRemove do
        ops[entries[i].k] = nil
    end
    return ops
end
`;

export const DEBIT_LUA = `
` + LUA_PRUNE_OPS_HELPER + `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end
local currency = ARGV[1]
local debit = tonumber(ARGV[2])
local userId = tostring(ARGV[3] or '')
local opId = tostring(ARGV[4] or '')
local nowMs = tonumber(ARGV[5]) or 0

if not debit or debit ~= debit or debit <= 0 or debit == math.huge or debit ~= math.floor(debit) or debit > 10000000 then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT', user = user })
end
if currency ~= 'silver' and currency ~= 'gold' and currency ~= 'diamond' then
    return cjson.encode({ ok = false, error = 'INVALID_CURRENCY', user = user })
end

local ops = (type(user._ops) == 'table' and user._ops) or {}
local opKey = (opId ~= '' and ('debit:' .. opId)) or ''
if opKey ~= '' and ops[opKey] ~= nil then
    return cjson.encode({ ok = true, alreadyApplied = true, user = user })
end

local current = tonumber(user[currency] or 0)
if current < debit then
    return cjson.encode({ ok = false, user = user })
end

user[currency] = math.max(0, math.floor(current - debit))
if opKey ~= '' then
    ops[opKey] = { d = -math.floor(debit), c = currency, t = nowMs }
    user._ops = prune_ops(ops, 64)
end

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end
local okWrite, errWrite = pcall(redis.call, 'SET', KEYS[1], updated)
if not okWrite then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED', details = tostring(errWrite) })
end
pcall(redis.call, 'SADD', KEYS[2], userId)

return cjson.encode({ ok = true, alreadyApplied = false, user = user })
`;

export const ADJUST_LUA = `
` + LUA_PRUNE_OPS_HELPER + `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return nil
    end
    user = parsed
end
local currency = ARGV[1]
local amount = tonumber(ARGV[2])
local userId = tostring(ARGV[3] or '')
local opId = tostring(ARGV[4] or '')
local nowMs = tonumber(ARGV[5]) or 0

if not amount or amount ~= amount or amount == math.huge or amount == -math.huge or math.abs(amount) > 10000000 then
    return cjson.encode({ error = 'INVALID_AMOUNT' })
end
if currency ~= 'silver' and currency ~= 'gold' and currency ~= 'diamond' then
    return cjson.encode({ error = 'INVALID_CURRENCY' })
end

local ops = (type(user._ops) == 'table' and user._ops) or {}
local opKey = (opId ~= '' and ('adj:' .. opId)) or ''
if opKey ~= '' and ops[opKey] ~= nil then
    local okRep, rep = pcall(cjson.encode, user)
    if okRep then return rep end
    return nil
end

local current = tonumber(user[currency] or 0)
user[currency] = math.max(0, math.floor(current + amount))
if opKey ~= '' then
    ops[opKey] = { d = math.floor(amount), c = currency, t = nowMs }
    user._ops = prune_ops(ops, 64)
end

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then return nil end
local okWrite = pcall(redis.call, 'SET', KEYS[1], updated)
if not okWrite then return nil end
pcall(redis.call, 'SADD', KEYS[2], userId)

return updated
`;

export const TRANSFER_LUA = `
` + LUA_PRUNE_OPS_HELPER + `
if KEYS[1] == KEYS[2] then
    return cjson.encode({ ok = false, error = 'SELF_TRANSFER' })
end

local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

local function parse_user(raw)
    if not raw or raw == '' then return { silver = 0, gold = 0, diamond = 0 } end
    local ok, parsed = pcall(cjson.decode, raw)
    if ok and type(parsed) == 'table' then return parsed end
    return nil
end

if not check_type(KEYS[1], 'string') or not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawFrom = redis.call('GET', KEYS[1])
local rawTo   = redis.call('GET', KEYS[2])
local userFrom = parse_user(rawFrom)
local userTo   = parse_user(rawTo)

if not userFrom or not userTo then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end

local currency = ARGV[1]
local amount = tonumber(ARGV[2])
local fromId = tostring(ARGV[3] or '')
local toId = tostring(ARGV[4] or '')
local opId = tostring(ARGV[5] or '')
local nowMs = tonumber(ARGV[6]) or 0

if not amount or amount ~= amount or amount <= 0 or amount == math.huge or amount ~= math.floor(amount) or amount > 10000000 then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end
if currency ~= 'silver' and currency ~= 'gold' and currency ~= 'diamond' then
    return cjson.encode({ ok = false, error = 'INVALID_CURRENCY' })
end

local outKey = (opId ~= '' and ('tx_out:' .. opId)) or ''
local inKey = (opId ~= '' and ('tx_in:' .. opId)) or ''
local fromOps = (type(userFrom._ops) == 'table' and userFrom._ops) or {}
local toOps = (type(userTo._ops) == 'table' and userTo._ops) or {}

if opId ~= '' then
    local hasOut = fromOps[outKey] ~= nil
    local hasIn = toOps[inKey] ~= nil
    if hasOut and hasIn then
        return cjson.encode({ ok = true, alreadyApplied = true, fromBalance = userFrom, toBalance = userTo })
    end
    if hasOut ~= hasIn then
        return cjson.encode({ ok = false, error = 'PARTIAL_TRANSFER_DETECTED' })
    end
end

local currentFrom = tonumber(userFrom[currency] or 0)
if currentFrom < amount then
    return cjson.encode({ ok = false, error = 'INSUFFICIENT_FUNDS', balance = userFrom })
end

local currentTo = tonumber(userTo[currency] or 0)

userFrom[currency] = math.max(0, math.floor(currentFrom - amount))
userTo[currency]   = math.max(0, math.floor(currentTo + amount))

if opId ~= '' then
    fromOps[outKey] = { d = -math.floor(amount), c = currency, t = nowMs, to = toId }
    toOps[inKey] = { d = math.floor(amount), c = currency, t = nowMs, from = fromId }
    userFrom._ops = prune_ops(fromOps, 64)
    userTo._ops = prune_ops(toOps, 64)
end

local okFrom, encFrom = pcall(cjson.encode, userFrom)
local okTo, encTo     = pcall(cjson.encode, userTo)

if not okFrom or not okTo then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Genuine single-command atomic commit across both same-slot user aggregates ({guild:id}:economy:*)
local okWrite, errWrite = pcall(redis.call, 'MSET', KEYS[1], encFrom, KEYS[2], encTo)
if not okWrite then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_TRANSFER_MSET', details = tostring(errWrite) })
end

-- Secondary leaderboard index is strictly non-fatal & rebuildable
pcall(redis.call, 'SADD', KEYS[3], fromId)
pcall(redis.call, 'SADD', KEYS[3], toId)

return cjson.encode({ ok = true, alreadyApplied = false, fromBalance = userFrom, toBalance = userTo })
`;

export const SET_LUA = `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return nil
    end
    user = parsed
end
local currency = ARGV[1]
local amount = tonumber(ARGV[2])
if not amount or amount ~= amount or amount < 0 or amount == math.huge or amount > 10000000 then
    return nil
end
if currency ~= 'silver' and currency ~= 'gold' and currency ~= 'diamond' then
    return nil
end
user[currency] = math.max(0, math.floor(amount))
local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then return nil end
local okWrite = pcall(redis.call, 'SET', KEYS[1], updated)
if not okWrite then return nil end
pcall(redis.call, 'SADD', KEYS[2], ARGV[3])
return updated
`;

export const CLAIM_DAILY_LUA = `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return cjson.encode({ claimed = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end
local todayKey = tonumber(ARGV[1])
local now = tonumber(ARGV[2]) or 0
local silver = math.floor(tonumber(ARGV[3]) or 0)
local gold = math.floor(tonumber(ARGV[4]) or 0)
local diamond = math.floor(tonumber(ARGV[5]) or 0)

if not todayKey or todayKey ~= todayKey or todayKey == math.huge then
    return cjson.encode({ claimed = false, error = 'INVALID_DAY_KEY' })
end

if tonumber(user.lastDailyDay) == todayKey then
    return cjson.encode({ claimed = false, user = user })
end

user.silver = math.max(0, math.floor((tonumber(user.silver) or 0) + silver))
user.gold = math.max(0, math.floor((tonumber(user.gold) or 0) + gold))
user.diamond = math.max(0, math.floor((tonumber(user.diamond) or 0) + diamond))
user.lastDailyAt = now
user.lastDailyDay = todayKey

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then
    return cjson.encode({ claimed = false, error = 'ENCODE_FAILURE' })
end
local okWrite = pcall(redis.call, 'SET', KEYS[1], updated)
if not okWrite then
    return cjson.encode({ claimed = false, error = 'WRITE_FAILED' })
end
pcall(redis.call, 'SADD', KEYS[2], ARGV[6])

return cjson.encode({ claimed = true, user = user })
`;

// Single-slot atomic CAS reconciliation for legacy -> v2 economy key migration.
// Prevents overwriting concurrent TRANSFER_LUA / DEBIT_LUA / _ops writes on KEYS[1].
export const RECONCILE_NEW_KEY_LUA = `
local legacyHash = tostring(ARGV[1] or '')
local legSilver = tonumber(ARGV[2]) or 0
local legGold = tonumber(ARGV[3]) or 0
local legDiamond = tonumber(ARGV[4]) or 0
local knownHasBaseline = tostring(ARGV[5] or '') == '1'
local baseSilver = tonumber(ARGV[6]) or 0
local baseGold = tonumber(ARGV[7]) or 0
local baseDiamond = tonumber(ARGV[8]) or 0
local userId = tostring(ARGV[9] or '')
local fallbackRaw = ARGV[10]

local rawNew = redis.call('GET', KEYS[1])
if not rawNew or rawNew == '' then
    if not fallbackRaw or fallbackRaw == '' then
        return cjson.encode({ ok = false, error = 'MISSING_LEGACY_DATA' })
    end
    local okLeg, legObj = pcall(cjson.decode, fallbackRaw)
    if not okLeg or type(legObj) ~= 'table' then
        legObj = { silver = legSilver, gold = legGold, diamond = legDiamond }
    end
    legObj.silver = tonumber(legObj.silver) or 0
    legObj.gold = tonumber(legObj.gold) or 0
    legObj.diamond = tonumber(legObj.diamond) or 0
    legObj._legacyHash = legacyHash
    legObj._legacySnapshot = { silver = legSilver, gold = legGold, diamond = legDiamond }
    local okEnc, encoded = pcall(cjson.encode, legObj)
    if not okEnc then return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' }) end
    redis.call('SET', KEYS[1], encoded)
    pcall(redis.call, 'SADD', KEYS[2], userId)
    return cjson.encode({ ok = true, initialized = true, deltaSilver = 0, deltaGold = 0, deltaDiamond = 0 })
end

local okNew, currentNew = pcall(cjson.decode, rawNew)
if not okNew or type(currentNew) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end

if currentNew._legacyHash == legacyHash then
    pcall(redis.call, 'SADD', KEYS[2], userId)
    return cjson.encode({ ok = true, alreadyReconciled = true, deltaSilver = 0, deltaGold = 0, deltaDiamond = 0 })
end

local snap = (type(currentNew._legacySnapshot) == 'table' and currentNew._legacySnapshot) or nil
local effBaseSilver = (knownHasBaseline and baseSilver) or (snap and tonumber(snap.silver)) or tonumber(currentNew.silver) or 0
local effBaseGold = (knownHasBaseline and baseGold) or (snap and tonumber(snap.gold)) or tonumber(currentNew.gold) or 0
local effBaseDiamond = (knownHasBaseline and baseDiamond) or (snap and tonumber(snap.diamond)) or tonumber(currentNew.diamond) or 0

local deltaSilver = math.max(0, math.floor(legSilver - effBaseSilver))
local deltaGold = math.max(0, math.floor(legGold - effBaseGold))
local deltaDiamond = math.max(0, math.floor(legDiamond - effBaseDiamond))

currentNew.silver = (tonumber(currentNew.silver) or 0) + deltaSilver
currentNew.gold = (tonumber(currentNew.gold) or 0) + deltaGold
currentNew.diamond = (tonumber(currentNew.diamond) or 0) + deltaDiamond
currentNew._legacyHash = legacyHash
currentNew._legacySnapshot = { silver = legSilver, gold = legGold, diamond = legDiamond }

local okEnc, updated = pcall(cjson.encode, currentNew)
if not okEnc then return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' }) end
redis.call('SET', KEYS[1], updated)
pcall(redis.call, 'SADD', KEYS[2], userId)

return cjson.encode({ ok = true, alreadyReconciled = false, deltaSilver = deltaSilver, deltaGold = deltaGold, deltaDiamond = deltaDiamond })
`;

export const ATOMIC_TAIXIU_PLACE_BET_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_SESSION_KEY' })
end
if not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawSess = redis.call('GET', KEYS[1])
if not rawSess or rawSess == '' then
    return cjson.encode({ ok = false, error = 'SESSION_NOT_FOUND' })
end
local okSess, sess = pcall(cjson.decode, rawSess)
if not okSess or type(sess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_SESSION_DATA' })
end

local userId = tostring(ARGV[1] or '')
local betKey = tostring(ARGV[2] or '')
local amount = tonumber(ARGV[3]) or 0
local minBet = tonumber(ARGV[4]) or 1
local maxBet = tonumber(ARGV[5]) or 1000000
local maxSides = tonumber(ARGV[6]) or 3
local opId = tostring(ARGV[7] or '')
local nowMs = tonumber(ARGV[8]) or 0

if amount <= 0 or amount ~= math.floor(amount) then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end
if amount < minBet then
    return cjson.encode({ ok = false, error = 'BELOW_MIN_BET', minBet = minBet })
end

local rawEcon = redis.call('GET', KEYS[2])
local user = { silver = 0, gold = 0, diamond = 0 }
if rawEcon and rawEcon ~= '' then
    local okEcon, parsed = pcall(cjson.decode, rawEcon)
    if not okEcon or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end

local ops = (type(user._ops) == 'table' and user._ops) or {}
if opId ~= '' and ops[opId] ~= nil then
    return cjson.encode({ ok = true, alreadyApplied = true, user = user, session = sess })
end

local state = tostring(sess.state or sess.status or '')
local closesAt = tonumber(sess.closesAt) or 0
if state ~= 'open' or (closesAt > 0 and nowMs >= closesAt) then
    return cjson.encode({ ok = false, error = 'TABLE_CLOSED', state = state })
end

local currency = tostring(sess.currency or 'silver')
local currentBal = tonumber(user[currency] or 0)
if not currentBal or currentBal < amount then
    return cjson.encode({ ok = false, error = 'INSUFFICIENT_FUNDS', user = user })
end

local bets = (type(sess.bets) == 'table' and sess.bets) or {}
local userBets = (type(bets[userId]) == 'table' and bets[userId]) or {}

local existingCount = 0
local hasKey = false
for k, v in pairs(userBets) do
    local num = tonumber(v) or 0
    if num > 0 then
        existingCount = existingCount + 1
        if tostring(k) == betKey then
            hasKey = true
        end
    end
end

if not hasKey and existingCount >= maxSides then
    return cjson.encode({ ok = false, error = 'MAX_SIDES_REACHED', maxSides = maxSides })
end

local prevDoorAmt = tonumber(userBets[betKey] or 0) or 0
local nextDoorAmt = math.floor(prevDoorAmt + amount)
if nextDoorAmt > maxBet then
    return cjson.encode({ ok = false, error = 'EXCEEDS_MAX_BET', maxBet = maxBet, currentDoorAmount = prevDoorAmt })
end

user[currency] = math.max(0, math.floor(currentBal - amount))
if opId ~= '' then
    ops[opId] = { d = -math.floor(amount), c = currency, t = nowMs }
end
user._ops = ops

userBets[betKey] = nextDoorAmt
bets[userId] = userBets
sess.bets = bets
sess.updatedAt = nowMs

local okEncUser, updatedEcon = pcall(cjson.encode, user)
local okEncSess, updatedSess = pcall(cjson.encode, sess)
if not okEncUser or not okEncSess then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedEcon)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end
local ok2, err2 = pcall(redis.call, 'SET', KEYS[1], updatedSess)
if not ok2 then
    -- Restore original econ balance immediately inside the same atomic Lua script
    pcall(redis.call, 'SET', KEYS[2], rawEcon or '')
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_SESSION', details = tostring(err2) })
end
pcall(redis.call, 'SADD', KEYS[3], userId)

return cjson.encode({
    ok = true,
    alreadyApplied = false,
    doorAmount = nextDoorAmt,
    user = user,
    session = sess
})
`;

export const ATOMIC_TAIXIU_CLAIM_SETTLE_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_SESSION_KEY' })
end

local rawSess = redis.call('GET', KEYS[1])
if not rawSess or rawSess == '' then
    return cjson.encode({ ok = false, error = 'SESSION_NOT_FOUND' })
end
local okSess, sess = pcall(cjson.decode, rawSess)
if not okSess or type(sess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_SESSION_DATA' })
end

local reqMode = tostring(ARGV[1] or 'payout')
local workerId = tostring(ARGV[2] or 'worker')
local nowMs = tonumber(ARGV[3]) or 0
local leaseMs = tonumber(ARGV[4]) or 30000
local rollJson = tostring(ARGV[5] or '')
local minRefundGraceMs = tonumber(ARGV[6]) or 20000
local forceEarly = tostring(ARGV[7] or '0') == '1'

local state = tostring(sess.state or sess.status or 'open')
local closesAt = tonumber(sess.closesAt) or 0

if state == 'settled' then
    return cjson.encode({ claimed = false, reason = 'ALREADY_SETTLED', session = sess })
end

if state == 'open' then
    if reqMode == 'refund' then
        if closesAt > 0 and nowMs < (closesAt + minRefundGraceMs) then
            return cjson.encode({ claimed = false, reason = 'STILL_ACTIVE_GRACE', session = sess })
        end
    else
        if not forceEarly and closesAt > 0 and nowMs < closesAt then
            return cjson.encode({ claimed = false, reason = 'NOT_YET_CLOSED', session = sess })
        end
        if rollJson ~= '' then
            local okRoll, parsedRoll = pcall(cjson.decode, rollJson)
            if okRoll and type(parsedRoll) == 'table' then
                sess.roll = parsedRoll
            end
        end
    end
    sess.state = 'settling'
    sess.status = 'settling'
    sess.settleMode = reqMode
    sess.settleOwner = workerId
    sess.settleLeaseUntil = nowMs + leaseMs
    sess.updatedAt = nowMs
    local okEnc, updated = pcall(cjson.encode, sess)
    if not okEnc then return cjson.encode({ claimed = false, reason = 'ENCODE_FAILURE' }) end
    redis.call('SET', KEYS[1], updated)
    return cjson.encode({ claimed = true, mode = reqMode, takeover = false, session = sess })
end

if state == 'settling' then
    local leaseUntil = tonumber(sess.settleLeaseUntil) or 0
    local owner = tostring(sess.settleOwner or '')
    if owner == workerId or nowMs >= leaseUntil then
        -- CRITICAL: never flip settleMode during takeover; resume exact frozen mode (payout or refund)
        sess.settleOwner = workerId
        sess.settleLeaseUntil = nowMs + leaseMs
        sess.updatedAt = nowMs
        local okEnc, updated = pcall(cjson.encode, sess)
        if not okEnc then return cjson.encode({ claimed = false, reason = 'ENCODE_FAILURE' }) end
        redis.call('SET', KEYS[1], updated)
        return cjson.encode({ claimed = true, mode = tostring(sess.settleMode or 'refund'), takeover = (owner ~= workerId), session = sess })
    end
    return cjson.encode({ claimed = false, reason = 'LEASE_HELD', session = sess })
end

return cjson.encode({ claimed = false, reason = 'INVALID_STATE', state = state, session = sess })
`;

export const ATOMIC_TAIXIU_FINALIZE_LUA = `
local rawSess = redis.call('GET', KEYS[1])
if not rawSess or rawSess == '' then
    return cjson.encode({ ok = false, error = 'SESSION_NOT_FOUND' })
end
local okSess, sess = pcall(cjson.decode, rawSess)
if not okSess or type(sess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_SESSION_DATA' })
end

local workerId = tostring(ARGV[1] or '')
local nowMs = tonumber(ARGV[2]) or 0
local ttlSec = tonumber(ARGV[3]) or 86400

if tostring(sess.state or '') == 'settled' then
    if ttlSec > 0 then pcall(redis.call, 'EXPIRE', KEYS[1], ttlSec) end
    return cjson.encode({ ok = true, alreadySettled = true, session = sess })
end
if tostring(sess.state or '') == 'settling' and tostring(sess.settleOwner or '') ~= '' and tostring(sess.settleOwner) ~= workerId and nowMs < (tonumber(sess.settleLeaseUntil) or 0) then
    return cjson.encode({ ok = false, error = 'LEASE_HELD' })
end

sess.state = 'settled'
sess.status = 'settled'
sess.settledAt = sess.settledAt or nowMs
sess.settleLeaseUntil = 0
sess.updatedAt = nowMs

local okEnc, updated = pcall(cjson.encode, sess)
if not okEnc then return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' }) end
redis.call('SET', KEYS[1], updated)
if ttlSec > 0 then
    pcall(redis.call, 'EXPIRE', KEYS[1], ttlSec)
end
return cjson.encode({ ok = true, alreadySettled = false, session = sess })
`;
