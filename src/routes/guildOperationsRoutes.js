/**
 * guildOperationsRoutes.js — Guild cache reads & operational IPC triggers (counters,
 * VoiceMaster setup/reset, command toggle, lifecycle archive/restore/reset, slash sync).
 */

import { safeJsonParse } from '../safeJson.js';

export function registerGuildOperationsRoutes(app, deps) {
  const {
    auth,
    readRateLimit,
    writeRateLimit,
    requireGuildId,
    configStore,
    redis,
    addAuditLog,
    getAuditActor,
    pushEventQueue,
    sanitizeConfigForClient,
    GUILD_CACHE_TTL_S,
    ALLOWED_COUNTER_TYPES,
    snowflakePattern,
  } = deps;

  app.post('/api/slash-sync', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    if (!redis) {
      return res.status(503).json({ error: 'No Redis queue configured.' });
    }

    try {
      await pushEventQueue(redis, { type: 'sync_commands', guildId: req.guildId, requestedAt: new Date().toISOString() });
    } catch (err) {
      console.error('[server] slash-sync Redis queue error:', err.message);
      return res.status(503).json({ error: 'Redis event queue is currently unavailable.' });
    }
    await addAuditLog(redis, req.guildId, {
      ...getAuditActor(req),
      action: 'SLASH_SYNC',
      details: { guildId: req.guildId }
    });
    res.json({ queued: true, message: 'Slash sync event dispatched to real-time IPC queue. Bot will process instantly.' });
  });

  app.post('/api/config/post-selfrole-panel', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const { panelId } = req.body ?? {};
    if (!panelId || typeof panelId !== 'string') {
      return res.status(400).json({ error: 'panelId là bắt buộc.' });
    }

    const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
    const panels = config.selfRolePanels ?? [];
    const panel = panels.find(p => p.id === panelId);

    if (!panel) {
      return res.status(404).json({ error: 'Không tìm thấy thông tin nhóm Self-Role Panel này.' });
    }

    if (!panel.channelId) {
      return res.status(400).json({ error: 'Nhóm Panel này chưa được chọn Kênh Discord target.' });
    }

    if (!panel.roles || panel.roles.length === 0) {
      return res.status(400).json({ error: 'Nhóm Panel này chưa có Role nào.' });
    }

    if (redis) {
      try {
        await pushEventQueue(redis, {
          type: 'post_selfrole_panel',
          guildId: req.guildId,
          panelId: panel.id,
          requestedAt: new Date().toISOString()
        });
      } catch (err) {
        console.error('[server] post-selfrole-panel queue error:', err.message);
        return res.status(503).json({ error: 'Redis event queue không khả dụng, không thể gửi yêu cầu đăng Panel.' });
      }

      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'QUEUED_POST_SELFROLE_PANEL',
        details: { panelId: panel.id, channelId: panel.channelId }
      });

      return res.json({ success: true, queued: true, message: 'Đã gửi yêu cầu đăng Panel tới Discord Bot.' });
    }
    return res.status(503).json({ error: 'Bot Discord hiện chưa online hoặc không khả dụng.' });
  });

  app.post('/api/esports/test-notify', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
      if (!config.esportsChannelId) {
        return res.status(400).json({ error: 'Chưa cài đặt Kênh nhận thông báo Esports.' });
      }

      if (redis) {
        try {
          await pushEventQueue(redis, {
            type: 'esports_test_notify',
            guildId: req.guildId,
            channelId: config.esportsChannelId,
            requestedAt: new Date().toISOString()
          });
        } catch (queueErr) {
          console.error('[server] esports/test-notify queue error:', queueErr.message);
          return res.status(503).json({ error: 'Redis event queue không khả dụng.' });
        }
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'ESPORTS_TEST_NOTIFY',
          details: { channelId: config.esportsChannelId }
        });
        return res.json({ success: true, message: 'Đã gửi yêu cầu test thông báo tới Bot Worker!' });
      }

      return res.status(503).json({ error: 'Bot Client hiện chưa kết nối.' });
    } catch (err) {
      console.error('[server] Error sending test esports notify:', err.message);
      res.status(500).json({ error: `Lỗi khi gửi thông báo: ${err.message}` });
    }
  });

  app.get('/api/members', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const search = (req.query.search ?? '').toLowerCase().trim();
    const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit) || 20));

    // Try chunked Redis cache guild_cache:{id}:members:meta + :p:{idx}, falling back to legacy :members
    if (redis) {
      try {
        let parsedMembers = null;
        const rawMeta = await redis.get(`guild_cache:${req.guildId}:members:meta`);
        const memberMeta = safeJsonParse(rawMeta, null);

        if (memberMeta && typeof memberMeta.chunks === 'number' && memberMeta.chunks >= 0) {
          if (memberMeta.chunks === 0) {
            parsedMembers = [];
          } else {
            const chunkKeys = Array.from(
              { length: memberMeta.chunks },
              (_, idx) => `guild_cache:${req.guildId}:members:p:${idx}`
            );
            const rawChunks = typeof redis.mget === 'function'
              ? await redis.mget(...chunkKeys)
              : await Promise.all(chunkKeys.map((k) => redis.get(k)));
            const combined = [];
            let allValid = Array.isArray(rawChunks) && rawChunks.length === memberMeta.chunks;
            if (allValid) {
              for (const rawChunk of rawChunks) {
                const parsedChunk = safeJsonParse(rawChunk, null);
                if (!Array.isArray(parsedChunk)) {
                  allValid = false;
                  break;
                }
                combined.push(...parsedChunk);
              }
            }
            if (allValid) {
              parsedMembers = combined;
            }
          }
        }

        if (!Array.isArray(parsedMembers)) {
          const raw = await redis.get(`guild_cache:${req.guildId}:members`);
          parsedMembers = safeJsonParse(raw, null);
        }

        if (Array.isArray(parsedMembers)) {
          let members = parsedMembers;
          if (search) {
            members = members.filter(m =>
              m.username.toLowerCase().includes(search) ||
              m.displayName.toLowerCase().includes(search)
            );
          }
          members.sort((a, b) => (a.joinedAt ?? '').localeCompare(b.joinedAt ?? ''));
          const total = members.length;
          let cacheAgeMs = null;
          try {
            const meta = await redis.get(`guild_cache:${req.guildId}`);
            const metaData = safeJsonParse(meta, null);
            if (metaData?.updatedAt) cacheAgeMs = Date.now() - new Date(metaData.updatedAt).getTime();
          } catch { /* non-fatal */ }
          return res.json({
            total, page,
            members: members.slice((page - 1) * limit, page * limit),
            source: 'redis_cache',
            cacheAgeMs,
            stale: cacheAgeMs !== null ? cacheAgeMs > GUILD_CACHE_TTL_S * 1000 : false,
          });
        }
      } catch (err) {
        console.warn('[members] Redis cache read failed:', err.message);
      }
    }

    return res.status(503).json({
      error: 'Guild cache not available. Bot may be offline or guild not yet cached.',
      hint: 'The bot writes guild_cache to Redis on startup. Wait a few seconds and retry.',
    });
  });

  app.get('/api/guild-data', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    if (redis) {
      try {
        const raw = await redis.get(`guild_cache:${req.guildId}`);
        const data = safeJsonParse(raw, null);
        if (data) {
          const cacheAgeMs = data.updatedAt ? Date.now() - new Date(data.updatedAt).getTime() : null;
          return res.json({
            ...data,
            source: 'redis_cache',
            cacheAgeMs,
            stale: cacheAgeMs !== null ? cacheAgeMs > GUILD_CACHE_TTL_S * 1000 : false,
          });
        }
      } catch (err) {
        console.warn('[guild-data] Redis cache read failed:', err.message);
      }
    }

    return res.status(503).json({
      error: 'Guild cache not available. Bot may be offline or guild not yet cached.',
      hint: 'The bot writes guild_cache to Redis on startup. Wait a few seconds and retry.',
    });
  });

  app.post('/api/guilds/:guildId/command-toggle', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const guildId = req.guildId;
    const { commandName, enabled } = req.body ?? {};
    const normalizedCmd = String(commandName ?? '').trim().toLowerCase().replace(/^!+/, '');
    if (!normalizedCmd || normalizedCmd.length > 64 || typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'Cần truyền commandName và enabled (boolean).' });
    }

    let disabledCommands;
    if (typeof configStore.toggleCommand === 'function') {
      const result = await configStore.toggleCommand(guildId, normalizedCmd, enabled);
      disabledCommands = result.disabledCommands;
    } else {
      const currentConfig = await configStore.getGuildConfig(guildId, { fresh: true });
      const disabledSet = new Set((currentConfig.disabledCommands ?? []).map((c) => String(c).trim().toLowerCase()).filter(Boolean));
      if (enabled) disabledSet.delete(normalizedCmd);
      else disabledSet.add(normalizedCmd);
      const updatedConfig = await configStore.updateGuildConfig(guildId, {
        disabledCommands: Array.from(disabledSet)
      });
      disabledCommands = updatedConfig.disabledCommands;
    }

    if (redis) {
      await addAuditLog(redis, guildId, {
        ...getAuditActor(req),
        action: enabled ? 'ENABLE_COMMAND' : 'DISABLE_COMMAND',
        details: { commandName: normalizedCmd }
      });
      await pushEventQueue(redis, {
        type: 'invalidate_config',
        guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }

    res.json({ success: true, disabledCommands });
  });

  app.post('/api/guilds/:guildId/temp-vc-setup', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      await configStore.updateGuildConfig(req.guildId, {
        tempVcEnabled: true
      });

      if (redis) {
        try {
          await pushEventQueue(redis, {
            type: 'setup_temp_vc',
            guildId: req.guildId,
            requestedAt: new Date().toISOString()
          });
        } catch (queueErr) {
          return res.status(503).json({
            error: `Không thể gửi yêu cầu khởi tạo VoiceMaster tới Bot qua event_queue: ${queueErr.message}`,
            code: 'QUEUE_UNAVAILABLE'
          });
        }

        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'TEMP_VC_SETUP',
          details: { tempVcEnabled: true, queued: true }
        });
      }

      return res.json({
        success: true,
        queued: Boolean(redis),
        message: redis
          ? 'Đã gửi yêu cầu khởi tạo VoiceMaster tới Bot (đang tạo kênh trong Discord).'
          : 'Đã kích hoạt cấu hình VoiceMaster thành công!'
      });
    } catch (err) {
      console.error('[server] temp-vc-setup error:', err);
      const isPermErr = err?.code === 50013 || /permission/i.test(err?.message ?? '');
      const detail = isPermErr
        ? 'Bot thiếu quyền Manage Channels (Quản lý kênh) trong Server Discord.'
        : (err?.message || 'Internal server error');
      return res.status(500).json({ error: `Lỗi khi tự động khởi tạo VoiceMaster: ${detail}` });
    }
  });

  app.post('/api/guilds/:guildId/temp-vc-reset', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const currentCfg = await configStore.getGuildConfig(req.guildId, { fresh: true });
      const prevMasterChannelId = currentCfg?.tempVcMasterChannelId || '';
      const prevControlChannelId = currentCfg?.tempVcControlChannelId || '';

      if (redis) {
        try {
          await pushEventQueue(redis, {
            type: 'reset_temp_vc',
            guildId: req.guildId,
            masterChannelId: prevMasterChannelId,
            controlChannelId: prevControlChannelId,
            requestedAt: new Date().toISOString()
          });
        } catch (queueErr) {
          return res.status(503).json({
            error: `Không thể gửi yêu cầu reset VoiceMaster tới Bot qua event_queue: ${queueErr.message}`,
            code: 'QUEUE_UNAVAILABLE'
          });
        }
      }

      await configStore.updateGuildConfig(req.guildId, {
        tempVcEnabled: false,
        tempVcMasterChannelId: '',
        tempVcCategoryId: '',
        tempVcControlChannelId: ''
      });
      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'TEMP_VC_RESET',
          details: { tempVcEnabled: false, queued: true }
        });
      }
      return res.json({
        success: true,
        queued: Boolean(redis),
        message: redis
          ? 'Đã reset cấu hình và gửi yêu cầu xóa kênh Master tới Bot.'
          : 'Đã reset cấu hình VoiceMaster thành công.'
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Guild Configuration Lifecycle Endpoints (Archive / Restore / Reset)
  app.post('/api/guilds/:guildId/archive', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const config = await configStore.archiveGuildConfig(req.guildId);

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'ARCHIVE_CONFIG',
          details: { guildId: req.guildId }
        });
      }

      return res.json({
        success: true,
        archived: true,
        message: 'Cấu hình guild đã được lưu trữ (archived).',
        config: sanitizeConfigForClient(config)
      });
    } catch (err) {
      console.error('[server] archive config error:', err);
      return res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  app.post('/api/guilds/:guildId/restore', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const config = await configStore.restoreGuildConfig(req.guildId);

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'RESTORE_CONFIG',
          details: { guildId: req.guildId }
        });
      }

      return res.json({
        success: true,
        archived: false,
        message: 'Cấu hình guild đã được khôi phục thành công.',
        config: sanitizeConfigForClient(config)
      });
    } catch (err) {
      console.error('[server] restore config error:', err);
      return res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  app.post('/api/guilds/:guildId/reset', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const { confirmGuildId } = req.body ?? {};
      if (confirmGuildId !== req.guildId) {
        return res.status(400).json({
          error: 'Thao tác reset cấu hình có tính phá hủy. Vui lòng gửi confirmGuildId trùng khớp với guildId để xác nhận.'
        });
      }

      const config = await configStore.resetGuildConfig(req.guildId);

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'RESET_CONFIG',
          details: { guildId: req.guildId }
        });
        await pushEventQueue(redis, {
          type: 'invalidate_config',
          guildId: req.guildId,
          requestedAt: new Date().toISOString(),
        }).catch(() => null);
      }

      return res.json({
        success: true,
        message: 'Cấu hình guild đã được reset về mặc định thành công.',
        config: sanitizeConfigForClient(config)
      });
    } catch (err) {
      console.error('[server] reset config error:', err);
      return res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  // Counters Plugin REST Endpoints
  app.get('/api/guilds/:guildId/counters', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const { enrichCounterWithLiveStats, readGuildCacheMeta } = await import('../bot/services/countersEngine.js');
      const [config, cachedMeta] = await Promise.all([
        configStore.getGuildConfig(req.guildId, { fresh: true }),
        readGuildCacheMeta(redis, req.guildId),
      ]);
      const rawCounters = config.counters || [];
      const enrichedCounters = await Promise.all(
        rawCounters.map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId, cachedMeta))
      );

      return res.json({
        success: true,
        countersEnabled: config.countersEnabled !== false,
        configVersion: config.configVersion,
        counters: enrichedCounters
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/guilds/:guildId/counters', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      let bodyData = req.body || {};
      if (typeof bodyData === 'string') {
        try {
          bodyData = JSON.parse(bodyData);
        } catch {
          return res.status(400).json({ error: 'Invalid JSON request body.' });
        }
      }
      if (!bodyData || typeof bodyData !== 'object' || Array.isArray(bodyData)) {
        return res.status(400).json({ error: 'Request body must be a JSON object.' });
      }
      const { mode, counter, countersEnabled } = bodyData;
      if (mode !== undefined && mode !== null && mode !== 'default') {
        return res.status(400).json({ error: 'Invalid mode. Supported mode: default.' });
      }
      if (countersEnabled !== undefined && typeof countersEnabled !== 'boolean') {
        return res.status(400).json({ error: 'countersEnabled must be a boolean.' });
      }

      let counterObj = null;
      if (counter !== undefined && counter !== null) {
        counterObj = counter;
        if (typeof counter === 'string') {
          try {
            counterObj = JSON.parse(counter);
          } catch {
            return res.status(400).json({ error: 'Invalid JSON payload for counter.' });
          }
        }
        if (!counterObj || typeof counterObj !== 'object' || Array.isArray(counterObj) || !counterObj.type) {
          return res.status(400).json({ error: 'Invalid counter object: type is required.' });
        }
        if (!ALLOWED_COUNTER_TYPES.has(String(counterObj.type))) {
          return res.status(400).json({ error: `Invalid counter type: ${counterObj.type}` });
        }
        if (counterObj.roleId && !snowflakePattern.test(String(counterObj.roleId).trim())) {
          return res.status(400).json({ error: 'Invalid counter roleId snowflake.' });
        }
      }

      let latestConfig;
      if (typeof configStore.upsertCounter === 'function') {
        if (counterObj) {
          const currentForOwnership = await configStore.getGuildConfig(req.guildId, { fresh: true }).catch(() => null);
          const existingMatch = counterObj.id
            ? (currentForOwnership?.counters || []).find((c) => c.id === counterObj.id)
            : null;
          counterObj = { ...counterObj, channelId: existingMatch?.channelId ?? null };
        }
        const upserted = await configStore.upsertCounter(req.guildId, {
          mode: mode ?? null,
          counter: counterObj,
          countersEnabled,
        });
        latestConfig = upserted.config;
      } else {
        const current = await configStore.getGuildConfig(req.guildId, { fresh: true });
        let updatedCounters = [...(current.counters || [])];
        if (counterObj) {
          if (!counterObj.id) counterObj.id = `counter_${counterObj.type}_${Date.now()}`;
          const idx = updatedCounters.findIndex(c => c.id === counterObj.id);
          const safeCounter = {
            ...counterObj,
            channelId: idx >= 0 ? (updatedCounters[idx].channelId ?? null) : null,
          };
          if (idx >= 0) updatedCounters[idx] = { ...updatedCounters[idx], ...safeCounter };
          else updatedCounters.push(safeCounter);
        }
        const nextEnabled = typeof countersEnabled === 'boolean'
          ? countersEnabled
          : (mode === 'default' || Boolean(counterObj) ? true : (current.countersEnabled !== false));
        latestConfig = await configStore.updateGuildConfig(req.guildId, {
          countersEnabled: nextEnabled,
          counters: updatedCounters,
        });
      }

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'UPSERT_COUNTER',
          details: {
            mode: mode ?? null,
            counterId: counterObj?.id ?? null,
            counterType: counterObj?.type ?? null,
            countersEnabled: latestConfig.countersEnabled,
          }
        });
      }

      const { enrichCounterWithLiveStats, readGuildCacheMeta } = await import('../bot/services/countersEngine.js');

      let queued = false;
      let queueWarning = null;
      const shouldEnqueueSync = Boolean(
        redis &&
        latestConfig.countersEnabled !== false &&
        (mode === 'default' || (counterObj && counterObj.enabled !== false) || countersEnabled === true)
      );
      if (shouldEnqueueSync) {
        try {
          await pushEventQueue(redis, {
            type: 'create_counter_channels',
            guildId: req.guildId,
            requestedAt: new Date().toISOString()
          });
          queued = true;
        } catch (queueErr) {
          console.warn('[server] Counter saved but failed to enqueue create_counter_channels:', queueErr.message);
          queueWarning = 'queue_unavailable';
        }
      }

      const cachedMeta = await readGuildCacheMeta(redis, req.guildId);
      const enrichedCounters = await Promise.all(
        (latestConfig.counters || []).map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId, cachedMeta))
      );

      return res.status(queued ? 202 : 200).json({
        success: true,
        queued,
        ...(queueWarning ? { warning: queueWarning } : {}),
        countersEnabled: latestConfig.countersEnabled !== false,
        configVersion: latestConfig.configVersion,
        counters: enrichedCounters
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/guilds/:guildId/counters/:counterId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const counterId = String(req.params.counterId ?? '').trim();
      if (!counterId || counterId.length > 128) {
        return res.status(400).json({ error: 'Invalid counterId.' });
      }

      let targetCounter = null;
      let updatedCounters = [];
      let configVersion;
      if (typeof configStore.deleteCounter === 'function') {
        const resDel = await configStore.deleteCounter(req.guildId, counterId);
        targetCounter = resDel.deletedCounter;
        updatedCounters = resDel.counters || [];
        configVersion = resDel.configVersion ?? resDel.config?.configVersion;
      } else {
        const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
        targetCounter = (config.counters || []).find(c => c.id === counterId) ?? null;
        updatedCounters = (config.counters || []).filter(c => c.id !== counterId);
        const updated = await configStore.updateGuildConfig(req.guildId, { counters: updatedCounters });
        configVersion = updated?.configVersion;
      }

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'DELETE_COUNTER',
          details: { counterId, channelId: targetCounter?.channelId ?? null }
        });
      }

      let channelDeleteQueued = false;
      if (redis && (targetCounter?.channelId || updatedCounters.length === 0)) {
        try {
          await pushEventQueue(redis, {
            type: 'delete_counter_channel',
            guildId: req.guildId,
            channelId: targetCounter?.channelId ?? null,
            requestedAt: new Date().toISOString()
          });
          channelDeleteQueued = true;
        } catch (queueErr) {
          console.warn('[server] Counter deleted from config but failed to enqueue delete_counter_channel:', queueErr.message);
        }
      }

      const { enrichCounterWithLiveStats, readGuildCacheMeta } = await import('../bot/services/countersEngine.js');
      const cachedMeta = await readGuildCacheMeta(redis, req.guildId);
      const enrichedCounters = await Promise.all(updatedCounters.map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId, cachedMeta)));

      return res.json({ success: true, channelDeleteQueued, configVersion, counters: enrichedCounters });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/guilds/:guildId/counters/sync', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const { enrichCounterWithLiveStats, readGuildCacheMeta } = await import('../bot/services/countersEngine.js');

      if (!redis) {
        return res.status(503).json({ error: 'Redis event queue is not configured.' });
      }

      try {
        await pushEventQueue(redis, {
          type: 'create_counter_channels',
          guildId: req.guildId,
          requestedAt: new Date().toISOString()
        });
      } catch (queueErr) {
        console.error('[server] counters/sync queue error:', queueErr.message);
        return res.status(503).json({ error: 'Redis event queue is currently unavailable.' });
      }

      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'SYNC_COUNTERS',
        details: { guildId: req.guildId }
      });

      const [latestConfig, cachedMeta] = await Promise.all([
        configStore.getGuildConfig(req.guildId, { fresh: true }),
        readGuildCacheMeta(redis, req.guildId),
      ]);
      const enrichedCounters = await Promise.all(
        (latestConfig.counters || []).map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId, cachedMeta))
      );

      return res.status(202).json({
        success: true,
        queued: true,
        configVersion: latestConfig.configVersion,
        counters: enrichedCounters,
        message: `Đã gửi yêu cầu tạo/cập nhật ${enrichedCounters.length} kênh Counter.`
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
}
