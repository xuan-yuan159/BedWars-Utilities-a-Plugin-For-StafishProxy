const MAX_STATS_RETRIES = 3; // 玩家战绩查询失败后的最大额外重试次数
const STATS_RETRY_DELAY = 300; // 两次战绩查询之间的等待时间，降低瞬时请求失败概率
const MIN_MESSAGE_INTERVAL_MS = 15000;
const MAX_MESSAGE_INTERVAL_MS = 25000;

class PartyFinder {
  /**
   * 初始化队伍招募服务及固定附加信息。
   */
  constructor(api, apiService) {
    this.api = api;
    this.apiService = apiService;
    this.messageSuffixes = [
      "aaa",
      "bbbb",
      "ccccc",
      "qweqwe",
      "<3<3<3",
      "Ciallo~~",
      "(ﾉ◕ヮ◕)ﾉ*:･ﾟ✧",
    ];
    this.resetState();
  }

  resetState() {
    this.isActive = false;
    this.state = null;
    clearTimeout(this.messageLoopTimeout);
    this.messageLoopTimeout = null;
  }

  /**
   * 启动自动组队招募并初始化筛选条件。
   */
  start(args) {
    if (this.isActive) {
      this.api.chat(
        `${this.api.getPrefix()} §cParty finder is already active. Use /bwu find stop.`
      );
      return;
    }

    const [mode, playersToFind, fkdrThreshold, starsThreshold, ...positions] = args;
    const fkdrThresholdNum = Number.parseFloat(fkdrThreshold);
    const starsThresholdNum = Number(starsThreshold);

    if (
      !["2", "3", "4"].includes(mode) ||
      !["1", "2", "3"].includes(playersToFind) ||
      !Number.isFinite(fkdrThresholdNum) ||
      !Number.isInteger(starsThresholdNum) ||
      starsThresholdNum < 0
    ) {
      this.api.chat(
        `${this.api.getPrefix()} §cInvalid arguments. Usage: /bwu find <mode> <people> <fkdr> <stars> <role1> <role2>...`
      );
      return;
    }

    const playersToFindNum = Number.parseInt(playersToFind);
    const modeNum = Number.parseInt(mode);

    if (playersToFindNum >= modeNum) {
      this.api.chat(
        `${this.api.getPrefix()} §cError: The number of players to find (${playersToFindNum})§c must be less §cthan the mode size (${modeNum})§c.`
      );
      return;
    }

    const fixedPosition = positions.join(" ").trim() || "any"; // 将所有附加信息合并为一条固定文本
    const initialVacancies = [];
    for (let i = 0; i < playersToFindNum; i++) {
      initialVacancies.push(fixedPosition);
    }

    this.state = {
      mode: Number.parseInt(mode),
      playersToFind: playersToFindNum,
      partySize: modeNum - playersToFindNum,
      fkdrThreshold: fkdrThresholdNum,
      starsThreshold: starsThresholdNum, // 保存最低 BedWars 星数阈值
      vacancies: initialVacancies,
      foundPlayers: [],
      partyMembers: new Set(),
      departedMembers: new Set(),
      pendingInvites: new Map(),
      myNick: null,
      currentSuffixIndex: -1,
      isProcessing: false,
      searchRevision: 0,
    };

    this.isActive = true;
    this.api.chat(`${this.api.getPrefix()} §aStarting party finder...`);
    this.executeNextStep();
  }

  stop() {
    if (!this.isActive) {
      this.api.chat(`${this.api.getPrefix()} §cParty finder is not active.`);
      return;
    }
    this.resetState();
    this.api.chat(`${this.api.getPrefix()} §cParty finder stopped.`);
  }

  /**
   * 初始化招募状态并发送第一条招募消息。
   */
  executeNextStep() {
    if (!this.isActive) return;

    if (this._finishIfFull()) {
      return;
    }

    const me = this.api.getCurrentPlayer();
    if (!me?.uuid) return this.stop();
    this.state.myNick = this.api.getPlayerInfo(me.uuid)?.name || me.name;

    this.state.isProcessing = false;
    this.startMessageLoop();
  }

  /**
   * 发送招募消息，并在随机间隔后继续发送。
   */
  startMessageLoop() {
    if (!this.isActive || !this.state || this.state.isProcessing) return;
    if (this._finishIfFull()) return;

    this.state.currentSuffixIndex =
      (this.state.currentSuffixIndex + 1) % this.messageSuffixes.length;

    const suffix = this.messageSuffixes[this.state.currentSuffixIndex];
    const position = this.state.vacancies[0];
    const message = `/ac ${this._formatAnnouncement(position, suffix)}`;

    this.api.chat(
      `${this.api.getPrefix()} §eLooking for ${this.state.vacancies.length} player(s) (Role: ${position}). Sending: ${message}`
    );
    this.api.sendChatToServer(message);

    this._scheduleMessageLoop();
  }

