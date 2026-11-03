const CacheManager = require("./cache/CacheManager");
const ApiService = require("./api/ApiService");
const StatsFormatter = require("./utils/StatsFormatter");
const ChatHandler = require("./handlers/ChatHandler");
const CommandHandler = require("./handlers/CommandHandler");
const GameHandler = require("./handlers/GameHandler");
const TeamRanking = require("./features/TeamRanking");
const TabManager = require("./features/TabManager");
const PartyFinder = require("./features/PartyFinder");
const InGameTracker = require("./features/InGameTracker");
const CommandRegistry = require("./core/CommandRegistry");

class BedWarsUtilities {
  /**
   * 初始化插件功能模块与对局查询生命周期状态。
   */
  constructor(api) {
    this.api = api;
    this.cacheManager = new CacheManager(api);
    this.apiService = new ApiService(api, this.cacheManager);
    this.statsFormatter = new StatsFormatter(api);
    this.teamRanking = new TeamRanking(api, this.apiService, this);
    this.partyFinder = new PartyFinder(api, this.apiService);
    this.inGameTracker = new InGameTracker(api, this.apiService, this);
    this.tabManager = new TabManager(
      api,
      this.apiService,
      this.statsFormatter,
      this
    );

    this.chatHandler = new ChatHandler(
      api,
      this.apiService,
      this.statsFormatter,
      this.tabManager,
      this
    );
    this.commandHandler = new CommandHandler(
      api,
      this.apiService,
      this.tabManager,
      this.chatHandler,
      this.partyFinder,
      this
    );
    this.gameHandler = new GameHandler(api, this.chatHandler, this.tabManager);
    this.autoStatsMode = false;
    this.checkedPlayersInAutoMode = new Set();
    this.lastCleanMessage = null;
    this.requeueTriggered = false;
    this.rankingSentThisMatch = false;
    this.forceRankingOnNextWho = false;
    this.rankingRunSequence = 0; // 每次手动重查、切图或新排行都会推进查询代次
    this.activeRankingRunId = null; // 仅当前代次允许发送队伍统计消息
    this.resolvedNicks = new Map();
    this.realNameToNickMap = new Map();
    this.playerStatsApiCheckPerformed = false; // 玩家战绩主备 API 启动连通性检查只执行一次
    this.lastGameMode = null;
    this._suppressNextLocraw = 0;
    this._lastLocrawAt = 0;
    this.lastQdmsg = null;
    this._bypassShoutInterception = false;
    this.inParty = null; // null = unknown, true/false = known (detected from chat)
  }

  _t(key, params = null, fallback = null) {
    if (typeof this.api.t === "function") {
      return this.api.t(key, params, fallback ?? key);
    }
    return fallback ?? key;
  }

  _getDenickerInstance() {
    try {
      return this.api.getPluginInstance("denicker");
    } catch (e) {
      console.warn(`[BWU] Failed to get denicker instance: ${e?.stack ?? e}`);
      return null;
    }
  }

  /**
   * 首次收到玩家加入事件时执行玩家战绩 API 检查与服务器状态探测。
   */
  handleFirstPlayerJoin() {
    if (this.playerStatsApiCheckPerformed) {
      return;
    }

    this.playerStatsApiCheckPerformed = true;

    this._initialPlayerStatsApiCheck();

    setTimeout(() => this.runLocrawSilently(), 3000);
  }

  /**
   * 注册插件事件与指令处理器
   */
  registerHandlers() {
    this.api.on("player_join", this.handleFirstPlayerJoin.bind(this));
    this.api.on("chat", this.onChat.bind(this));
    this.api.on("respawn", this.onWorldChange.bind(this)); // 保持原始 auto who 检测链路，respawn 继续作为切图重置入口
    this.api.on("denicker:nick_resolved", this.onNickResolved.bind(this));
    this.api.intercept(
      "packet:server:chat",
      this.onServerChatPacket.bind(this)
    );
    this.api.intercept(
      "packet:client:chat",
      this.onClientChatPacket.bind(this)
    );

    CommandRegistry.register(this.api, this.commandHandler);
  }

