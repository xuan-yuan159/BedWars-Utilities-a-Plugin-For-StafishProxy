const TEAM_MAP = {
  R: { name: "Red", color: "§c" },
  B: { name: "Blue", color: "§9" },
  G: { name: "Green", color: "§a" },
  Y: { name: "Yellow", color: "§e" },
  A: { name: "Aqua", color: "§b" },
  W: { name: "White", color: "§f" },
  P: { name: "Pink", color: "§d" },
  S: { name: "Gray", color: "§7" },
};

class GameHandler {
  /**
   * 初始化对局状态与可取消的自动指令定时器。
   */
  constructor(api, chatHandler, tabManager) {
    this.api = api;
    this.chatHandler = chatHandler;
    this.tabManager = tabManager;
    this.gameStarted = false;
    this.lastCleanMessage = null;
    this.myTeamName = null;
    this.autoWhoTimer = null; // 保存自动 /who 定时器，切图或对局结束时可及时取消
    this.autoRequeueTimer = null;
  }

  _t(key, params = null, fallback = null) {
    if (typeof this.api.t === "function") {
      return this.api.t(key, params, fallback ?? key);
    }
    return fallback ?? key;
  }

  getTeamLetter(rawPrefix) {
    if (!rawPrefix) return null;
    const match = rawPrefix.match(/[A-Z]/);
    return match ? match[0] : null;
  }

  getMyTeamName() {
    try {
      const me = this.api.getCurrentPlayer();
      if (!me?.uuid) return null;
      const myServerInfo = this.api.getPlayerInfo(me.uuid);
      if (!myServerInfo?.name) return null;
      const nameAsSeenByServer = myServerInfo.name;
      const myTeam = this.api.getPlayerTeam(nameAsSeenByServer);
      const myTeamLetter = this.getTeamLetter(myTeam?.prefix);

      return TEAM_MAP[myTeamLetter]?.name || null;
    } catch (e) {
      this.api.debugLog(`[BWU] Error getting team name: ${e.message}`);
      return null;
    }
  }

  isBedwarsStartMessage(currentCleanMessage, lastCleanMessage) {
    // Original Hexze's auto who (don't work for dream mode)
    const originalStartText = "Protect your bed and destroy the enemy beds.";
    if (currentCleanMessage.trim() === originalStartText) {
      return true;
    }

    // New auto who by me (work for any dream mode and duels (: )
    const divider =
      "▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬";
    const validTitles = [
      "Bed Wars Lucky Blocks",
      "Bed Wars Ultimate",
      "Bed Wars Swappage",
      "Bed Wars Duels",
      "Bed Wars Rush",
      "Bed Wars",
    ];

    if (
      lastCleanMessage &&
      lastCleanMessage.trim() === divider &&
      validTitles.includes(currentCleanMessage.trim())
    ) {
      return true;
    }

    return false;
  }

  /**
   * 记录对局开始状态，并在启用 Auto Who 时安排唯一一次 /who 查询。
   */
  async handleGameStart(currentCleanMessage, lastCleanMessage) {
    const isNewGameStart =
      !this.gameStarted &&
      this.isBedwarsStartMessage(currentCleanMessage, lastCleanMessage);

    if (isNewGameStart) {
      clearTimeout(this.autoRequeueTimer);
      this.autoRequeueTimer = null;
      this.gameStarted = true; // 对局状态不依赖 Auto Who 或自动重进配置

      if (this.api.config.get("autoWho.enabled")) {
        const delay = this.api.config.get("autoWho.delay") || 0;
        if (this.autoWhoTimer) {
          clearTimeout(this.autoWhoTimer);
        }
        this.autoWhoTimer = setTimeout(() => {
          this.autoWhoTimer = null;
          if (this.gameStarted) {
            this.api.sendChatToServer("/who"); // 定时器触发时仍在本局才发送自动查询
          }
        }, delay);
      }
    }

    if (this.gameStarted && !this.myTeamName) {
      this.myTeamName = this.getMyTeamName();
      if (this.myTeamName) {
        this.api.debugLog(`[BWU] My team detected as: ${this.myTeamName}`);
      }
    }
  }

