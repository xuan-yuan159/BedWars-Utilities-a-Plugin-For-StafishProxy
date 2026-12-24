const {
  MAX_SERVER_CHAT_LENGTH,
  cleanServerChat,
  sendServerChat,
} = require("../utils/ServerChat");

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

// Team order for neighboring team calculation
const TEAM_ORDER = ["R", "B", "G", "Y", "A", "W", "P", "S"];
const TEAM_DETECTION_MAX_ATTEMPTS = 4; // 开局计分板队伍信息可能延迟挂载，最多进行四次短探测
const TEAM_DETECTION_RETRY_DELAY_MS = 250; // 队伍探测总等待控制在一秒内，不明显拖慢战绩查询
const PLAYER_TEAM_MAX_ATTEMPTS = 3; // 其他玩家的队伍元数据也允许短暂延迟后补齐
const PLAYER_TEAM_RETRY_DELAY_MS = 120; // 批量重试总额不超过二百四十毫秒

class TeamRanking {
  constructor(api, apiService, bwuInstance) {
    this.api = api;
    this.apiService = apiService;
    this.bwu = bwuInstance;
  }

  _t(key, params = null, fallback = null) {
    if (typeof this.api.t === "function") {
      return this.api.t(key, params, fallback ?? key);
    }
    return fallback ?? key;
  }

  /**
   * 判断队伍排行查询代次是否仍然有效。
   */
  _isRunActive(runContext) {
    return !runContext || runContext.isActive();
  }