  /**
   * 使当前排行任务失效，并清理本局是否已发送的状态。
   */
  cancelRankingRun(reason = "cancelled", invalidatePlayerRequests = false) {
    this.rankingRunSequence++;
    this.activeRankingRunId = null;
    this.rankingSentThisMatch = false;
    this.forceRankingOnNextWho = false;
    if (invalidatePlayerRequests) {
      this.apiService.invalidatePendingPlayerStatsRequests(); // 新局或切图时不再等待上一轮排队中的战绩查询
      this.tabManager.invalidatePendingRenders(); // 同时阻止旧 Tab 查询在生命周期切换后回写后缀
    }
    this.api.debugLog(`[BWU] Ranking run cancelled: ${reason}`);
  }

  /**
   * 为手动 rerank 准备唯一的新查询代次，旧任务完成后也不能再发送结果。
   */
  prepareRankingRefresh() {
    this.rankingRunSequence++;
    this.activeRankingRunId = null;
    this.rankingSentThisMatch = false;
    this.forceRankingOnNextWho = true; // 下一条 ONLINE 列表只启动这一轮手动排行
    this.apiService.invalidatePendingPlayerStatsRequests(false); // 手动 rerank 中止旧请求并重算排行，但复用 TTL 内成功战绩以避免整局重复请求和限流
    this.tabManager.invalidatePendingRenders(); // 即使指令入口未先清空 Tab，也不会接收上一轮结果
    this.api.debugLog(
      `[BWU] Ranking refresh requested for generation ${this.rankingRunSequence}`
    );
  }

  /**
   * 创建供队伍排行各异步阶段检查的查询代次上下文。
   */
  _createRankingRunContext() {
    const runId = ++this.rankingRunSequence;
    this.activeRankingRunId = runId;

    return {
      id: runId,
      isActive: () =>
        this.activeRankingRunId === runId &&
        this.rankingRunSequence === runId, // 仅最新且尚未结束的查询可以继续发送
    };
  }

  extractJsonFromLine(line) {
    const clean = String(line)
      .replaceAll(/§[0-9a-fk-or]/gi, "")
      .trim();
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    return clean.slice(start, end + 1);
  }

  runLocrawSilently() {
    const now = Date.now();
    if (now - this._lastLocrawAt < 250) return;
    this._lastLocrawAt = now;
    this._suppressNextLocraw++;
    this.api.sendChatToServer("/locraw");
  }

  consumeLocraw(jsonText) {
    try {
      const data = JSON.parse(jsonText);
      const isLobby =
        (typeof data.lobbyname === "string" && data.lobbyname.length > 0) ||
        data.server === "lobby";

      if (
        !isLobby &&
        typeof data.mode === "string" &&
        typeof data.gametype === "string"
      ) {
        const gt = data.gametype.toUpperCase();
        if (gt === "BEDWARS") {
          this.lastGameMode = data.mode;
          this.api.debugLog(
            `[BWU] Last game mode updated to: ${this.lastGameMode}`
          );
        }
      } else if (isLobby) {
        setTimeout(() => this.runLocrawSilently(), 1000);
      }
    } catch (e) {
      this.api.debugLog(`[BWU] Failed to parse locraw: ${e.message}`);
    }
  }

