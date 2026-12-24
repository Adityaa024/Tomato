/**
 * Atomic Valkey/Redis Lua scripts for high-frequency rider location ingestion
 * and race-safe stale member cleanup.
 *
 * All freshness timestamps come from Redis/Valkey server TIME (never Node Date.now()),
 * eliminating clock skew across horizontally scaled API and worker instances.
 * Optional client_timestamp_ms is gated atomically to block out-of-order,
 * duplicate, expired (> offlineMs), and implausibly future-skewed packets.
 */

export const RECORD_PING_LUA = `
local geoKey = KEYS[1]
local hbKey = KEYS[2]
local metaKey = KEYS[3]
local opsChannel = KEYS[4]

local riderId = ARGV[1]
local lng = ARGV[2]
local lat = ARGV[3]
local offlineMs = tonumber(ARGV[4])
local speedMps = ARGV[5]
local heading = ARGV[6]
local accuracyM = ARGV[7]
local metaTtlSec = tonumber(ARGV[8])
local clientTsStr = ARGV[9] or ''
local maxFutureSkewMs = tonumber(ARGV[10]) or 60000

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local prevScore = redis.call('ZSCORE', hbKey, riderId)
local wasOnline = 0
if prevScore and (nowMs - tonumber(prevScore)) <= offlineMs then
  wasOnline = 1
end

local clientTs = nil
if clientTsStr ~= '' then
  clientTs = tonumber(clientTsStr)
  if (not clientTs) or clientTs <= 0 then
    return { nowMs, wasOnline, -2, 'INVALID_CLIENT_TIMESTAMP' }
  end
  if clientTs > (nowMs + maxFutureSkewMs) then
    return { nowMs, wasOnline, -1, 'FUTURE_CLIENT_TIMESTAMP' }
  end
  if clientTs < (nowMs - offlineMs) then
    return { nowMs, wasOnline, 0, 'EXPIRED_CLIENT_TIMESTAMP' }
  end

  local prevClientTs = tonumber(redis.call('HGET', metaKey, 'last_client_ts_ms'))
  local prevClientServerMs = tonumber(redis.call('HGET', metaKey, 'last_client_server_ms'))
  if prevClientTs then
    if clientTs == prevClientTs then
      return { nowMs, wasOnline, 0, 'DUPLICATE_TIMESTAMP' }
    elseif clientTs < prevClientTs then
      if wasOnline == 1 or (prevClientServerMs and (nowMs - prevClientServerMs) <= offlineMs) then
        return { nowMs, wasOnline, 0, 'OUT_OF_ORDER' }
      end
    end
  end
end

local prevLat = tonumber(redis.call('HGET', metaKey, 'lat'))
local prevLng = tonumber(redis.call('HGET', metaKey, 'lng'))
local prevMoveMs = tonumber(redis.call('HGET', metaKey, 'last_move_ms'))
local nextLat = tonumber(lat)
local nextLng = tonumber(lng)
local lastMoveMs = nowMs
if prevLat and prevLng and prevMoveMs and math.abs(nextLat - prevLat) < 0.00015 and math.abs(nextLng - prevLng) < 0.00015 then
  lastMoveMs = prevMoveMs
end

-- Longitude FIRST per Redis/Valkey GEOADD contract.
redis.call('GEOADD', geoKey, lng, lat, riderId)
redis.call('ZADD', hbKey, nowMs, riderId)

if clientTs then
  redis.call('HSET', metaKey,
    'lat', lat,
    'lng', lng,
    'ts_ms', tostring(nowMs),
    'last_move_ms', tostring(lastMoveMs),
    'speed_mps', speedMps,
    'heading', heading,
    'accuracy_m', accuracyM,
    'last_client_ts_ms', clientTsStr,
    'last_client_server_ms', tostring(nowMs)
  )
else
  redis.call('HSET', metaKey,
    'lat', lat,
    'lng', lng,
    'ts_ms', tostring(nowMs),
    'last_move_ms', tostring(lastMoveMs),
    'speed_mps', speedMps,
    'heading', heading,
    'accuracy_m', accuracyM
  )
end
redis.call('EXPIRE', metaKey, metaTtlSec)

local eventPayload = string.format(
  '{"type":"rider_location","rider_id":"%s","lat":%s,"lng":%s,"ts_ms":%d}',
  riderId, lat, lng, nowMs
)
redis.call('PUBLISH', opsChannel, eventPayload)

return { nowMs, wasOnline, 1, 'OK' }
`;

export const EVICT_IF_STALE_LUA = `
local geoKey = KEYS[1]
local hbKey = KEYS[2]

local riderId = ARGV[1]
local offlineMs = tonumber(ARGV[2])

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local score = redis.call('ZSCORE', hbKey, riderId)
if (not score) or ((nowMs - tonumber(score)) > offlineMs) then
  redis.call('ZREM', geoKey, riderId)
  redis.call('ZREM', hbKey, riderId)
  return 1
end

return 0
`;