  /**
   * 等待消息节奏间隔，同时允许新的 rerank 或切图使当前流程失效。
   */
  async _waitForRun(delayMs, runContext) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return this._isRunActive(runContext);
  }

  /**
   * 批量解析玩家队伍归属，对开局尚未挂载的信息进行有限短重试。
   */
  async _resolvePlayerTeamLetters(
    playerNames,
    runContext
  ) {
    const teamLetters = new Map();
    let unresolvedPlayers = [...playerNames];

    for (
      let attempt = 0;
      attempt < PLAYER_TEAM_MAX_ATTEMPTS && unresolvedPlayers.length > 0;
      attempt++
    ) {
      if (!this._isRunActive(runContext)) {
        break;
      }

      const nextUnresolvedPlayers = [];
      for (const playerName of unresolvedPlayers) {
        const team = this.api.getPlayerTeam(playerName);
        const teamLetter = this.getTeamLetter(team?.prefix);
        if (teamLetter) {
          teamLetters.set(playerName, teamLetter);
        } else {
          nextUnresolvedPlayers.push(playerName);
        }
      }

      unresolvedPlayers = nextUnresolvedPlayers;
      const hasAnotherAttempt =
        attempt + 1 < PLAYER_TEAM_MAX_ATTEMPTS &&
        unresolvedPlayers.length > 0;
      if (
        hasAnotherAttempt &&
        !(await this._waitForRun(PLAYER_TEAM_RETRY_DELAY_MS, runContext))
      ) {
        break;
      }
    }

    if (unresolvedPlayers.length > 0 && this._isRunActive(runContext)) {
      this.api.debugLog(
        `[BWU] Team metadata unavailable for ${unresolvedPlayers.length} player(s)`
      ); // 仅记录数量，避免按玩家刷屏并暴露错误的队伍统计
    }
    return teamLetters;
  }

  /**
   * 按当前发送频道发送一条仍属于当前查询代次的消息。
   */
  async _sendMessage(message, runContext = null) {
    if (!message || !this._isRunActive(runContext)) {
      return false;
    }

    let sendType = this.api.config.get("teamRanking.sendType") || "team";
    // If party mode but not in party, fallback to private
    if (sendType === "party" && this.bwu.inParty !== true) {
      sendType = "private";
      this.api.debugLog(`[BWU] Team Ranking sendType: party -> private (not in party)`);
    } else {
      this.api.debugLog(`[BWU] Team Ranking sendType: ${sendType}, inParty: ${this.bwu.inParty}`);
    }
    if (sendType === "private") {
      this.api.chat(message);
      return true;
    }
    return sendServerChat(
      this.api,
      sendType === "party" ? "/pc" : "/ac",
      message,
      {
        isActive: () =>
          this._isRunActive(runContext) &&
          (sendType !== "party" || this.bwu.inParty === true),
      }
    );
  }

  getTeamLetter(rawPrefix) {
    if (!rawPrefix) return null;
    const match = rawPrefix.match(/[A-Z]/);
    return match ? match[0] : null;
  }

  getMyTeamLetter() {
    const me = this.api.getCurrentPlayer();
    if (!me?.uuid) return null;
    const myServerInfo = this.api.getPlayerInfo(me.uuid);
    if (!myServerInfo?.name) return null;
    const nameAsSeenByServer = myServerInfo.name;
    const myTeam = this.api.getPlayerTeam(nameAsSeenByServer);
    return this.getTeamLetter(myTeam?.prefix);
  }

  /**
   * Calculate a normalized threat score for a player.
   * Uses sigmoid-based normalization to convert raw stats to 0-1 scale,
   * then applies weightage: 70% FKDR, 10% WLR, 15% Winstreak, 5% Stars
   * 
   * @param {number} fkdr - Final Kills/Deaths Ratio
   * @param {number} wlr - Win/Loss Ratio
   * @param {number} winstreak - Current winstreak
   * @param {number} stars - Star level (prestige)
   * @returns {number} Normalized threat score (0-100)
   */
  calculateThreatScore(fkdr, wlr, winstreak, stars) {
    // Sigmoid normalization: converts unbounded metrics to 0-1 scale
    // Formula: 1 / (1 + e^(-k * (x - midpoint)))
    // This creates an S-curve where midpoint maps to 0.5
    
    // FKDR normalization (midpoint: 3.0, steepness: 0.8)
    // Players with 3.0 FKDR are considered "average threat"
    // 1.0 FKDR ≈ 0.13, 3.0 FKDR ≈ 0.50, 5.0 FKDR ≈ 0.84, 10.0 FKDR ≈ 0.99
    const normalizedFkdr = 1 / (1 + Math.exp(-0.8 * (fkdr - 3.0)));
    
    // WLR normalization (midpoint: 2.0, steepness: 1.0)
    // Players with 2.0 WLR are considered "average threat"
    // 0.5 WLR ≈ 0.18, 2.0 WLR ≈ 0.50, 4.0 WLR ≈ 0.88, 8.0 WLR ≈ 0.99
    const normalizedWlr = 1 / (1 + Math.exp(-1.0 * (wlr - 2.0)));
    
    // Winstreak normalization (midpoint: 3.0, steepness: 0.5)
    // Players with 3 winstreak are considered "average threat"
    // 0 WS ≈ 0.18, 3 WS ≈ 0.50, 6 WS ≈ 0.78, 10 WS ≈ 0.92, 15 WS ≈ 0.98
    const normalizedWinstreak = 1 / (1 + Math.exp(-0.5 * (winstreak - 3.0)));
    
    // Stars normalization (midpoint: 250, steepness: 0.01)
    // Players with 250 stars are considered "average threat"
    // 50✫ ≈ 0.12, 250✫ ≈ 0.50, 500✫ ≈ 0.92, 750✫ ≈ 0.99, 1000✫ ≈ 1.0
    const normalizedStars = 1 / (1 + Math.exp(-0.01 * (stars - 250)));
    
    // Apply weightage: 70% FKDR, 10% WLR, 15% Winstreak, 5% Stars
    const weightedScore = 
      0.70 * normalizedFkdr +
      0.10 * normalizedWlr +
      0.15 * normalizedWinstreak +
      0.05 * normalizedStars;
      // Convert to 0-100 scale for easier interpretation
    return weightedScore * 100;
  }

  /**
   * 收集并发送当前对局的队伍排行，旧代次在任意等待点都会自动停止。
   */
  async processAndDisplayRanking(playerNames, runContext = null) {
    if (!this.api.config.get("teamRanking.enabled")) {
      return false;
    }

    if (!this._isRunActive(runContext)) {
      return false;
    }

    this.api.chat(
      `${this.api.getPrefix()} §e${this._t(
        "chat.team_ranking.analyzing",
        { count: playerNames.length },
        `Analyzing ${playerNames.length} players for team ranking...`
      )}`
    );

    let myTeamLetter = null;
    for (
      let attempt = 0;
      attempt < TEAM_DETECTION_MAX_ATTEMPTS;
      attempt++
    ) {
      myTeamLetter = this.getMyTeamLetter();
      if (myTeamLetter) break;

      const hasAnotherAttempt = attempt + 1 < TEAM_DETECTION_MAX_ATTEMPTS;
      if (
        hasAnotherAttempt &&
        !(await this._waitForRun(TEAM_DETECTION_RETRY_DELAY_MS, runContext))
      ) {
        return false;
      }
    }
    if (!myTeamLetter) {
      if (this._isRunActive(runContext)) {
        this.api.chat(
        `${this.api.getPrefix()} §c${this._t(
          "chat.team_ranking.cannot_detect_team",
          null,
          "Unable to detect your team. Ranking will not be calculated."
        )}`
        );
      }
      return false;
    }

    const { teamsData, isSolosMode } = await this.collectTeamsData(
      playerNames,
      myTeamLetter,
      runContext
    );

    if (!this._isRunActive(runContext)) {
      return false;
    }

    const rankingDisplayed = await this.displayRanking(
      teamsData,
      isSolosMode,
      false,
      runContext
    ); // 主排行优先发送，避免首冲明细把结果拖到下一局

    await this.displayFirstRushes(playerNames, teamsData, runContext); // 首冲明细只作为当前代次的后续消息
    return rankingDisplayed;
  }

  /**
   * 批量等待真实战绩查询结束，并把接口最终失败保留为 unavailable 而不是 Nick。
   */
  async collectTeamsData(
    playerNames,
    myTeamLetter,
    runContext = null
  ) {
    const teamsData = {};
    const teamPlayerCounts = {};
    const queue = [];
    const sourcePlayers = Array.isArray(playerNames) ? playerNames : [];
    const showYourTeam = Boolean(
      this.api.config.get("teamRanking.showYourTeam")
    );
    const teamLetters = await this._resolvePlayerTeamLetters(
      sourcePlayers,
      runContext
    );

    if (!this._isRunActive(runContext)) {
      return { teamsData, isSolosMode: false };
    }

    for (const playerName of sourcePlayers) {
      const teamLetter = teamLetters.get(playerName);
      if (!teamLetter) continue;

      teamPlayerCounts[teamLetter] = (teamPlayerCounts[teamLetter] || 0) + 1;
      const isMyTeam = teamLetter === myTeamLetter;
      if (isMyTeam && !showYourTeam) continue;

      if (!teamsData[teamLetter]) {
        teamsData[teamLetter] = {
          totalFkdr: 0,
          totalStars: 0,
          totalWlr: 0,
          totalWinstreak: 0,
          totalThreat: 0,
          playerCount: 0,
          isMyTeam,
          players: [],
        };
      }

      const realName =
        this.bwu.resolvedNicks.get(playerName.toLowerCase()) || playerName;
      const canReuseProxyUuid =
        realName.toLowerCase() === playerName.toLowerCase();
      const knownUuid = canReuseProxyUuid
        ? this.api.getPlayerByName(playerName)?.uuid || null
        : null; // Denicker 真实名与 Tab 名不同时不假设两者 UUID 一致
      const playerRecord = {
        name: playerName,
        isNicked: false,
        isUnavailable: true,
        fkdr: 0,
        stars: 0,
        threat: 0,
        originalName: playerName,
        realName,
        stats: null,
      }; // 先放入不可用占位，真实查询完成后再统一写入玩家统计
      teamsData[teamLetter].players.push(playerRecord);
      queue.push({
        playerName,
        realName,
        knownUuid,
        teamLetter,
        playerRecord,
      });
    }

    const queryResults = await Promise.all(
      queue.map(async (queuedPlayer) => {
        const { playerName, realName, knownUuid } = queuedPlayer;
        let stats = null;
        try {
          stats = await this.apiService.getPlayerStats(realName, knownUuid); // 等待配置的战绩源查询完成，切换对局或 rerank 时取消
        } catch (error) {
          console.error(
            `[BWU] Unexpected player stats failure for ${playerName}: ${error?.stack ?? error}`
          );
          stats = {
            isNicked: false,
            unavailable: true,
            failureReason: "unexpected_error",
          }; // 单名玩家异常只降级该玩家，不中断整轮队伍统计
        }
        return { ...queuedPlayer, stats };
      })
    );

    if (!this._isRunActive(runContext)) {
      return { teamsData, isSolosMode: false };
    }

    for (const {
      playerName,
      realName,
      teamLetter,
      playerRecord,
      stats,
    } of queryResults) {
      const isNicked = Boolean(stats?.isNicked);
      const isUnavailable = !stats || Boolean(stats.unavailable);
      const hasUsableStats = !isNicked && !isUnavailable;
      const fkdr =
        hasUsableStats && stats.fkdr !== undefined
          ? stats.fkdr
          : isNicked
            ? 5
            : 0;
      const stars =
        hasUsableStats && stats.stars !== undefined
          ? stats.stars
          : isNicked
            ? 500
            : 0;
      const wlr =
        hasUsableStats && stats.wlr !== undefined
          ? stats.wlr
          : isNicked
            ? 3
            : 0;
      const winstreak =
        hasUsableStats && stats.winstreak !== undefined
          ? stats.winstreak
          : isNicked
            ? 5
            : 0;
      const threat = isUnavailable
        ? 0
        : this.calculateThreatScore(fkdr, wlr, winstreak, stars);

      teamsData[teamLetter].totalFkdr += fkdr;
      teamsData[teamLetter].totalStars += stars;
      teamsData[teamLetter].totalWlr += wlr;
      teamsData[teamLetter].totalWinstreak += winstreak;
      teamsData[teamLetter].totalThreat += threat;
      if (!isUnavailable) {
        teamsData[teamLetter].playerCount += 1; // 查询失败玩家不参与平均值分母，避免把队伍数据错误压低
      }

      const hasResolvedName =
        !isNicked &&
        !isUnavailable &&
        typeof realName === "string" &&
        realName.toLowerCase() !== playerName.toLowerCase();
      Object.assign(playerRecord, {
        name: hasResolvedName ? `${playerName}(${realName})` : playerName,
        isNicked,
        isUnavailable,
        fkdr,
        stars,
        threat,
        originalName: playerName,
        realName,
        stats,
      }); // 所有远程查询结束后再一次性写入统计，避免并发任务中途修改已聚合数据
    }

    const myTeamSize = teamPlayerCounts[myTeamLetter] || 1;
    const isSolosMode = myTeamSize <= 1;

    return { teamsData, isSolosMode };
  }

  _formatCompactFkdr(value) {
    if (!Number.isFinite(value)) return "0";
    return Number(value).toFixed(2).replace(/\.?0+$/, "");
  }

  /**
   * 生成满足星数或 FKDR 阈值玩家的固定简略战绩。
   */
  _getTeamHighlightDetails(team) {
    const highlightedPlayers = (team.players || [])
      .filter(
        (player) =>
          player.isNicked ||
          player.isUnavailable ||
          player.fkdr >= 1 ||
          player.stars >= 200
      )
      .sort((a, b) => {
        if (a.isNicked !== b.isNicked) return a.isNicked ? -1 : 1;
        if (a.isNicked && b.isNicked) return a.name.localeCompare(b.name);
        if (a.isUnavailable !== b.isUnavailable) {
          return a.isUnavailable ? 1 : -1;
        }
        if (b.threat !== a.threat) return b.threat - a.threat;
        if (b.fkdr !== a.fkdr) return b.fkdr - a.fkdr;
        if (b.stars !== a.stars) return b.stars - a.stars;
        return a.name.localeCompare(b.name);
      });

    if (highlightedPlayers.length === 0) return "";

    const detailParts = highlightedPlayers.map((player) => {
      if (player.isNicked) {
        return `${player.name}-nicked`;
      }

      if (player.isUnavailable) {
        return `${player.name}-?`;
      }

      const formattedFkdr = this._formatCompactFkdr(player.fkdr);
      const roundedStars = Math.round(player.stars);

      return `${roundedStars}✫${player.name}-${formattedFkdr}`; // 命中任一阈值时按星数、玩家名和 FKDR 固定发送
    });

    return ` [ ${detailParts.join(" | ")} ] `; // 多名玩家使用带空格的竖线分隔
  }

  /**
   * 构建并按顺序发送当前查询代次的主队伍排行。
   */
  async displayRanking(
    teamsData,
    isSolosMode,
    rankingSent,
    runContext = null
  ) {
    if (rankingSent || !this._isRunActive(runContext)) return false;

    const useSeparateMessages = this.api.config.get(
      "teamRanking.separateMessages"
    );
    const displayMode =
      this.api.config.get("teamRanking.displayMode") || "total";
    const maxTeams = this.api.config.get("teamRanking.maxTeams") || 3;
    const showYourTeam = this.api.config.get("teamRanking.showYourTeam") || false;

    // Separate enemy teams from your team
    const allTeams = Object.entries(teamsData)
      .map(([letter, data]) => ({
        letter,
        name: TEAM_MAP[letter]?.name || "Unknown",
        totalFkdr: data.totalFkdr,
        totalStars: data.totalStars,
        totalWlr: data.totalWlr,
        totalWinstreak: data.totalWinstreak,
        totalThreat: data.totalThreat,
        playerCount: data.playerCount,
        isMyTeam: data.isMyTeam || false,
        players: data.players || [],
      }));

    const enemyTeams = allTeams.filter(team => !team.isMyTeam).sort((a, b) => b.totalThreat - a.totalThreat);
    const myTeam = allTeams.find(team => team.isMyTeam);

    if (enemyTeams.length === 0) {
      if (this._isRunActive(runContext)) {
        this.api.chat(
        `${this.api.getPrefix()} §c${this._t(
          "chat.team_ranking.no_enemy_team",
          null,
          "Unable to calculate ranking (no enemy team found)."
        )}`
        );
      }
      return false;
    }

    // Limit enemy teams to maxTeams, but don't exceed actual number of teams
    const teamsToShow = enemyTeams.slice(0, Math.min(maxTeams, enemyTeams.length));

    const rankingParts = teamsToShow.map((team, index) => {
      const teamColor = TEAM_MAP[team.letter]?.color || "§7";
      let statsDisplay;
      const count = Math.max(1, team.playerCount);
      if (displayMode === "avg") {
        const avgFkdr = (team.totalFkdr / count).toFixed(2);
        const avgStars = Math.round(team.totalStars / count);
        statsDisplay = `${avgStars}✫ | ${avgFkdr} FKDR`;
      } else {
        const totalStars = Math.round(team.totalStars);
        statsDisplay = `${totalStars}✫ | ${team.totalFkdr.toFixed(2)} FKDR`;
      }
      const teamDetails = this._getTeamHighlightDetails(team);
      const teamInfo = `${index + 1}. ${teamColor}${team.name} §f(${statsDisplay})${teamDetails}`;
      return teamInfo;
    });

    // Add your team at the end if showYourTeam is enabled
    if (showYourTeam && myTeam) {
      const teamColor = TEAM_MAP[myTeam.letter]?.color || "§7";
      let statsDisplay;
      const count = Math.max(1, myTeam.playerCount);
      if (displayMode === "avg") {
        const avgFkdr = (myTeam.totalFkdr / count).toFixed(2);
        const avgStars = Math.round(myTeam.totalStars / count);
        statsDisplay = `${avgStars}✫ | ${avgFkdr} FKDR`;
      } else {
        const totalStars = Math.round(myTeam.totalStars);
        statsDisplay = `${totalStars}✫ | ${myTeam.totalFkdr.toFixed(2)} FKDR`;
      }
      const yourTeamInfo = `§7[${this._t(
        "chat.team_ranking.you_tag",
        null,
        "YOU"
      )}] ${teamColor}${myTeam.name} §f(${statsDisplay})`;
      rankingParts.push(yourTeamInfo);
    }

    if (useSeparateMessages) {
      for (const part of rankingParts) {
        if (!(await this._sendMessage(part, runContext))) {
          return false;
        }
        if (!(await this._waitForRun(350, runContext))) {
          return false;
        }
      }
    } else {
      const targetMessage = rankingParts.shift();
      if (!(await this._sendMessage(targetMessage, runContext))) {
        return false;
      }
      if (rankingParts.length > 0) {
        if (!(await this.sendRankingMessages(rankingParts, runContext))) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * 将过长排行拆分后顺序发送，发送前再次检查查询代次。
   */
  async sendRankingMessages(rankingParts, runContext = null) {
    const messagesToSend = [];
    let currentMessage = "";
    const CHAT_LIMIT =
      this.api.config.get("teamRanking.sendType") === "private"
        ? 240
        : MAX_SERVER_CHAT_LENGTH - "/pc ".length;
    const SEPARATOR = " §6//§f ";
    for (const part of rankingParts) {
      if (currentMessage === "") {
        currentMessage = part;
      } else if (
        cleanServerChat(currentMessage + SEPARATOR + part).length > CHAT_LIMIT
      ) {
        messagesToSend.push(currentMessage);
        currentMessage = part;
      } else {
        currentMessage += SEPARATOR + part;
      }
    }
    if (currentMessage) {
      messagesToSend.push(currentMessage);
    }
    for (const msg of messagesToSend) {
      if (!(await this._waitForRun(350, runContext))) {
        return false;
      }
      if (!(await this._sendMessage(msg, runContext))) {
        return false;
      }
    }
    return true;
  }

  /**
   * Get the two neighboring teams based on team order
   * Order: Red, Blue, Green, Yellow, Aqua, White, Pink, Gray
   * Returns the teams on the left and right in the circular order
   * @param {string} myTeamLetter - The letter of your team (R, B, G, Y, A, W, P, S)
   * @returns {Array<string>} Array of two neighboring team letters [left, right]
   */
  getNeighboringTeams(myTeamLetter) {
    const myIndex = TEAM_ORDER.indexOf(myTeamLetter);
    if (myIndex === -1) return [];
    
    const teamCount = TEAM_ORDER.length;
    const leftIndex = (myIndex - 1 + teamCount) % teamCount;
    const rightIndex = (myIndex + 1) % teamCount;
    
    return [TEAM_ORDER[leftIndex], TEAM_ORDER[rightIndex]];
  }

  /**
   * 在当前查询代次仍有效时，依次发送相邻首冲队伍的玩家战绩。
   * @param {Array<string>} playerNames /who 返回的玩家名称列表
   * @param {Object} teamsData 已收集的队伍统计数据
   */
  async displayFirstRushes(playerNames, teamsData, runContext = null) {
    if (!this.api.config.get("teamRanking.firstRushes")) {
      return false;
    }

    if (!this._isRunActive(runContext)) {
      return false;
    }
    
    const myTeamLetter = this.getMyTeamLetter();
    if (!myTeamLetter) {
      return;
    }
    
    const neighboringTeams = this.getNeighboringTeams(myTeamLetter);
    if (neighboringTeams.length === 0) {
      return;
    }
    
    // Group players by team
    const playersByTeam = {};
    for (const playerName of playerNames) {
      const team = this.api.getPlayerTeam(playerName);
      const teamLetter = this.getTeamLetter(team?.prefix);
      
      if (teamLetter && neighboringTeams.includes(teamLetter)) {
        if (!playersByTeam[teamLetter]) {
          playersByTeam[teamLetter] = [];
        }
        playersByTeam[teamLetter].push(playerName);
      }
    }
    
    const MESSAGE_DELAY = 1200;
    
    // Display stats for each neighboring team sequentially
    for (const teamLetter of neighboringTeams) {
      const players = playersByTeam[teamLetter];
      
      if (!players || players.length === 0) {
        continue;
      }
      
      const teamInfo = TEAM_MAP[teamLetter];
      const teamData = teamsData[teamLetter];
      
      if (!teamInfo || !teamData) {
        continue;
      }
      
      // Calculate team ranking (1-based index)
      const allEnemyTeams = Object.entries(teamsData)
        .filter(([letter, data]) => letter !== myTeamLetter)
        .map(([letter, data]) => ({ letter, threat: data.totalThreat }))
        .sort((a, b) => b.threat - a.threat);
      
      const ranking = allEnemyTeams.findIndex(t => t.letter === teamLetter) + 1;
      
      // Send header
      const header = `${teamInfo.color}${teamInfo.name} ${ranking > 0 ? `§7(#${ranking})` : ''}§7:`;
      if (!(await this._sendMessage(header, runContext))) {
        return false;
      }
      if (!(await this._waitForRun(MESSAGE_DELAY, runContext))) {
        return false;
      }
      
      // Send each player's stats
      for (const playerName of players) {
        if (!this._isRunActive(runContext)) {
          return false;
        }

        const storedPlayer = (teamData.players || []).find(
          (player) => player.originalName === playerName
        );
        const realName =
          storedPlayer?.realName ||
          this.bwu.resolvedNicks.get(playerName.toLowerCase()) ||
          playerName;
        const stats = storedPlayer
          ? storedPlayer.stats || {
              isNicked: false,
              unavailable: true,
              failureReason: "stats_unavailable",
            }
          : await this.apiService.getPlayerStats(realName); // 正常情况下直接复用主排行已经完成的同玩家结果

        if (!this._isRunActive(runContext)) {
          return false;
        }
        
        const ping = this.apiService.getCachedPlayerPing(stats?.uuid); // 只使用 Tab 后台已成功缓存的 Ping，不等待或重复请求网络

        if (!this._isRunActive(runContext)) {
          return false;
        }
        
        const message = this.bwu.statsFormatter.formatStats(
          "chat",
          playerName,
          stats,
          ping,
          { includePrefix: false }
        );
        
        if (!(await this._sendMessage(`  ${message}`, runContext))) {
          return false;
        }
        if (!(await this._waitForRun(MESSAGE_DELAY, runContext))) {
          return false;
        }
      }
    }
    
    // One final delay before returning so main ranking doesn't conflict
    return this._waitForRun(MESSAGE_DELAY, runContext);
  }
}

module.exports = TeamRanking;