  onServerChatPacket(event) {
    try {
      if (this._suppressNextLocraw > 0) {
        let plainText = "";
        const messageData = JSON.parse(event.data.message);
        if (typeof messageData.text === "string") plainText += messageData.text;
        if (Array.isArray(messageData.extra)) {
          plainText += messageData.extra
            .map((e) => (typeof e === "string" ? e : e?.text || ""))
            .join("");
        }

        const plain = plainText.replaceAll(/§[0-9a-fk-or]/gi, "");
        const json = this.extractJsonFromLine(plain);

        if (json?.includes('"server"')) {
          event.cancel();
          this._suppressNextLocraw--;
          this.consumeLocraw(json);
          return;
        }
      }
    } catch (e) {      this.api.debugLog(`[BWU] Something went wrong: ${e.message}`);
    }
  }
  onClientChatPacket(event) {
    try {
      const message = event.data.message;

      // Handle both "/shout " and "/shout" (without space)
      if (message && (message.toLowerCase().startsWith("/shout ") || message.toLowerCase() === "/shout")) {
        if (this._bypassShoutInterception) {
          this.api.debugLog(`[BWU] Bypassing shout interception for: "${message}"`);
          this._bypassShoutInterception = false;
          return;
        }

        this.api.debugLog(`[BWU] Intercepting shout command: "${message}"`);
        event.cancel();
        this.api.debugLog(`[BWU] Event cancelled successfully`);

        // Extract message - handle both "/shout message" and "/shout"
        const shoutMessage = message.length > 6 ? message.substring(7).trim() : "";        if (shoutMessage.length === 0) {
          // Show cooldown status and queued message if exists
          const now = Date.now();
          const timeSinceLastShout = now - this.commandHandler.lastShoutTime;
          const remainingCooldown = this.commandHandler.shoutCooldown - timeSinceLastShout;

          if (this.commandHandler.pendingShoutMessage) {
            // There's a queued message
            const secondsLeft = Math.round(remainingCooldown / 1000);
            this.api.chat(
              `${this.api.getPrefix()} §e${this._t(
                "chat.shout.queued_message",
                { message: this.commandHandler.pendingShoutMessage },
                `Queued message: "${this.commandHandler.pendingShoutMessage}"`
              )}`
            );
            this.api.chat(
              `${this.api.getPrefix()} §e${this._t(
                "chat.shout.will_send_in",
                { seconds: secondsLeft },
                `Will send in ${secondsLeft}s`
              )}`
            );
          } else if (timeSinceLastShout >= this.commandHandler.shoutCooldown) {
            this.api.chat(
              `${this.api.getPrefix()} §a${this._t(
                "chat.shout.ready",
                null,
                "Shout is ready! You can shout now."
              )}`
            );
          } else {
            const secondsLeft = Math.round(remainingCooldown / 1000);
            this.api.chat(
              `${this.api.getPrefix()} §e${this._t(
                "chat.shout.cooldown",
                { seconds: secondsLeft },
                `Shout cooldown: ${secondsLeft}s remaining`
              )}`
            );
          }
        }else if (shoutMessage.toLowerCase() === "cancel") {
          const wasCancelled = this.commandHandler.cancelPendingShout();
          if (wasCancelled) {
            this.api.chat(
              `${this.api.getPrefix()} §a${this._t(
                "chat.shout.cancelled",
                null,
                "Queued shout cancelled successfully!"
              )}`
            );
          } else {
            // No queued shout, so actually shout "cancel" as a message
            this.commandHandler.sendShoutWithCooldown(shoutMessage);
          }
        } else {
          this.commandHandler.sendShoutWithCooldown(shoutMessage);
        }
      }
    } catch (e) {
      console.error(`[BWU] Error intercepting client chat: ${e.message}`);
      console.error(e.stack);
    }
  }

  /**
   * 接收 Denicker 的真实名结果，并使该玩家尚未完成或已显示的旧 Tab 查询失效。
   */
  onNickResolved({ nickName, realName } = {}) {
    const normalizedNickName = String(nickName || "").trim();
    const normalizedRealName = String(realName || "").trim();
    if (!normalizedNickName || !normalizedRealName) {
      return;
    }

    const nickKey = normalizedNickName.toLowerCase();
    const previousRealName = this.resolvedNicks.get(nickKey);
    if (
      typeof previousRealName === "string" &&
      previousRealName.toLowerCase() !== normalizedRealName.toLowerCase()
    ) {
      this.realNameToNickMap.delete(previousRealName.toLowerCase()); // 解析结果变更时移除旧反向映射
    }

    this.resolvedNicks.set(nickKey, normalizedRealName);
    this.realNameToNickMap.set(
      normalizedRealName.toLowerCase(),
      normalizedNickName
    );
    this.tabManager.refreshResolvedPlayer(
      normalizedNickName,
      normalizedRealName
    ); // 大小写不同或查询仍在进行时也能正确替换 Nick 结果
  }