  _scheduleMessageLoop() {
    clearTimeout(this.messageLoopTimeout);
    this.messageLoopTimeout = null;

    if (!this.isActive || !this.state || this.state.isProcessing) return;

    this.messageLoopTimeout = setTimeout(() => {
      this.messageLoopTimeout = null;
      this.startMessageLoop();
    }, MIN_MESSAGE_INTERVAL_MS + Math.floor(
      Math.random() * (MAX_MESSAGE_INTERVAL_MS - MIN_MESSAGE_INTERVAL_MS + 1)
    ));
  }

  _formatAnnouncement(position, suffix, randomValue = Math.random() * 100) {
    const { mode, partySize, vacancies } = this.state;
    const remaining = vacancies.length;
    let template;

    if (randomValue < 70) {
      template = `${partySize}/${mode}`;
    } else if (randomValue < 80) {
      template = `Any ${mode}s, we're ${partySize}/${mode}`;
    } else if (randomValue < 90) {
      template = `Any ${remaining} for ${mode}s`;
    } else if (randomValue < 95) {
      template = `We're ${partySize}/${mode}, need ${remaining} more`;
    } else {
      template = `Need ${remaining} more for ${mode}s`;
    }

    return `${template} ${position} ${suffix}`.trim();
  }

  _finishIfFull() {
    if (!this.state || this.state.vacancies.length > 0) return false;

    this.api.chat(
      `${this.api.getPrefix()} §aFinished finding all players! Party is full.`
    );
    this.resetState();
    return true;
  }

  async handleChatMessage(cleanMessage) {
    if (!this.isActive || !this.state) return;

    if (this._handlePartyJoin(cleanMessage)) return;
    if (this._handlePartyLeave(cleanMessage)) return;

    if (this._handleInviteResponse(cleanMessage)) return;

    if (!this.state.isProcessing) {
      await this._handleMention(cleanMessage);
    }
  }

  _handlePartyJoin(cleanMessage) {
    const joinMatch = cleanMessage.match(
      /^(?:\[.*?\]\s*)*(\w{3,16}) joined the party\.$/i
    );
    if (!joinMatch || !this.state) return false;

    const playerName = joinMatch[1];
    const key = playerName.toLowerCase();
    if (this.state.myNick?.toLowerCase() === key) return true;
    if (this.state.partyMembers.has(key)) return true;

    this.state.partyMembers.add(key);
    this.state.departedMembers.delete(key);
    this.state.partySize = Math.min(this.state.mode, this.state.partySize + 1);

    const invitation = this.state.pendingInvites.get(key);
    this.state.pendingInvites.delete(key);
    const position = this.state.vacancies.shift() || invitation?.position || "any";
    this.state.foundPlayers.push({ name: playerName, position });

    this.state.searchRevision += 1;
    this.state.isProcessing = false;
    this.state.waitingForPlayer = null;
    clearTimeout(this.messageLoopTimeout);
    this.messageLoopTimeout = null;

    this.api.chat(
      `${this.api.getPrefix()} §a${playerName} joined! Party: ${this.state.partySize}/${this.state.mode}.`
    );

    if (this._finishIfFull()) return true;

    this._scheduleMessageLoop();
    return true;
  }

  _handlePartyLeave(cleanMessage) {
    if (
      /^(You left the party\.|The party was disbanded\.|The party was disbanded because.*)$/i.test(
        cleanMessage
      )
    ) {
      this.resetState();
      return true;
    }

    const leaveRegex = /^(?:\[.*?\]\s*)*(\w{3,16}) has left the party\.$/i;
    const leaveMatch = cleanMessage.match(leaveRegex);

    if (!leaveMatch || !this.state) return false;

    const playerNameWhoLeft = leaveMatch[1];
    const key = playerNameWhoLeft.toLowerCase();
    if (this.state.departedMembers.has(key)) return true;
    if (this.state.myNick?.toLowerCase() === key) {
      this.resetState();
      return true;
    }
    if (this.state.partySize <= 1) return true;

    const playerIndex = this.state.foundPlayers.findIndex(
      (player) => player.name.toLowerCase() === key
    );
    const playerInfo =
      playerIndex > -1 ? this.state.foundPlayers.splice(playerIndex, 1)[0] : null;

    this.state.departedMembers.add(key);
    this.state.partyMembers.delete(key);
    this.state.pendingInvites.delete(key);
    this.state.partySize = Math.max(1, this.state.partySize - 1);
    this.state.vacancies.unshift(playerInfo?.position || "any");
    this.state.searchRevision += 1;
    this.state.isProcessing = false;
    this.state.waitingForPlayer = null;
    clearTimeout(this.messageLoopTimeout);
    this.messageLoopTimeout = null;

    this.api.chat(
      `${this.api.getPrefix()} §c${playerNameWhoLeft} left. Finding replacement for: ${
        playerInfo?.position || "any"
      }...`
    );
    this._scheduleMessageLoop();
    return true;
  }

