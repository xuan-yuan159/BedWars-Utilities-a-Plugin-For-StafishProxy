class TabManager {
  /**
   * 管理 Tab 战绩后缀与对局内轮播状态
   */
  constructor(api, apiService, statsFormatter, bwuInstance) {
    this.api = api;
    this.apiService = apiService;
    this.statsFormatter = statsFormatter;
    this.bwu = bwuInstance;
    this.managedPlayers = new Map();
    this.pendingPlayerRetries = new Map();
    this.activePlayerRenders = new Map(); // 按玩家记录当前有效渲染，Denicker 更新真实名时可废弃旧结果
    this.renderGeneration = 0; // 每次 /who、rerank 或切图后递增，阻止旧异步结果回写 Tab
    this.pingSuppressedGeneration = -1; // 记录禁止 Aurora Ping 的开局 /who 或 rerank 渲染代次
    this.maxPlayerRenderRetries = 4;
    this.playerRenderRetryDelayMs = 400;
    
    // Tab alternation state
    this.showingGameStats = false;
    this.tabAlternationInterval = null;
    this.cachedRegularStats = new Map(); // Store regular stats suffixes
    this.displayRefreshInterval = null; // 定时重挂后缀，避免名字颜色状态被旧渲染卡住
    this.displayRefreshIntervalMs = 1500; // 定时重挂后缀的间隔，覆盖玩家复活后的颜色恢复
  }

  /**
   * Start alternating between regular stats and game stats in tab
   */
  startTabAlternation() {
    if (this.tabAlternationInterval) {
      return; // Already running
    }

    if (!this.api.config.get("inGameTracker.showInTab")) {
      return; // Feature disabled
    }

    const delaySeconds = this.api.config.get("inGameTracker.tabDelay") || 5;
    const delayMs = delaySeconds * 1000;

    this.api.debugLog(`[BWU TabManager] Starting tab alternation with ${delaySeconds}s delay`);

    this.tabAlternationInterval = setInterval(() => {
      this._toggleTabStats();
    }, delayMs);
  }

  /**
   * 停止对局内轮播并恢复常规战绩显示
   */
  stopTabAlternation() {
    if (this.tabAlternationInterval) {
      clearInterval(this.tabAlternationInterval);
      this.tabAlternationInterval = null;
    }

    // Restore regular stats
    if (this.showingGameStats) {
      this.showingGameStats = false;
      this._restoreRegularStats();
    }

    this.stopDisplayRefreshLoop(); // 对局轮播结束后停止周期性重刷
    this.cachedRegularStats.clear();
    this.api.debugLog(`[BWU TabManager] Stopped tab alternation`);
  }

  /**
   * Toggle between regular stats and game stats display
   */
  _toggleTabStats() {
    if (!this.bwu.inGameTracker.isTracking) {
      return; // No game in progress
    }

    if (this.showingGameStats) {
      this.showingGameStats = false;
      this._restoreRegularStats();
      return;
    }

    if (!this._hasAnyRenderableGameStats()) {
      this._restoreRegularStats();
      return;
    }

    this.showingGameStats = true;
    this._showGameStats();
  }

  /**
   * 在 Tab 中显示对局内实时数据，并同步刷新名字颜色状态
   */
  _showGameStats() {
    for (const [playerName, data] of this.managedPlayers.entries()) {
      if (!data.uuid) continue;

      const gameStats = this._getGameStatsForEntry(playerName, data);
      const hasRenderableStats = this._hasNonZeroEnabledGameStats(gameStats);

      if (hasRenderableStats) {
        const gameStatsSuffix = this.statsFormatter.formatGameStatsForTab(gameStats);
        if (gameStatsSuffix) {
          this._applyDisplayNameSuffix(data.uuid, gameStatsSuffix); // 轮播到对局数据时强制重建显示名
          continue;
        }
      }

      const cachedSuffix = this.cachedRegularStats.get(playerName);
      if (cachedSuffix) {
        this._applyDisplayNameSuffix(data.uuid, cachedSuffix); // 无对局数据时回落常规后缀并刷新颜色
      }
    }
  }

  /**
   * 从缓存恢复常规战绩后缀，并同步刷新名字颜色状态
   */
  _restoreRegularStats() {
    for (const [playerName, data] of this.managedPlayers.entries()) {
      if (!data.uuid) continue;

      const cachedSuffix = this.cachedRegularStats.get(playerName);
      if (cachedSuffix) {
        this._applyDisplayNameSuffix(data.uuid, cachedSuffix); // 切回常规战绩时也重新挂载后缀
      }
    }
  }

  /**
   * 在对局数据变化时刷新单个玩家的 Tab 后缀
   */
  updatePlayerGameStats(playerName) {
    if (!this.showingGameStats) return;
    if (!this.api.config.get("inGameTracker.showInTab")) return;

    const managedEntry = this._findManagedPlayerEntry(playerName);
    if (!managedEntry?.data?.uuid) return;
    const { key: managedPlayerName, data } = managedEntry;

    const gameStats = this._getGameStatsForEntry(managedPlayerName, data);
    if (!gameStats) return;

    if (this._hasNonZeroEnabledGameStats(gameStats)) {
      const gameStatsSuffix = this.statsFormatter.formatGameStatsForTab(gameStats);
      if (gameStatsSuffix) {
        this._applyDisplayNameSuffix(data.uuid, gameStatsSuffix); // 重新挂载后缀，确保复活后的名字颜色被刷新
      }
      return;
    }

    const cachedSuffix = this.cachedRegularStats.get(managedPlayerName);
    if (cachedSuffix) {
      this._applyDisplayNameSuffix(data.uuid, cachedSuffix); // 回退到常规后缀时同步刷新名字颜色
    }
  }

  /**
   * 使尚未完成的 Tab 查询和延迟重试失效，但保留已经显示的玩家后缀。
   */
  invalidatePendingRenders() {
    this.renderGeneration++; // 后续异步结果必须属于新的渲染代次
    this.pingSuppressedGeneration = -1; // 新代次由下一次批量入口重新决定是否允许 Aurora Ping
    this.activePlayerRenders.clear(); // 已在执行的旧渲染完成后不能再覆盖新一轮结果
    for (const [pendingName, pending] of this.pendingPlayerRetries.entries()) {
      clearTimeout(pending.timeoutId);
      this.pendingPlayerRetries.delete(pendingName); // 生命周期切换后不再执行旧玩家重试
    }
  }

  /**
   * 清理已管理的玩家并在必要时关闭重刷循环。
   */
  clearManagedPlayers(type = "all") {
    this.invalidatePendingRenders(); // 清空 Tab 前先阻止旧异步结果重新写回
    for (const [name, data] of this.managedPlayers.entries()) {
      if (type === "all" || data.type === type) {
        if (data.uuid) {
          this.api.clearDisplayNameSuffix(data.uuid);
        }
        this.managedPlayers.delete(name);
        this.cachedRegularStats.delete(name);
        this._clearPendingRetry(name);
      }
    }

    if (this.managedPlayers.size === 0) {
      this.stopDisplayRefreshLoop(); // 没有受管玩家时停止定时刷新
    }
  }

  /**
   * 按固定渲染代次批量查询玩家战绩，网络并发统一交由 API 数据源队列控制。
   */
  async addPlayersStatsToTabBatch(playerPairs, includePing = true) {
    if (!Array.isArray(playerPairs) || playerPairs.length === 0) {
      return;
    }

    const queue = playerPairs.filter((pair) => pair?.originalName);
    if (queue.length === 0) {
      return;
    }

    const batchGeneration = this.renderGeneration;
    this.pingSuppressedGeneration = includePing
      ? -1
      : batchGeneration; // 开局自动 /who 与手动 rerank 整轮都不访问 Aurora Ping

    await Promise.all(
      queue.map((currentPair) =>
        this.addPlayerStatsToTab(
          currentPair.originalName,
          currentPair.resolvedName,
          0,
          batchGeneration
        )
      )
    ); // Tab 只负责等待和渲染，Nether/Hypixel 队列负责限制实际网络请求数
  }

  /**
   * 按大小写不敏感方式查找尚未执行的 Tab 重试。
   */
  _findPendingPlayerRetryEntry(playerName) {
    if (!playerName || typeof playerName !== "string") {
      return null;
    }

    const directEntry = this.pendingPlayerRetries.get(playerName);
    if (directEntry) {
      return { key: playerName, data: directEntry };
    }

    const lowerName = playerName.toLowerCase();
    for (const [pendingName, data] of this.pendingPlayerRetries.entries()) {
      if (pendingName.toLowerCase() === lowerName) {
        return { key: pendingName, data };
      }
    }
    return null;
  }

  /**
   * 清除指定玩家尚未执行的 Tab 重试。
   */
  _clearPendingRetry(playerName) {
    const pendingEntry = this._findPendingPlayerRetryEntry(playerName);
    if (!pendingEntry) {
      return;
    }

    clearTimeout(pendingEntry.data.timeoutId);
    this.pendingPlayerRetries.delete(pendingEntry.key);
  }

  /**
   * 安排同一渲染代次的 Tab 重试，旧代次不会继续创建定时器。
   */
  _schedulePlayerRetry(
    originalPlayerName,
    resolvedPlayerName,
    nextAttempt,
    reason,
    generation = this.renderGeneration
  ) {
    if (generation !== this.renderGeneration) {
      return;
    }

    if (this._findManagedPlayerEntry(originalPlayerName)) {
      this._clearPendingRetry(originalPlayerName);
      return;
    }

    if (nextAttempt > this.maxPlayerRenderRetries) {
      this._clearPendingRetry(originalPlayerName);
      this.api.debugLog(
        `[BWU TabManager] Retry limit reached for ${originalPlayerName} (${reason})`
      );
      return;
    }

    const pendingEntry = this._findPendingPlayerRetryEntry(originalPlayerName);
    if (pendingEntry) {
      const pending = pendingEntry.data;
      if (pending.attempt >= nextAttempt) {
        pending.resolvedName = resolvedPlayerName;
        this.pendingPlayerRetries.set(pendingEntry.key, pending);
        return;
      }
      clearTimeout(pending.timeoutId);
      this.pendingPlayerRetries.delete(pendingEntry.key);
    }

    const timeoutId = setTimeout(() => {
      const latestPending = this.pendingPlayerRetries.get(originalPlayerName);
      if (
        !latestPending ||
        latestPending.timeoutId !== timeoutId ||
        latestPending.generation !== this.renderGeneration
      ) {
        return;
      }

      this.pendingPlayerRetries.delete(originalPlayerName);
      void this.addPlayerStatsToTab(
        originalPlayerName,
        latestPending.resolvedName,
        nextAttempt,
        latestPending.generation
      );
    }, this.playerRenderRetryDelayMs);

    this.pendingPlayerRetries.set(originalPlayerName, {
      timeoutId,
      attempt: nextAttempt,
      resolvedName: resolvedPlayerName,
      generation, // 重试回调必须与创建它的 Tab 代次一致
    });
  }

  /**
   * 持续重挂 Tab 后缀，保证服务端更新名字颜色后客户端也能同步显示
   */
  startDisplayRefreshLoop() {
    if (this.displayRefreshInterval) {
      return;
    }

    this.displayRefreshInterval = setInterval(() => {
      this.refreshManagedPlayerDisplayNames();
    }, this.displayRefreshIntervalMs);
  }

  /**
   * 停止周期性重挂 Tab 后缀
   */
  stopDisplayRefreshLoop() {
    if (!this.displayRefreshInterval) {
      return;
    }

    clearInterval(this.displayRefreshInterval);
    this.displayRefreshInterval = null;
  }

  /**
   * 重新为所有已管理玩家挂载当前应显示的 Tab 后缀
   */
  refreshManagedPlayerDisplayNames() {
    if (this.managedPlayers.size === 0) {
      this.stopDisplayRefreshLoop(); // 空列表时自动关闭循环
      return;
    }

    for (const [playerName, data] of this.managedPlayers.entries()) {
      if (!data?.uuid) continue;

      const suffix = this._resolveDisplaySuffixForManagedPlayer(playerName, data);
      if (!suffix) continue;

      this._applyDisplayNameSuffix(data.uuid, suffix); // 先清再挂，强制刷新名字颜色状态
    }
  }

  /**
   * 根据当前轮播状态计算玩家应该显示的后缀内容
   */
  _resolveDisplaySuffixForManagedPlayer(playerName, data) {
    if (this.showingGameStats) {
      const gameStats = this._getGameStatsForEntry(playerName, data);
      if (this._hasNonZeroEnabledGameStats(gameStats)) {
        const gameStatsSuffix =
          this.statsFormatter.formatGameStatsForTab(gameStats);
        if (gameStatsSuffix) {
          return gameStatsSuffix;
        }
      }
    }

    return this.cachedRegularStats.get(playerName) || "";
  }

  /**
   * 通过先清理再设置的方式重建显示名，避免灰名状态残留
   */
  _applyDisplayNameSuffix(playerUuid, suffix) {
    if (!playerUuid) {
      return;
    }

    if (!suffix) {
      this.api.clearDisplayNameSuffix(playerUuid); // 没有后缀时直接清理显示名后缀
      return;
    }

    this.api.clearDisplayNameSuffix(playerUuid); // 先移除旧后缀，避免沿用死亡时的灰名缓存
    this.api.setDisplayNameSuffix(playerUuid, suffix); // 重新挂载最新后缀，触发名字颜色重新计算
  }

  /**
   * 判断异步查询是否仍是该玩家当前唯一有效的 Tab 渲染。
   */
  _isCurrentPlayerRender(renderKey, renderToken, generation) {
    const activeRender = this.activePlayerRenders.get(renderKey);
    return (
      generation === this.renderGeneration &&
      activeRender?.token === renderToken &&
      activeRender.generation === generation
    );
  }

  /**
   * Denicker 解析出真实名后，按大小写不敏感方式废弃旧 Nick 渲染并重新查询。
   */
  refreshResolvedPlayer(originalPlayerName, resolvedPlayerName) {
    const normalizedOriginalName = String(originalPlayerName || "").trim();
    const normalizedResolvedName = String(resolvedPlayerName || "").trim();
    if (!normalizedOriginalName || !normalizedResolvedName) {
      return false;
    }

    const renderKey = normalizedOriginalName.toLowerCase();
    const managedEntry = this._findManagedPlayerEntry(normalizedOriginalName);
    const pendingEntry = this._findPendingPlayerRetryEntry(
      normalizedOriginalName
    );
    const activeRender = this.activePlayerRenders.get(renderKey);
    if (!managedEntry && !pendingEntry && !activeRender) {
      return false; // 当前 Tab 没有处理该玩家时只保存映射，不额外创建查询
    }

    const canonicalOriginalName =
      managedEntry?.key ||
      pendingEntry?.key ||
      activeRender?.originalName ||
      normalizedOriginalName;
    this._clearPendingRetry(canonicalOriginalName);
    void this.addPlayerStatsToTab(
      canonicalOriginalName,
      normalizedResolvedName,
      0,
      this.renderGeneration
    ); // 新真实名渲染会覆盖 activePlayerRenders，使旧异步结果自动失效
    return true;
  }

  /**
   * 在常规战绩已经显示后异步补充 Ping，避免可选接口阻塞整批 Tab 渲染。
   */
  async _refreshPlayerPingSuffix(
    originalPlayerName,
    resolvedPlayerName,
    displayUuid,
    stats,
    generation
  ) {
    const statsUuid = await this.apiService.getUuid(resolvedPlayerName);
    if (!statsUuid || generation !== this.renderGeneration) {
      return;
    }

    const ping = await this.apiService.getPlayerPing(statsUuid);
    if (ping === null || generation !== this.renderGeneration) {
      return;
    }

    const managedEntry = this._findManagedPlayerEntry(originalPlayerName);
    if (
      !managedEntry?.data ||
      managedEntry.data.uuid !== displayUuid ||
      String(managedEntry.data.resolvedName || "").toLowerCase() !==
        resolvedPlayerName.toLowerCase()
    ) {
      return; // 玩家已离开、被重新解析或进入新一轮渲染时丢弃迟到 Ping
    }

    const statsSuffix = this.statsFormatter.formatStats(
      "tab",
      resolvedPlayerName,
      stats,
      ping
    );
    this.cachedRegularStats.set(managedEntry.key, statsSuffix);
    const displaySuffix = this._resolveDisplaySuffixForManagedPlayer(
      managedEntry.key,
      managedEntry.data
    );
    if (displaySuffix) {
      this._applyDisplayNameSuffix(displayUuid, displaySuffix); // 仅更新仍受管的同一玩家，避免迟到 Ping 写回旧局
    }
  }

  /**
   * 判断当前 Tab 渲染代次是否允许访问可选的 Aurora Ping 接口。
   */
  _shouldFetchPingForGeneration(generation) {
    return generation !== this.pingSuppressedGeneration;
  }

  /**
   * 查询单个玩家并在渲染代次仍有效时挂载 Tab 战绩后缀。
   */
  async addPlayerStatsToTab(
    originalPlayerName,
    resolvedPlayerName,
    attempt = 0,
    generation = this.renderGeneration
  ) {
    if (generation !== this.renderGeneration) {
      return;
    }

    const resolvedName = resolvedPlayerName || originalPlayerName;
    const renderKey = String(originalPlayerName || "").toLowerCase();
    const existingRender = this.activePlayerRenders.get(renderKey);
    if (
      existingRender?.generation === generation &&
      existingRender.resolvedName.toLowerCase() === resolvedName.toLowerCase()
    ) {
      return; // 同一玩家同一真实名已经查询中时不重复创建 Tab 渲染
    }

    const renderToken = {};
    this.activePlayerRenders.set(renderKey, {
      token: renderToken,
      generation,
      originalName: originalPlayerName,
      resolvedName,
    }); // 后续真实名更新会替换令牌，使当前查询无法写回
    let playerUuid = null;

    try {
      const existingManagedEntry =
        this._findManagedPlayerEntry(originalPlayerName);
      if (existingManagedEntry) {
        const existingManaged = existingManagedEntry.data;
        const existingResolvedName =
          existingManaged.resolvedName || originalPlayerName;
        if (
          existingResolvedName.toLowerCase() !== resolvedName.toLowerCase()
        ) {
          if (existingManaged.uuid) {
            this.api.clearDisplayNameSuffix(existingManaged.uuid); // 真实名确认后立即移除旧 Nick 或 unavailable 后缀
          }
          this.managedPlayers.delete(existingManagedEntry.key);
          this.cachedRegularStats.delete(existingManagedEntry.key); // Denicker 得到真实名称后丢弃旧 Nick 后缀并重新查询战绩
        } else {
          this._clearPendingRetry(originalPlayerName);
          return;
        }

        this._clearPendingRetry(originalPlayerName);
      }

      const me = this.api.getCurrentPlayer();
      const myRealName = me ? me.name : null;

      if (
        myRealName &&
        resolvedName.toLowerCase() === myRealName.toLowerCase()
      ) {
        const playerByNick = this.api.getPlayerByName(originalPlayerName);
        playerUuid = playerByNick?.uuid || me?.uuid || null; // 使用局部 UUID，禁止污染 getCurrentPlayer() 返回对象
      } else {
        let player = this.api.getPlayerByName(originalPlayerName);
        if (
          !player?.uuid &&
          resolvedName &&
          resolvedName.toLowerCase() !== originalPlayerName.toLowerCase()
        ) {
          player = this.api.getPlayerByName(resolvedName);
        }
        playerUuid = player?.uuid || null;
      }

      if (!playerUuid) {
        this._schedulePlayerRetry(
          originalPlayerName,
          resolvedName,
          attempt + 1,
          "player uuid unavailable",
          generation
        );
        return;
      }
      this._clearPendingRetry(originalPlayerName);
      if (this._findManagedPlayerEntry(originalPlayerName)) return;

      const finalNameForStats = resolvedName;
      const canReuseDisplayUuid =
        finalNameForStats.toLowerCase() === originalPlayerName.toLowerCase();
      const stats = await this.apiService.getPlayerStats(
        finalNameForStats,
        canReuseDisplayUuid ? playerUuid : null
      ); // 普通玩家复用 /who UUID；已解析 Nick 必须按真实名重新确认 UUID

      if (!this._isCurrentPlayerRender(renderKey, renderToken, generation)) {
        return; // rerank 或切图后只允许新一轮结果修改 Tab
      }

      const statsSuffix = this.statsFormatter.formatStats(
        "tab",
        finalNameForStats,
        stats,
        null
      );

      // Cache the regular stats suffix for alternation
      this.cachedRegularStats.set(originalPlayerName, statsSuffix);

      // Only set regular stats if not currently showing game stats
      if (!this.showingGameStats) {
        this._applyDisplayNameSuffix(playerUuid, statsSuffix); // 首次渲染时也走重建逻辑，避免锁住旧名字颜色
      } else {
        const gameStats =
          this.bwu.inGameTracker.getPlayerStats(originalPlayerName) ||
          this.bwu.inGameTracker.getPlayerStats(finalNameForStats);
        if (this._hasNonZeroEnabledGameStats(gameStats)) {
          const gameStatsSuffix = this.statsFormatter.formatGameStatsForTab(gameStats);
          this._applyDisplayNameSuffix(playerUuid, gameStatsSuffix || statsSuffix); // 对局后缀优先，同时强制刷新名字颜色
        } else {
          this._applyDisplayNameSuffix(playerUuid, statsSuffix); // 无对局数据时回落常规后缀
        }
      }

      this.managedPlayers.set(originalPlayerName, {
        type: "auto-stats",
        uuid: playerUuid,
        resolvedName: finalNameForStats,
      });
      this.startDisplayRefreshLoop(); // 开始周期性重刷，覆盖玩家死亡/复活后的颜色切换

      if (
        this._shouldFetchPingForGeneration(generation) &&
        this.api.config.get("stats.showPing.enabled") &&
        stats &&
        !stats.isNicked &&
        !stats.unavailable
      ) {
        void this._refreshPlayerPingSuffix(
          originalPlayerName,
          finalNameForStats,
          playerUuid,
          stats,
          generation
        ).catch((error) => {
          this.api.debugLog(
            `[BWU TabManager] Failed to refresh ping for ${originalPlayerName}: ${error?.message ?? error}`
          );
        }); // Ping 是可选增强，不阻塞后续玩家战绩渲染
      }
    } catch (error) {
      if (!this._isCurrentPlayerRender(renderKey, renderToken, generation)) {
        return; // 旧代次异常完成后不再安排重试或写入降级后缀
      }

      console.error(
        `[BWU] Failed to add stats to tab for ${originalPlayerName}: ${error.stack}`
      );

      if (this._findManagedPlayerEntry(originalPlayerName)) {
        return;
      }

      if (attempt < this.maxPlayerRenderRetries) {
        this._schedulePlayerRetry(
          originalPlayerName,
          resolvedName,
          attempt + 1,
          "tab render exception",
          generation
        );
        return;
      }

      if (playerUuid) {
        const fallbackSuffix = this.statsFormatter.formatStats(
          "tab",
          resolvedName,
          null,
          null
        );

        this.cachedRegularStats.set(originalPlayerName, fallbackSuffix);
        if (!this.showingGameStats) {
          this._applyDisplayNameSuffix(playerUuid, fallbackSuffix); // 降级渲染时也保持颜色刷新逻辑一致
        } else {
          const gameStats =
            this.bwu.inGameTracker.getPlayerStats(originalPlayerName) ||
            this.bwu.inGameTracker.getPlayerStats(resolvedName);
          if (this._hasNonZeroEnabledGameStats(gameStats)) {
            const gameStatsSuffix = this.statsFormatter.formatGameStatsForTab(gameStats);
            this._applyDisplayNameSuffix(playerUuid, gameStatsSuffix || fallbackSuffix); // 对局降级状态也统一走重建逻辑
          } else {
            this._applyDisplayNameSuffix(playerUuid, fallbackSuffix); // 无对局数据时继续显示降级后缀
          }
        }

        this.managedPlayers.set(originalPlayerName, {
          type: "auto-stats",
          uuid: playerUuid,
          resolvedName: resolvedName,
        });
        this.startDisplayRefreshLoop(); // 降级渲染成功后同样开启周期性刷新
      }
    } finally {
      if (this.activePlayerRenders.get(renderKey)?.token === renderToken) {
        this.activePlayerRenders.delete(renderKey); // 仅由创建者清理，不能误删 Denicker 启动的新渲染
      }
    }
  }

  /**
   * 按原始名或已解析真实名查找受管玩家，匹配时忽略大小写。
   */
  _findManagedPlayerEntry(playerName) {
    if (!playerName || typeof playerName !== "string") {
      return null;
    }

    const directEntry = this.managedPlayers.get(playerName);
    if (directEntry) {
      return { key: playerName, data: directEntry };
    }

    const lowerName = playerName.toLowerCase();
    for (const [managedName, data] of this.managedPlayers.entries()) {
      if (managedName.toLowerCase() === lowerName) {
        return { key: managedName, data };
      }

      if (
        typeof data.resolvedName === "string" &&
        data.resolvedName.toLowerCase() === lowerName
      ) {
        return { key: managedName, data };
      }
    }

    return null;
  }

  _getGameStatsForEntry(managedName, data) {
    const byOriginal = this.bwu.inGameTracker.getPlayerStats(managedName);
    if (byOriginal) {
      return byOriginal;
    }

    if (data?.resolvedName) {
      return this.bwu.inGameTracker.getPlayerStats(data.resolvedName);
    }

    return null;
  }

  _hasAnyRenderableGameStats() {
    for (const [managedName, data] of this.managedPlayers.entries()) {
      const gameStats = this._getGameStatsForEntry(managedName, data);
      if (this._hasNonZeroEnabledGameStats(gameStats)) {
        return true;
      }
    }
    return false;
  }

  _hasNonZeroEnabledGameStats(gameStats) {
    if (!gameStats) {
      return false;
    }

    const config = this.api.config;
    if (config.get("inGameTracker.tabShowKills") && Number(gameStats.kills) > 0) {
      return true;
    }
    if (config.get("inGameTracker.tabShowDeaths") && Number(gameStats.deaths) > 0) {
      return true;
    }
    if (
      config.get("inGameTracker.tabShowFinalKills") &&
      Number(gameStats.finalKills) > 0
    ) {
      return true;
    }
    if (
      config.get("inGameTracker.tabShowBedBreaks") &&
      Number(gameStats.bedsBroken) > 0
    ) {
      return true;
    }

    return false;
  }
}

module.exports = TabManager;