  /**
   * 在首次加入服务器时检查当前配置的玩家战绩主备链路。
   */
  async _initialPlayerStatsApiCheck() {
    setTimeout(async () => {
      const result = await this.apiService.testPlayerStatsApi(); // 按配置测试 NetherAPI 与 Hypixel 官方主备链路

      const fadeIn = 10; // 10 ticks = 0.5s
      const stay = 40; // 40 ticks = 2.0s
      const fadeOut = 10; // 10 ticks = 0.5s
      const totalDurationMs = (fadeIn + stay + fadeOut) * 50;

      if (result.isValid) {
        const providerName =
          this.apiService.getPlayerStatsProviderDisplayName(result.provider);
        this.api.sendTitle(
          "§6BW Utilities",
          `§a${this._t(
            "chat.player_stats_api.valid_title",
            { provider: providerName },
            `Player stats API is available: ${providerName}`
          )}`,
          fadeIn,
          stay,
          fadeOut
        );
      } else {
        this.api.sendTitle(
          "§6BW Utilities",
          `§c${this._t(
            "chat.player_stats_api.invalid_title",
            null,
            "Player stats APIs are currently unavailable!"
          )}`,
          fadeIn,
          stay,
          fadeOut
        );
      }

      // Clear old title and subtitle sending empty
      setTimeout(() => {
        this.api.sendTitle(" ", " ", 0, 0, 0);
      }, totalDurationMs + 50);
    }, 3000);
  }
  /**
   * 处理聊天事件、对局状态和 /who 返回的玩家列表。
   */
  async onChat(event) {
    try {
      const cleanMessage = event.message.replaceAll(/§[0-9a-fk-or]/g, "");

      this._handlePartyLeaveMessage(cleanMessage);
      this._handlePartyJoinMessage(cleanMessage);

      this.chatHandler.handleAutoMessage(cleanMessage);

      if (this.partyFinder.isActive) {
        this.partyFinder.handleChatMessage(cleanMessage);
      }

      // Process in-game events (kills, deaths, beds)
      this.inGameTracker.processMessage(cleanMessage);

      const isNewGameStart =
        !this.gameHandler.gameStarted &&
        this.gameHandler.isBedwarsStartMessage(
          cleanMessage,
          this.lastCleanMessage
        );
      if (isNewGameStart) {
        this.cancelRankingRun("new game started", true); // 新局开始前废弃上一局排队中的统计请求
        this.runLocrawSilently();
      }

      await this.gameHandler.handleGameStart(
        cleanMessage,
        this.lastCleanMessage
      );

      const gameWasStarted = this.gameHandler.gameStarted;
      await this.gameHandler.handleGameEnd(
        cleanMessage,
        this.lastGameMode,
        this.lastCleanMessage
      );
      if (gameWasStarted && !this.gameHandler.gameStarted) {
        this.cancelRankingRun("game ended", true); // 对局结束时立即中止迟到的上一局战绩请求与发送
      }

      this.lastCleanMessage = cleanMessage;

      const whoMatch = cleanMessage.match(/^ONLINE: (.*)$/);
      if (whoMatch) {
        if (this.autoStatsMode) {
          this.autoStatsMode = false;
          this.checkedPlayersInAutoMode.clear();
          this.api.chat(
            `${this.api.getPrefix()} §c${this._t(
              "chat.auto_stats.disabled",
              null,
              "Automatic stats mode DISABLED."
            )}`
          );
        }
        this.tabManager.clearManagedPlayers("all"); // 每条新的 ONLINE 列表使用独立 Tab 渲染代次

        const originalPlayerNames = this._parseWhoPlayerNames(whoMatch[1]);

        const me = this.api.getCurrentPlayer();

        if (me?.uuid) {
          const myInfoFromServer = this.api.getPlayerInfo(me.uuid);
          const myNickName = myInfoFromServer ? myInfoFromServer.name : null;
          const myRealName = me.name;

          if (
            myNickName &&
            myRealName &&
            myNickName.toLowerCase() !== myRealName.toLowerCase()
          ) {
            const isMyNickInWhoList = originalPlayerNames.some(
              (name) => name.toLowerCase() === myNickName.toLowerCase()
            );

            if (isMyNickInWhoList) {
              this.resolvedNicks.set(myNickName.toLowerCase(), myRealName);
              this.realNameToNickMap.set(myRealName.toLowerCase(), myNickName);
            }
          }
        }

        const denicker = this._getDenickerInstance();

        const resolvedPlayerNames = originalPlayerNames.map((nickName) => {
          let realName = this.resolvedNicks.get(nickName.toLowerCase());

          if (!realName && denicker) {
            realName = denicker.getRealName(nickName);
            if (typeof realName === "string" && realName.trim() !== "") {
              realName = realName.trim();
              this.resolvedNicks.set(nickName.toLowerCase(), realName); // 复用 Denicker 已有结果，排行直接查询真实账号
            }
          }

          const finalName = realName || nickName;

          if (nickName.toLowerCase() !== finalName.toLowerCase()) {
            this.realNameToNickMap.set(finalName.toLowerCase(), nickName);
          }

          return finalName;
        });

        void this.processPlayerData(originalPlayerNames, resolvedPlayerNames)
          .catch((error) => {
            console.error(
              `[BWU] Player data processing failed: ${error?.stack ?? error}`
            );
          }); // 网络查询脱离聊天事件主链，确保结算和新局消息能及时取消旧任务
        return;
      }

      await this.chatHandler.handleChat(
        cleanMessage,
        this.autoStatsMode,
        this.checkedPlayersInAutoMode,
        (mode) => {
          this.autoStatsMode = mode;
        }
      );
    } catch (error) {
      console.error(`[BWU CRITICAL ON_CHAT]: ${error.stack}`);
    }
  }
  /**
   * 在真正切换世界后清理当前会话状态
   */
  onWorldChange() {
    setTimeout(() => this.runLocrawSilently(), 250);
    this.cancelRankingRun("world changed", true); // 切图立即废弃所有尚未完成的排行与延迟消息
    this.tabManager.clearManagedPlayers("all");
    this.gameHandler.resetGameState();
    this.commandHandler.cancelPendingShout();
    this.inGameTracker.stopTracking();
    this.lastCleanMessage = null;
    this.requeueTriggered = false;
    this.resolvedNicks.clear();
    this.realNameToNickMap.clear();
    // Note: inParty is NOT reset here - party status persists across world changes

    if (this.autoStatsMode) {
      this.autoStatsMode = false;
      this.checkedPlayersInAutoMode.clear();
      this.api.chat(
        `${this.api.getPrefix()} §c${this._t(
          "chat.auto_stats.disabled",
          null,
          "Automatic stats mode DISABLED."
        )}`
      );
    }
  }