  /**
   * 识别同包或连续聊天包中的 BedWars 结算摘要。
   */
  isBedwarsEndMessage(currentCleanMessage, lastCleanMessage = null) {
    const divider =
      "▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬";
    const endTitle = "Reward Summary";
    const trimmedMessage = currentCleanMessage.trim();

    if (
      trimmedMessage === endTitle &&
      lastCleanMessage?.trim() === divider
    ) {
      return true; // Hypixel 常把结算分隔线和标题拆成连续两条聊天消息
    }

    if (trimmedMessage.startsWith(divider)) {
      const lines = trimmedMessage.split("\n");

      if (lines.length > 1 && lines[1].trim() === endTitle) {
        return true;
      }
    }

    return false;
  }

  isTeamEliminatedMessage(currentCleanMessage) {
    if (!this.myTeamName) return false;

    const eliminationMessage = `TEAM ELIMINATED > ${this.myTeamName} Team has been eliminated!`;

    if (currentCleanMessage.trim() === eliminationMessage) {
      return true;
    }

    return false;
  }

  /**
   * 检测对局结束并先更新游戏状态，再按配置决定是否自动重进。
   */
  async handleGameEnd(
    currentCleanMessage,
    lastGameMode,
    lastCleanMessage = null
  ) {
    if (!this.gameStarted) return;

    const isRewardSummary = this.isBedwarsEndMessage(
      currentCleanMessage,
      lastCleanMessage
    );
    const isTeamEliminated = this.isTeamEliminatedMessage(currentCleanMessage);

    if (isRewardSummary || isTeamEliminated) {
      this.gameStarted = false; // 无论是否启用自动重进，都要阻止上一局异步统计继续发送
      if (this.autoWhoTimer) {
        clearTimeout(this.autoWhoTimer);
        this.autoWhoTimer = null; // 对局提前结束时取消尚未发出的自动 /who
      }

      if (!this.api.config.get("autoRequeueGameEnd.enabled")) return;

      if (!lastGameMode) {
        this.api.chat(
          `${this.api.getPrefix()} §c${this._t(
            "chat.auto_requeue_game_end.no_mode",
            null,
            "Auto requeue failed: Could not determine last game mode."
          )}`
        );
        return;
      }

      const delay = this.api.config.get("autoRequeueGameEnd.delay") || 0;
      const triggerReason = isRewardSummary
        ? this._t("chat.auto_requeue_game_end.reason_game_end", null, "Game end")
        : this._t(
            "chat.auto_requeue_game_end.reason_team_eliminated",
            null,
            "Team eliminated"
          );

      this.api.chat(
        `${this.api.getPrefix()} §a${this._t(
          "chat.auto_requeue_game_end.sending_play",
          { reason: triggerReason, mode: lastGameMode, delay },
          `${triggerReason} detected. Sending /play ${lastGameMode} in ${delay}ms...`
        )}`
      );

      clearTimeout(this.autoRequeueTimer);
      this.autoRequeueTimer = setTimeout(() => {
        this.autoRequeueTimer = null;
        if (
          !this.gameStarted &&
          this.api.config.get("autoRequeueGameEnd.enabled")
        ) {
          this.api.sendChatToServer(`/play ${lastGameMode}`);
        }
      }, delay);
    }
  }

  /**
   * 切图时重置对局状态并取消尚未执行的自动指令。
   */
  resetGameState() {
    clearTimeout(this.autoRequeueTimer);
    this.autoRequeueTimer = null;
    if (this.autoWhoTimer) {
      clearTimeout(this.autoWhoTimer);
      this.autoWhoTimer = null; // 防止旧世界的定时器在新世界发送 /who
    }
    this.gameStarted = false;
    this.lastCleanMessage = null;
    this.myTeamName = null;
  }
}

module.exports = GameHandler;