  /**
   * 查询候选玩家战绩，失败后最多额外重试三次。
   */
  async getPlayerStatsWithRetry(playerName, currentState, searchRevision) {
    for (let retryCount = 0; retryCount <= MAX_STATS_RETRIES; retryCount++) {
      if (
        !this.isActive ||
        this.state !== currentState ||
        currentState.searchRevision !== searchRevision
      ) {
        return null; // 自动查找已停止或状态已切换时取消剩余查询
      }

      let stats = null;
      try {
        stats = await this.apiService.getPlayerStats(playerName);
      } catch (error) {
        this.api.debugLog(
          `[BWU] Failed to fetch stats for ${playerName}: ${error.message}`
        );
      }

      if (
        !this.isActive ||
        this.state !== currentState ||
        currentState.searchRevision !== searchRevision
      ) {
        return null;
      }

      if (stats?.isNicked) {
        return stats; // 已明确判定为 Nick 时无需重复请求
      }

      const hasValidStats =
        stats &&
        Number.isFinite(stats.fkdr) &&
        Number.isFinite(stats.stars);

      if (hasValidStats) {
        return stats;
      }

      if (retryCount < MAX_STATS_RETRIES) {
        this.api.debugLog(
          `[BWU] Retrying stats for ${playerName} (${retryCount + 1}/${MAX_STATS_RETRIES})`
        );
        await this.sleep(STATS_RETRY_DELAY);
      }
    }

    this.api.debugLog(
      `[BWU] Stats lookup failed after ${MAX_STATS_RETRIES} retries: ${playerName}`
    );
    return null;
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  _handleInviteResponse(cleanMessage) {
    if (!this.state || !/^The party invite to .* has expired/i.test(cleanMessage)) {
      return false;
    }

    const lowerMessage = cleanMessage.toLowerCase();
    let expiredName = null;
    for (const [key, invitation] of this.state.pendingInvites) {
      if (lowerMessage.includes(invitation.name.toLowerCase())) {
        this.state.pendingInvites.delete(key);
        expiredName = invitation.name;
        break;
      }
    }

    if (!expiredName && this.state.waitingForPlayer) {
      expiredName = this.state.waitingForPlayer;
    }
    if (!expiredName) return false;

    this.api.chat(
      `${this.api.getPrefix()} §cInvite to ${expiredName} expired. Resuming search...`
    );
    if (
      this.state.waitingForPlayer?.toLowerCase() === expiredName.toLowerCase()
    ) {
      this.state.waitingForPlayer = null;
      this.state.isProcessing = false;
      this._scheduleMessageLoop();
    }
    return true;
  }

  /**
   * 处理聊天中的昵称提及，并按 FKDR 与星数筛选候选人。
   */
  async _handleMention(cleanMessage) {
    const chatRegex = /^(?:\[.*?\]\s*)*(\w{3,16})(?::| ») (.*)/;
    const match = cleanMessage.match(chatRegex);

    if (match) {
      const senderName = match[1];
      const messageContent = match[2];
      const alreadyFound = this.state.foundPlayers.some(
        (p) => p.name.toLowerCase() === senderName.toLowerCase()
      );

      if (
        messageContent
          .toLowerCase()
          .includes(this.state.myNick?.toLowerCase() || "") &&
        this.state.myNick &&
        !alreadyFound
      ) {
        this.state.isProcessing = true;
        clearTimeout(this.messageLoopTimeout);
        this.messageLoopTimeout = null;
        const currentState = this.state;
        const searchRevision = ++currentState.searchRevision;

        this.api.chat(
          `${this.api.getPrefix()} §aMention by ${senderName}. Checking stats...`
        );
        const stats = await this.getPlayerStatsWithRetry(
          senderName,
          currentState,
          searchRevision
        );
        if (
          !this.isActive ||
          this.state !== currentState ||
          currentState.searchRevision !== searchRevision
        ) {
          return; // 停止或切换查找后不再处理旧查询结果
        }
        const hasValidStats =
          stats &&
          Number.isFinite(stats.fkdr) &&
          Number.isFinite(stats.stars);

        if (
          hasValidStats &&
          stats.fkdr >= this.state.fkdrThreshold &&
          stats.stars >= this.state.starsThreshold
        ) {
          this.state.waitingForPlayer = senderName;
          this.state.pendingInvites.set(senderName.toLowerCase(), {
            name: senderName,
            position: this.state.vacancies[0],
          });
          this.api.chat(
            `${this.api.getPrefix()} §a${senderName} has ${stats.fkdr.toFixed(
              2
            )} FKDR and ${stats.stars} stars. Inviting...`
          );
          this.api.sendChatToServer(`/p invite ${senderName}`);
        } else {
          const reasons = [];
          if (!hasValidStats) {
            reasons.push("Stats not found");
          } else {
            if (stats.fkdr < this.state.fkdrThreshold) {
              reasons.push(`FKDR too low (${stats.fkdr.toFixed(2)})`);
            }
            if (stats.stars < this.state.starsThreshold) {
              reasons.push(`Stars too low (${stats.stars})`);
            }
          }
          const reason = reasons.join(", ");
          this.api.chat(
            `${this.api.getPrefix()} §cSkipping ${senderName}: ${reason}.`
          );
          this.state.isProcessing = false;
          this._scheduleMessageLoop();
        }
      }
    }
  }
}

module.exports = PartyFinder;