  /**
   * 解析、清理并按大小写不敏感方式去重 /who 返回的玩家名称。
   */
  _parseWhoPlayerNames(rawPlayerList) {
    const seenNames = new Set();
    const playerNames = [];

    for (const rawName of String(rawPlayerList || "").split(",")) {
      const playerName = rawName.trim();
      if (!playerName) continue;

      const normalizedName = playerName.toLowerCase();
      if (seenNames.has(normalizedName)) continue;

      seenNames.add(normalizedName);
      playerNames.push(playerName); // 保留服务端原始大小写用于队伍与 Tab 查询
    }

    return playerNames;
  }

  /**
   * 处理一轮 ONLINE 玩家列表，并保证同一时刻只有最新排行任务可以发送结果。
   */
  async processPlayerData(originalPlayerNames, resolvedPlayerNames) {
    // 排行流程与 Tab 渲染并行，但排行发送权由唯一查询代次控制。
    const shouldRunRanking =
      !this.rankingSentThisMatch &&
      (this.gameHandler.gameStarted || this.forceRankingOnNextWho);

    if (shouldRunRanking) {
      this.rankingSentThisMatch = true;
      this.forceRankingOnNextWho = false;
      const runContext = this._createRankingRunContext(); // 重复 ONLINE 响应不会再创建第二个可发送任务

      this.teamRanking
        .processAndDisplayRanking(originalPlayerNames, runContext)
        .then((rankingDisplayed) => {
          if (this.activeRankingRunId === runContext.id) {
            this.activeRankingRunId = null; // 所有主排行与附加消息完成后关闭当前发送权
            if (!rankingDisplayed && this.gameHandler.gameStarted) {
              this.rankingSentThisMatch = false; // 队伍信息暂不可用时允许下一条 ONLINE 在本局重试
            }
          }
        })
        .catch((error) => {
          console.error(
            `[BWU] Team ranking failed without blocking tab render: ${error?.stack ?? error}`
          );
          if (this.activeRankingRunId === runContext.id) {
            this.activeRankingRunId = null;
            if (this.gameHandler.gameStarted) {
              this.rankingSentThisMatch = false; // 意外异常后允许后续 /who 恢复本局排行
            }
          }
        });

      if (
        this.gameHandler.gameStarted &&
        !this.inGameTracker.isTracking
      ) {
        // 仅在本局尚未追踪时初始化，手动 rerank 不清空已经累计的对局数据
        this.inGameTracker.startTracking(new Set(resolvedPlayerNames));
      }
    }

    const playerPairs = originalPlayerNames.map((originalName, index) => ({
      originalName,
      resolvedName: resolvedPlayerNames[index] || originalName,
    }));

    await this.tabManager.addPlayersStatsToTabBatch(playerPairs, false); // 开局 /who 与 rerank 只查 Nether/Hypixel 战绩，不触发 Aurora Ping
  }

  _handlePartyJoinMessage(cleanMessage) {
    const trimmedMessage = cleanMessage.trim();

    // You joined someone's party
    const joinRegex = /^You have joined (.*)'s party!$/;
    
    // You created a party (invited someone)
    const createRegex = /^You have invited (.*) to your party!?/;
    
    // Someone joined your party
    const memberJoinRegex = /^(.*) joined the party\.$/;


    if (
      joinRegex.test(trimmedMessage) ||
      createRegex.test(trimmedMessage) ||
      memberJoinRegex.test(trimmedMessage)
    ) {
      if (this.inParty !== true) {
        this.api.debugLog(`[BWU] Party join/create detected. inParty = true`);
        this.inParty = true;
        this.api.sendChatToServer("/chat p");
      }
    }
  }

  _handlePartyLeaveMessage(cleanMessage) {
    const trimmedMessage = cleanMessage.trim();

    const partyLeaveTriggers = [
      "You left the party.",
      "The party was disbanded because all invites expired and the party was empty.",
      "The party was disbanded.",
    ];

    if (
      partyLeaveTriggers.includes(trimmedMessage) ||
      trimmedMessage.startsWith("You have been kicked from the party by") ||
      trimmedMessage.startsWith("The party was disbanded because")
    ) {
      if (this.inParty !== false) {
        this.api.debugLog(`[BWU] Party leave/disband/kick detected. inParty = false`);
        this.inParty = false;
        this.api.sendChatToServer("/chat a");
      }
    }
  }
}

module.exports = BedWarsUtilities;
