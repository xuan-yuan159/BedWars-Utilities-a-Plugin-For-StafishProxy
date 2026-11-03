const NETHER_API_BASE_URL = "https://netherapi.com/api"; // NetherAPI 官方兼容 Hypixel API 的基础地址
const HYPIXEL_PLAYER_URL = "https://api.hypixel.net/v2/player"; // Hypixel 官方玩家数据接口
const URCHIN_API_BASE_URL = "https://api.urchin.gg"; // Urchin API 基础地址
const NETHER_PLAYER_TIMEOUT_MS = 1800; // NetherAPI 连续变慢时快速切换官方源，为十六人局保留足够总时间
const NETHER_PLAYER_RETRY_DELAY_MS = 150; // NetherAPI 单源模式的短退避时间
const HYPIXEL_PLAYER_TIMEOUT_MS = 2600; // 官方 API 单次请求最多等待 2.6 秒，避免拖住开局统计
const HYPIXEL_PLAYER_RETRY_DELAY_MS = 180; // Hypixel 短暂网络故障的重试间隔
const HYPIXEL_PLAYER_CACHE_TTL_MS = 60 * 60 * 1000; // Hypixel 官方战绩成功结果至少缓存一小时，降低大厅批量查询的额度压力
const PLAYER_STATS_PROVIDER_MAX_ATTEMPTS = 3; // 每个战绩数据源最多实际请求三次，三次失败后才切换备用源
const MAX_CONCURRENT_NETHER_REQUESTS = 6; // NetherAPI 每次网络尝试独立排队，让整局玩家先获得查询机会再继续重试
const MAX_CONCURRENT_HYPIXEL_REQUESTS = 8; // 官方备用源提高批量吞吐，避免降级玩家长时间滞留在队列中
const AURORA_PING_TIMEOUT_MS = 1800; // Ping 属于可选信息，快速失败以免阻塞 Tab 战绩显示
const AURORA_PING_MAX_ATTEMPTS = 3; // Aurora Ping 单个 UUID 最多请求三次，失败后只返回无 Ping
const AURORA_PING_RETRY_DELAY_MS = 150; // Ping 重试使用短退避，不建立全局禁用状态
const MAX_CONCURRENT_PING_REQUESTS = 3; // Ping 使用独立小队列，避免开局同时请求全部玩家导致 Aurora 限流
const DEFAULT_PLAYER_STATS_PROVIDER_MODE = "nether_then_hypixel"; // 默认优先 NetherAPI，失败后自动使用 Hypixel 官方 API

class ApiService {
  /**
   * 初始化 API 服务、请求合并表与分数据源并发队列。
   */
  constructor(api, cacheManager) {
    this.api = api;
    this.cache = cacheManager;
    this.pendingUuidRequests = new Map(); // 合并同一玩家同时发起的 UUID 查询
    this.uuidRequestControllers = new Map(); // 保存共享 UUID 请求控制器，切换查询代次时统一中止
    this.pendingPlayerStatsRequests = new Map(); // 合并排行与 Tab 对同一玩家的战绩查询
    this.playerStatsRequestControllers = new Map(); // 保存当前代次请求控制器，刷新时可真正中止旧网络请求
    this.requestEpoch = 0; // 新对局或手动 rerank 时切换代次，避免加入上一轮卡住的请求
    this.playerStatsProviderQueues = new Map(); // NetherAPI 与 Hypixel 分别维护网络请求队列
    this.activePlayerStatsProviderRequests = new Map(); // 记录每个数据源当前实际占用的网络并发数
    this.loggedPlayerStatsWarnings = new Set(); // 记录已经输出的一次性配置警告，避免开局按玩家重复刷屏
    this.pendingPingRequests = new Map(); // 合并同一 UUID 的并发 Ping 查询
    this.pingRequestControllers = new Map(); // 保存 Ping 请求控制器，生命周期切换时及时中止
    this.pingRequestQueue = []; // Ping 与战绩查询分开限流，接口异常时不会拖垮主查询链路
    this.activePingRequests = 0; // 记录当前占用 Aurora Ping 网络槽位的请求数
    this.pendingUrchinTagRequests = new Map(); // 合并同一玩家的并发 Urchin 标签查询
    this.urchinTagRequestEpoch = 0; // 更换 Urchin Key 后隔离旧请求结果
  }

  /**
   * 判断请求异常是否由超时或主动中止引起。
   */
  _isTimeoutError(error) {
    return error?.name === "AbortError" || error?.code === "BWU_TIMEOUT";
  }

  /**
   * 判断请求是否因新局、切图或手动刷新而被业务主动取消。
   */
  _isCancellationError(error) {
    return error?.code === "BWU_CANCELLED";
  }

  /**
   * 在同一个硬超时内完成请求和 JSON 响应体解析。
   */
  async _fetchJsonWithTimeout(url, options = {}, timeoutMs = 3000) {
    const controller = new AbortController();
    const externalSignal = options?.signal;
    const fetchOptions = { ...options };
    delete fetchOptions.signal; // 外部信号通过独立取消 Promise 转接到内部控制器
    let timeoutHandle = null;
    let externalAbortHandler = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        const timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
        timeoutError.name = "AbortError";
        timeoutError.code = "BWU_TIMEOUT"; // 响应体卡住时也按 API 超时处理
        reject(timeoutError);
      }, timeoutMs);
    });

    const requestPromise = (async () => {
      let response = null;
      try {
        response = await fetch(url, {
          ...fetchOptions,
          signal: controller.signal, // 中止信号覆盖连接和响应体读取阶段
        });
      } catch (error) {
        if (externalSignal?.aborted) {
          const cancellationError = new Error("Request cancelled");
          cancellationError.code = "BWU_CANCELLED"; // fetch 自身先返回 AbortError 时仍保持业务取消语义
          throw cancellationError;
        }
        throw error;
      }
      let data = null;
      if (response.status === 204) {
        return { response, data }; // Mojang 对不存在的 Minecraft 名称返回无响应体的 204
      }

      try {
        data = await response.json();
      } catch (error) {
        if (externalSignal?.aborted) {
          const cancellationError = new Error("Request cancelled");
          cancellationError.code = "BWU_CANCELLED"; // 响应体阶段中止也不计入数据源故障
          throw cancellationError;
        }
        if (response.ok) {
          throw error;
        }
      }
      return { response, data };
    })();

    const cancellationPromise = externalSignal
      ? new Promise((_, reject) => {
          externalAbortHandler = () => {
            controller.abort();
            const cancellationError = new Error("Request cancelled");
            cancellationError.code = "BWU_CANCELLED"; // 与超时区分，主动取消不计入 API 故障
            reject(cancellationError);
          };

          if (externalSignal.aborted) {
            externalAbortHandler();
          } else {
            externalSignal.addEventListener("abort", externalAbortHandler, {
              once: true,
            });
          }
        })
      : null;

    try {
      const candidates = [requestPromise, timeoutPromise];
      if (cancellationPromise) candidates.push(cancellationPromise);
      return await Promise.race(candidates); // 业务取消无需等待底层 fetch 响应中止
    } finally {
      clearTimeout(timeoutHandle);
      if (externalSignal && externalAbortHandler) {
        externalSignal.removeEventListener("abort", externalAbortHandler);
      }
    }
  }

  /**
   * 对完整 JSON 请求进行有限重试，避免只限制响应头等待时间。
   */
  async _fetchJsonWithRetry(
    url,
    options = {},
    {
      timeoutMs = 3000,
      maxAttempts = 2,
      retryDelayMs = 150,
      shouldRetryResponse = null,
      executeAttempt = null,
    } = {}
  ) {
    let lastError = null;
    const runAttempt =
      typeof executeAttempt === "function"
        ? executeAttempt
        : (task) => task(); // 玩家战绩可把每次尝试分别放入公平队列，其他接口保持直接请求

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await runAttempt(
          () => this._fetchJsonWithTimeout(url, options, timeoutMs),
          attempt
        );
        const status = result.response.status;
        const shouldRetryStatus =
          typeof shouldRetryResponse === "function"
            ? Boolean(shouldRetryResponse(result.response, result.data))
            : status === 408 ||
              status === 425 ||
              status === 429 ||
              status >= 500; // 数据源可以覆盖默认重试条件，避免对官方 429 继续施压

        if (!shouldRetryStatus || attempt === maxAttempts) {
          return { ...result, attempts: attempt }; // 将实际尝试次数交给最终日志，避免把不可重试错误误报为三次失败
        }

        lastError = new Error(`HTTP ${status}`);
      } catch (error) {
        lastError = error;
        if (this._isCancellationError(error)) {
          throw error; // 业务主动取消不重试，也不转换为接口故障
        }
        if (attempt === maxAttempts) {
          if (error && typeof error === "object") {
            error.attempts = attempt; // 网络异常最终失败时保留实际尝试次数
          }
          throw error;
        }
      }

      await this._waitForRetryDelay(retryDelayMs, options?.signal); // 重试退避也支持生命周期取消，避免旧局占用并发槽位
    }

    throw lastError || new Error("JSON request failed without a response.");
  }

  /**
   * 等待数据源重试间隔，并在请求代次失效时立即结束等待。
   */
  _waitForRetryDelay(delayMs, signal = null) {
    if (signal?.aborted) {
      const cancellationError = new Error("Request cancelled");
      cancellationError.code = "BWU_CANCELLED"; // 主动取消不应继续进入下一次网络重试
      return Promise.reject(cancellationError);
    }

    return new Promise((resolve, reject) => {
      let timeoutHandle = null;
      const onAbort = () => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        signal?.removeEventListener("abort", onAbort);
        const cancellationError = new Error("Request cancelled");
        cancellationError.code = "BWU_CANCELLED"; // 让上层统一忽略生命周期取消日志
        reject(cancellationError);
      };

      timeoutHandle = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, Math.max(0, delayMs));

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * 将玩家 UUID 标准化为两套玩家数据接口接受的无连字符形式。
   */
  _normalizeUuid(uuid) {
    if (typeof uuid !== "string") return "";
    const normalizedUuid = uuid.replaceAll("-", "").trim();
    return /^[0-9a-f]{32}$/i.test(normalizedUuid)
      ? normalizedUuid
      : ""; // 无效代理数据不发送给远程接口，转而尝试名称查询
  }

  /**
   * 读取有效的 NetherAPI Key，未配置时返回空值以便立即使用备用源。
   */
  _getNetherApiKey() {
    const apiKey = this.api.config.get("main.netherApiKey");
    const normalizedApiKey =
      typeof apiKey === "string" ? apiKey.trim() : "";
    if (
      !normalizedApiKey ||
      normalizedApiKey === "YOUR_NETHER_API_KEY_HERE"
    ) {
      return null;
    }

    return normalizedApiKey;
  }

  /**
   * 为当前 NetherAPI Key 生成不暴露原文的稳定指纹。
   */
  _getNetherApiKeyFingerprint() {
    const netherApiKey = this._getNetherApiKey() || "no_key";
    let keyFingerprint = 2166136261;
    for (let index = 0; index < netherApiKey.length; index++) {
      keyFingerprint ^= netherApiKey.charCodeAt(index);
      keyFingerprint = Math.imul(keyFingerprint, 16777619); // 使用轻量指纹区分 Key 变更，不记录或输出原始 Key
    }

    return keyFingerprint >>> 0;
  }

  /**
   * 读取有效的 Hypixel 官方 API Key，未配置时返回空值。
   */
  _getHypixelApiKey() {
    const apiKey = this.api.config.get("main.hypixelApiKey");
    const normalizedApiKey =
      typeof apiKey === "string" ? apiKey.trim() : "";
    if (
      !normalizedApiKey ||
      normalizedApiKey === "YOUR_HYPIXEL_API_KEY_HERE"
    ) {
      return null;
    }

    return normalizedApiKey;
  }

  /**
   * 为当前 Hypixel API Key 生成不暴露原文的稳定指纹。
   */
  _getHypixelApiKeyFingerprint() {
    const hypixelApiKey = this._getHypixelApiKey() || "no_key";
    let keyFingerprint = 2166136261;
    for (let index = 0; index < hypixelApiKey.length; index++) {
      keyFingerprint ^= hypixelApiKey.charCodeAt(index);
      keyFingerprint = Math.imul(keyFingerprint, 16777619); // 使用轻量指纹区分 Hypixel Key 变更，不记录或输出原始 Key
    }

    return keyFingerprint >>> 0;
  }

  /**
   * 读取玩家战绩源模式，并兼容尚未写入新配置的旧配置文件。
   */
  _getPlayerStatsProviderMode() {
    const configuredMode = this.api.config.get("playerStats.providerMode");
    const legacyModeMap = {
      nether_then_aurora: "nether_then_hypixel",
      aurora_then_nether: "hypixel_then_nether",
      aurora_only: "hypixel_only",
    };
    const normalizedMode = legacyModeMap[configuredMode] || configuredMode;
    if (normalizedMode && normalizedMode !== configuredMode) {
      this.api.config.set("playerStats.providerMode", normalizedMode); // 首次读取时把旧 Aurora 战绩模式持久迁移为对应 Hypixel 模式
    }
    const validModes = new Set([
      "nether_then_hypixel",
      "hypixel_then_nether",
      "nether_only",
      "hypixel_only",
    ]);

    return validModes.has(normalizedMode)
      ? normalizedMode
      : DEFAULT_PLAYER_STATS_PROVIDER_MODE;
  }

  /**
   * 根据配置生成本次查询使用的战绩源顺序。
   */
  _getPlayerStatsProviderOrder(
    providerMode = this._getPlayerStatsProviderMode()
  ) {
    switch (providerMode) {
      case "hypixel_then_nether":
        return ["hypixel", "nether"];
      case "nether_only":
        return ["nether"];
      case "hypixel_only":
        return ["hypixel"];
      default:
        return ["nether", "hypixel"]; // 默认行为：NetherAPI 失败或超时后切换 Hypixel 官方 API
    }
  }

  /**
   * 为当前查询模式和两套 API Key 生成不暴露原始 Key 的缓存命名空间。
   */
  _getPlayerStatsCacheNamespace(providerMode) {
    return `${providerMode}:${this._getNetherApiKeyFingerprint()}:${this._getHypixelApiKeyFingerprint()}`;
  }

  /**
   * 清空尚未开始的数据源请求，活动请求由控制器中止后自然释放槽位。
   */
  _invalidatePlayerStatsProviderQueues() {
    for (const provider of ["nether", "hypixel"]) {
      const queue = this.playerStatsProviderQueues.get(provider) || [];
      this.playerStatsProviderQueues.delete(provider); // 新请求会进入新的队列，旧活动请求仍计入原并发槽位
      for (const queued of queue.splice(0)) {
        queued.cancelled = true;
        const cancellationError = new Error("Request cancelled");
        cancellationError.code = "BWU_CANCELLED"; // 战绩重试现在按单次网络请求排队，取消时必须以异常结束等待者
        queued.reject(cancellationError);
      }
    }
  }

  /**
   * 放弃加入上一轮尚未完成的 UUID/战绩请求，并按需清除成功缓存。
   */
  invalidatePendingPlayerStatsRequests(clearStatsCache = false) {
    this.requestEpoch++; // 旧 Promise 仍可自然结束，但新查询不会再共享它们
    for (const controller of this.playerStatsRequestControllers.values()) {
      controller.abort(); // 立即释放旧 UUID、NetherAPI 与 Hypixel 请求占用的并发槽位
    }
    this.playerStatsRequestControllers.clear();
    for (const controller of this.uuidRequestControllers.values()) {
      controller.abort(); // 中止由 Tab Ping 等入口先发起的共享 Mojang 请求
    }
    this.uuidRequestControllers.clear();
    this.pendingUuidRequests.clear(); // 新代次不得继续复用已经取消的 UUID Promise
    for (const controller of this.pingRequestControllers.values()) {
      controller.abort(); // 旧 Tab 的 Ping 不再需要时立即释放网络资源
    }
    this.pingRequestControllers.clear();
    this._clearQueuedPingRequests(); // 尚未开始的旧 Ping 不再占用新对局的队列
    this.pendingPingRequests.clear(); // 新一轮 Tab 不再复用已经取消的旧 Ping Promise
    this._invalidatePlayerStatsProviderQueues(); // 清理尚未占用网络槽位的旧同源请求
    this.pendingPlayerStatsRequests.clear(); // 新代次不保留旧 Promise 引用，完成回调也不会误删新请求
    if (clearStatsCache) {
      this.cache.clearPlayerStats(); // 手动 rerank 要求重新读取最新战绩
    }
  }

  /**
   * API Key 变更后取消旧战绩请求并清理缓存，但不改变 Aurora Ping 状态。
   */
  resetPlayerStatsProviderState(provider = null) {
    this.requestEpoch++; // 新 Key 必须使用新的查询代次，不能复用旧 Key 的进行中 Promise
    for (const controller of this.playerStatsRequestControllers.values()) {
      controller.abort(); // 中止仍在使用旧 Key 的玩家战绩请求
    }
    this.playerStatsRequestControllers.clear();
    for (const controller of this.uuidRequestControllers.values()) {
      controller.abort(); // 旧战绩链仍在解析 UUID 时也立即释放网络请求
    }
    this.uuidRequestControllers.clear();
    this.pendingUuidRequests.clear();
    this._invalidatePlayerStatsProviderQueues(); // 丢弃所有尚未开始的旧 Key 数据源请求
    this.pendingPlayerStatsRequests.clear();
    this.cache.clearPlayerStats();
    if (provider) {
      this.loggedPlayerStatsWarnings.delete(`${provider}_not_configured`); // 新 Key 配置后允许重新输出该数据源的有效故障信息
    } else {
      this.loggedPlayerStatsWarnings.clear();
    }
  }

  /**
   * 获取战绩源用于日志和界面提示的名称。
   */
  getPlayerStatsProviderDisplayName(provider) {
    if (provider === "nether") return "NetherAPI";
    if (provider === "hypixel") return "Hypixel Official API";
    return "Player Stats API";
  }

  /**
   * 判断 Denicker 是否已经确认该名称属于 Nick 玩家。
   */
  _isKnownNick(playerName) {
    try {
      const denicker = this.api.getPluginInstance("denicker");
      return Boolean(denicker?.isNicked?.(playerName));
    } catch (error) {
      this.api.debugLog(
        `[BWU PLAYER STATS] Failed to read denicker state: ${error.message}`
      );
      return false;
    }
  }

  /**
   * 从 Denicker 读取已经解析出的真实玩家名称。
   */
  _getResolvedNameFromDenicker(playerName) {
    try {
      const denicker = this.api.getPluginInstance("denicker");
      const realName = denicker?.getRealName?.(playerName);
      if (typeof realName !== "string" || realName.trim() === "") {
        return null;
      }

      const normalizedRealName = realName.trim();
      return normalizedRealName.toLowerCase() === playerName.toLowerCase()
        ? null
        : normalizedRealName; // 已解析 Nick 优先查询真实账号，避免把伪 UUID 交给远程战绩接口
    } catch (error) {
      this.api.debugLog(
        `[BWU PLAYER STATS] Failed to read resolved nick: ${error.message}`
      );
      return null;
    }
  }

  /**
   * 使用当前玩家测试已配置的完整战绩源链路。
   */
  async testPlayerStatsApi() {
    try {
      const currentPlayer = this.api.getCurrentPlayer();
      const playerName = String(currentPlayer?.name || "").trim();
      if (!playerName) {
        return {
          isValid: false,
          reason: "Current player name is unavailable.",
        };
      }

      const stats = await this.getPlayerStats(playerName);
      if (!stats || stats.unavailable || stats.isNicked) {
        return {
          isValid: false,
          reason:
            stats?.failureReason || "No player stats provider is available.",
        };
      }

      return { isValid: true, provider: stats.source || "unknown" };
    } catch (error) {
      return { isValid: false, reason: error.message || "api_check_failed" };
    }
  }

  /**
   * 查询玩家 UUID，并合并同名玩家的并发请求。
   */
  async getUuid(playerName, signal = null) {
    const result = await this._getUuidLookupResult(playerName, signal);
    return result.uuid;
  }

  /**
   * 查询 UUID 并区分玩家资料不存在与 Mojang 请求故障。
   */
  async _getUuidLookupResult(playerName, signal = null) {
    if (signal?.aborted) {
      return { uuid: null, failureReason: "cancelled" };
    }

    const normalizedName = String(playerName || "").trim();
    if (!normalizedName) {
      return { uuid: null, failureReason: "empty_name" };
    }

    const playerFromProxy = this.api.getPlayerByName(playerName);
    if (playerFromProxy?.uuid) {
      const proxyUuid = this._normalizeUuid(playerFromProxy.uuid);
      if (proxyUuid) {
        return { uuid: proxyUuid, failureReason: null }; // 仅复用格式有效的代理 UUID
      }
    }

    const cached = this._normalizeUuid(this.cache.getUuid(playerName));
    if (cached) {
      return { uuid: cached, failureReason: null };
    }

    const requestKey = `${this.requestEpoch}:${normalizedName.toLowerCase()}`; // 查询代次变化后不再等待上一局卡住的 Mojang 请求
    const pendingRequest = this.pendingUuidRequests.get(requestKey);
    if (pendingRequest) return pendingRequest;

    const requestController = new AbortController();
    this.uuidRequestControllers.set(requestKey, requestController); // 共享请求使用独立控制器，避免由首个调用者决定其生命周期
    const request = this._fetchUuidFromMojang(
      normalizedName,
      requestController.signal
    ).finally(() => {
      if (this.pendingUuidRequests.get(requestKey) === request) {
        this.pendingUuidRequests.delete(requestKey); // 只清理当前这一轮 UUID 请求
      }
      if (this.uuidRequestControllers.get(requestKey) === requestController) {
        this.uuidRequestControllers.delete(requestKey); // UUID 请求完成后释放控制器引用
      }
    });
    this.pendingUuidRequests.set(requestKey, request);
    return request;
  }

  /**
   * 在代理和缓存均无 UUID 时，通过 Mojang API 进行有限重试查询。
   */
  async _fetchUuidFromMojang(playerName, signal = null) {
    try {
      const { response, data } = await this._fetchJsonWithRetry(
        `https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(
          playerName
        )}`,
        { signal }, // 查询代次失效时同步中止 Mojang UUID 请求
        { timeoutMs: 1800, maxAttempts: 2, retryDelayMs: 150 } // Mojang 查询最多等待约 3.75 秒
      );
      if (response.status === 404 || response.status === 204) {
        return { uuid: null, failureReason: "player_not_found" }; // Mojang 明确表示该名称没有对应玩家资料
      }
      if (!response.ok) {
        return { uuid: null, failureReason: `http_${response.status}` }; // 非 404 HTTP 错误属于请求故障
      }

      const uuid = this._normalizeUuid(data?.id);
      if (!uuid) {
        return { uuid: null, failureReason: "api_error" }; // 成功响应缺少有效 UUID 属于接口数据异常
      }

      this.cache.setUuid(playerName, uuid);
      return { uuid, failureReason: null };
    } catch (error) {
      if (signal?.aborted || this._isCancellationError(error)) {
        return { uuid: null, failureReason: "cancelled" }; // 主动取消属于正常生命周期切换，不输出 API 故障日志
      }
      const reason = this._isTimeoutError(error)
        ? "request timed out"
        : error.message;
      console.error(
        `[BWU MOJANG API] Failed to fetch UUID for ${playerName}: ${reason}`
      );
      return {
        uuid: null,
        failureReason: this._isTimeoutError(error) ? "timeout" : "api_error", // 超时与网络故障保留为查询失败
      };
    }
  }

  /**
   * 将单个数据源请求加入独立并发队列。
   */
  _enqueuePlayerStatsProviderRequest(provider, task, signal = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const cancellationError = new Error("Request cancelled");
        cancellationError.code = "BWU_CANCELLED"; // 已失效查询不再进入数据源队列
        reject(cancellationError);
        return;
      }

      const queue = this.playerStatsProviderQueues.get(provider) || [];
      queue.push({ task, resolve, reject, signal });
      this.playerStatsProviderQueues.set(provider, queue); // 两个数据源互不阻塞各自的并发额度
      this._drainPlayerStatsProviderQueue(provider);
    });
  }

  /**
   * 返回指定战绩源的并发上限，兼顾 Nether 重试压力与官方 API 降级吞吐。
   */
  _getPlayerStatsProviderConcurrency(provider) {
    return provider === "hypixel"
      ? MAX_CONCURRENT_HYPIXEL_REQUESTS
      : MAX_CONCURRENT_NETHER_REQUESTS;
  }

  /**
   * 按单数据源并发上限持续执行网络请求。
   */
  _drainPlayerStatsProviderQueue(provider) {
    const queue = this.playerStatsProviderQueues.get(provider) || [];
    let activeCount = this.activePlayerStatsProviderRequests.get(provider) || 0;
    const concurrencyLimit = this._getPlayerStatsProviderConcurrency(provider);

    while (activeCount < concurrencyLimit && queue.length > 0) {
      const queued = queue.shift();
      if (queued.cancelled || queued.signal?.aborted) {
        if (!queued.cancelled) {
          const cancellationError = new Error("Request cancelled");
          cancellationError.code = "BWU_CANCELLED"; // 排队期间失效的单次尝试不占用网络槽位
          queued.reject(cancellationError);
        }
        continue; // 生命周期失效时已经返回的排队项不得再占用网络槽位
      }
      activeCount++;
      this.activePlayerStatsProviderRequests.set(provider, activeCount); // 活动请求跨刷新保留计数，防止新旧代次短时叠加超限

      Promise.resolve()
        .then(queued.task)
        .then(queued.resolve, queued.reject)
        .finally(() => {
          const remainingActiveCount = Math.max(
            0,
            (this.activePlayerStatsProviderRequests.get(provider) || 1) - 1
          );
          if (remainingActiveCount === 0) {
            this.activePlayerStatsProviderRequests.delete(provider); // 数据源空闲时释放计数记录
          } else {
            this.activePlayerStatsProviderRequests.set(
              provider,
              remainingActiveCount
            );
          }
          this._drainPlayerStatsProviderQueue(provider); // 释放槽位后继续处理当前最新队列
        });
    }

    if (queue.length === 0) {
      this.playerStatsProviderQueues.delete(provider); // 空队列不保留无用数组引用
    }
  }

  /**
   * 检查数据源配置并启动查询，每次实际网络尝试由重试器公平排队。
   */
  _requestPlayerStatsProvider(
    provider,
    uuid,
    signal = null
  ) {
    const isConfigured = provider === "nether"
      ? Boolean(this._getNetherApiKey())
      : Boolean(this._getHypixelApiKey());
    if (!isConfigured) {
      return Promise.resolve({
        success: false,
        failureReason: "not_configured",
      }); // 未配置的数据源直接交给备用源，不占用网络并发队列
    }

    if (signal?.aborted) {
      return Promise.resolve({ success: false, failureReason: "cancelled" });
    }

    return provider === "nether"
      ? this._requestNetherPlayer(uuid, signal)
      : this._requestHypixelPlayer(uuid, signal); // 不记录跨玩家禁用状态，每次重试会回到队尾避免少数玩家独占槽位
  }

  _getRankDisplay(player) {
    const colorMap = {
      BLACK: "§0",
      DARK_BLUE: "§1",
      DARK_GREEN: "§2",
      DARK_AQUA: "§3",
      DARK_RED: "§4",
      DARK_PURPLE: "§5",
      GOLD: "§6",
      GRAY: "§7",
      DARK_GRAY: "§8",
      BLUE: "§9",
      GREEN: "§a",
      AQUA: "§b",
      RED: "§c",
      LIGHT_PURPLE: "§d",
      YELLOW: "§e",
      WHITE: "§f",
    };

    let plusColor = "§c";
    if (player.rankPlusColor && colorMap[player.rankPlusColor]) {
      plusColor = colorMap[player.rankPlusColor];
    }

    // Need to check this shit ai made this bitch ass code
    if (player.rank && player.rank !== "NORMAL") {
      const r = player.rank;
      if (r === "YOUTUBER") return "§c[§fYOUTUBE§c]";
      if (r === "GAME_MASTER") return "§2[GM]";
      if (r === "ADMIN") return "§c[ADMIN]";
      if (r === "MODERATOR") return "§2[MOD]";
      if (r === "HELPER") return "§9[HELPER]";
      if (r === "MAYOR") return "§d[MAYOR]";
    }

    if (player.monthlyPackageRank === "SUPERSTAR") {
      let rankColor = "§6";
      if (player.monthlyRankColor === "AQUA") rankColor = "§b";
      return `${rankColor}[MVP${plusColor}++${rankColor}]`;
    }

    if (player.newPackageRank === "MVP_PLUS") {
      return `§b[MVP${plusColor}+§b]`;
    }

    if (player.newPackageRank === "MVP") {
      return "§b[MVP]";
    }

    if (player.newPackageRank === "VIP_PLUS") {
      return "§a[VIP§6+§a]";
    }

    if (player.newPackageRank === "VIP") {
      return "§a[VIP]";
    }

    return "§7";
  }

  /**
   * 按配置的主备顺序获取玩家 BedWars 战绩，并合并同玩家的并发查询。
   */
  async getPlayerStats(playerName, knownUuid = null) {
    const normalizedName = String(playerName || "").trim();
    if (!normalizedName) {
      return { isNicked: false, unavailable: true, failureReason: "empty_name" };
    }

    const resolvedName = this._getResolvedNameFromDenicker(normalizedName);
    if (!resolvedName && this._isKnownNick(normalizedName)) {
      return { isNicked: true, unavailable: false, failureReason: "nicked" }; // Denicker 已确认的未解析 Nick 无需等待远程 API
    }

    const lookupName = resolvedName || normalizedName;
    const proxyUuid = resolvedName
      ? null
      : this._normalizeUuid(this.api.getPlayerByName(normalizedName)?.uuid);
    const lookupUuid = resolvedName
      ? null
      : this._normalizeUuid(knownUuid) || proxyUuid || null; // Denicker 真实名禁止沿用 Nick UUID，普通玩家在合并请求前优先锁定 /who 或代理 UUID
    const providerMode = this._getPlayerStatsProviderMode();
    const cacheNamespace = this._getPlayerStatsCacheNamespace(providerMode);
    const cacheKey = `${cacheNamespace}:${lookupName.toLowerCase()}`; // 按模式和 Key 隔离成功缓存
    const uuidRequestScope = lookupUuid || "resolve_uuid";
    const requestKey = `${this.requestEpoch}:${cacheKey}:${uuidRequestScope}`; // 已有 UUID 的强查询不复用早期无 UUID 请求，避免直接继承 uuid_unavailable
    const cached = this.cache.getPlayerStats(cacheKey);
    if (cached) return cached;

    const pendingRequest = this.pendingPlayerStatsRequests.get(requestKey);
    if (pendingRequest) return pendingRequest;

    const requestEpoch = this.requestEpoch;
    const providerOrder = this._getPlayerStatsProviderOrder(providerMode);

    const requestController = new AbortController();
    this.playerStatsRequestControllers.set(requestKey, requestController); // 当前代次失效时立即中止完整查询链
    const staleResult = this._createUnavailableStats(
      lookupName,
      "stale_request"
    );
    const request = Promise.resolve()
      .then(() => {
        if (
          requestController.signal.aborted ||
          requestEpoch !== this.requestEpoch
        ) {
          return staleResult; // 生命周期已切换时不再进入 UUID 或战绩数据源队列
        }

        const latestCached = this.cache.getPlayerStats(cacheKey);
        if (latestCached) return latestCached; // 同一轮其他入口若已成功，直接复用结果避免重复访问 API

        return this._fetchPlayerStatsWithFallback(
          lookupName,
          providerOrder,
          cacheKey,
          requestEpoch,
          requestController.signal,
          lookupUuid
        );
      })
      .finally(() => {
        if (
          this.playerStatsRequestControllers.get(requestKey) ===
          requestController
        ) {
          this.playerStatsRequestControllers.delete(requestKey); // 查询结束后释放控制器引用
        }
        if (this.pendingPlayerStatsRequests.get(requestKey) === request) {
          this.pendingPlayerStatsRequests.delete(requestKey); // 请求完成后允许后续手动刷新重新查询
        }
      });

    this.pendingPlayerStatsRequests.set(requestKey, request);
    return request;
  }

  /**
   * 将玩家战绩源失败输出到普通控制台，并说明是否正在切换备用源。
   */
  _logPlayerStatsProviderFailure(
    provider,
    playerName,
    result,
    nextProvider = null
  ) {
    const failureReason = result?.failureReason || "unknown";

    const logPrefix =
      provider === "nether"
        ? "[BWU NETHER API]"
        : "[BWU HYPIXEL API]"; // Aurora 日志前缀仅保留给独立 Ping 查询
    const fallbackText = nextProvider
      ? `; switching to ${this.getPlayerStatsProviderDisplayName(nextProvider)}`
      : "";

    if (failureReason === "not_configured") {
      const warningKey = `${provider}_not_configured`;
      if (this.loggedPlayerStatsWarnings.has(warningKey)) return;

      this.loggedPlayerStatsWarnings.add(warningKey); // 每个未配置的数据源只提示一次，后续玩家直接使用备用源
      console.warn(
        `${logPrefix} API key is not configured${fallbackText}`
      );
      return;
    }

    if (
      failureReason === "player_not_found" ||
      failureReason === "http_404"
    ) {
      this.api.debugLog(
        `${logPrefix} No player data for ${playerName}${fallbackText}`
      ); // 单个玩家不存在属于预期业务结果，不在普通控制台刷错误
      return;
    }

    const readableReason =
      failureReason === "timeout" ? "request timed out" : failureReason;
    const errorDetail = result?.errorMessage
      ? ` (${result.errorMessage})`
      : "";
    const attemptsText = result?.attempts
      ? ` after ${result.attempts} attempt${result.attempts === 1 ? "" : "s"}`
      : "";
    console.error(
      `${logPrefix} Failed to fetch player stats for ${playerName}${attemptsText}: ${readableReason}${errorDetail}${fallbackText}`
    ); // 仅在当前数据源完成本次尝试流程后记录一次，不跳过后续玩家查询
  }

  /**
   * 按配置依次尝试战绩源，首选源失败、超时或返回无效数据时自动降级。
   */
  async _fetchPlayerStatsWithFallback(
    playerName,
    providers,
    cacheKey,
    requestEpoch = this.requestEpoch,
    signal = null,
    knownUuid = null
  ) {
    const normalizedKnownUuid = this._normalizeUuid(knownUuid);
    const uuidResult = normalizedKnownUuid
      ? { uuid: normalizedKnownUuid, failureReason: null }
      : await this._getUuidLookupResult(playerName, signal); // /who 已提供 UUID 时跳过额外 Mojang 查询
    const uuid = uuidResult.uuid;
    if (signal?.aborted || requestEpoch !== this.requestEpoch) {
      return this._createUnavailableStats(playerName, "stale_request");
    }
    if (!uuid) {
      this.api.debugLog(
        `[BWU PLAYER STATS] Skipped provider query for ${playerName}: UUID unavailable`
      ); // NetherAPI 与 Hypixel 官方接口都需要 UUID，明确记录未进入数据源的唯一正常原因
      return this._createUnavailableStats(
        playerName,
        uuidResult.failureReason || "uuid_unavailable"
      );
    }

    const failures = [];

    for (let index = 0; index < providers.length; index++) {
      const provider = providers[index];
      const result = await this._requestPlayerStatsProvider(
        provider,
        uuid,
        signal
      ); // 每个数据源内部最多尝试三次，最终失败后才继续下一个数据源

      if (signal?.aborted || requestEpoch !== this.requestEpoch) {
        return this._createUnavailableStats(playerName, "stale_request");
      }

      if (result.success && result.player) {
        const relevantStats = this._parsePlayerStats(result.player, provider);
        if (requestEpoch === this.requestEpoch) {
          const providerCacheTtlMs = provider === "hypixel"
            ? HYPIXEL_PLAYER_CACHE_TTL_MS
            : null; // 官方 API 结果使用独立长缓存，NetherAPI 继续服从用户配置
          this.cache.setPlayerStats(
            cacheKey,
            relevantStats,
            providerCacheTtlMs
          ); // 只有当前代次可以写入成功缓存，避免旧请求覆盖手动刷新
        }

        if (index > 0) {
          this.api.debugLog(
            `[BWU] Player stats fallback succeeded for ${playerName}: ${this.getPlayerStatsProviderDisplayName(provider)}`
          );
        }
        return relevantStats;
      }

      const failureReason = result.failureReason || "unknown";
      failures.push(`${provider}:${failureReason}`);
      const nextProvider = providers[index + 1];
      this._logPlayerStatsProviderFailure(
        provider,
        playerName,
        result,
        nextProvider
      ); // 每个实际尝试过的战绩源失败后立即记录，方便区分 NetherAPI 与 Hypixel 官方 API
    }

    return this._createUnavailableStats(
      playerName,
      failures.join("|") || "no_stats_provider"
    );
  }

  /**
   * 请求 NetherAPI 玩家数据，当前数据源最多尝试三次后再切换备用源。
   */
  async _requestNetherPlayer(uuid, signal = null) {
    const apiKey = this._getNetherApiKey();
    if (!apiKey) {
      return { success: false, failureReason: "not_configured" };
    }

    try {
      const { response, data, attempts } = await this._fetchJsonWithRetry(
        `${NETHER_API_BASE_URL}/v2/player?uuid=${encodeURIComponent(uuid)}`, // NetherAPI 为默认首选玩家战绩源
        {
          headers: {
            Accept: "application/json",
            "API-Key": apiKey, // NetherAPI 使用 API-Key 请求头鉴权
            "User-Agent": "BedWarsUtilities/2.2.0", // 标记当前插件版本，便于数据源侧排查请求
          },
          signal, // 新局、切图或 rerank 时中止旧 NetherAPI 请求
        },
        {
          timeoutMs: NETHER_PLAYER_TIMEOUT_MS,
          maxAttempts: PLAYER_STATS_PROVIDER_MAX_ATTEMPTS, // 当前 NetherAPI 固定最多尝试三次
          retryDelayMs: NETHER_PLAYER_RETRY_DELAY_MS,
          executeAttempt: (task) =>
            this._enqueuePlayerStatsProviderRequest(
              "nether",
              task,
              signal
            ), // 每次重试重新排到队尾，确保后续玩家不会在未查询前被前面玩家阻塞
          shouldRetryResponse: (retryResponse, retryData) =>
            retryResponse.status === 408 ||
            retryResponse.status === 425 ||
            retryResponse.status >= 500 ||
            (retryResponse.ok && retryData?.success === false) ||
            (retryResponse.ok &&
              retryData?.success &&
              retryData.player &&
              !this._isValidPlayerPayload(retryData.player, uuid)), // 临时错误或无效响应重试，鉴权/限流/不存在玩家直接切换
        }
      );

      if (!response.ok) {
        return {
          success: false,
          failureReason: `http_${response.status}`,
          attempts,
        };
      }
      if (!data?.success) {
        return {
          success: false,
          failureReason: data?.cause || data?.error || "api_error",
          attempts,
        };
      }
      if (!data.player) {
        return {
          success: false,
          failureReason: "player_not_found",
          attempts,
        }; // NetherAPI 没有该 UUID 时不影响其他玩家查询
      }
      if (!this._isValidPlayerPayload(data.player, uuid)) {
        return {
          success: false,
          failureReason: "invalid_player_payload",
          attempts,
        };
      }

      return { success: true, player: data.player, attempts };
    } catch (error) {
      return {
        success: false,
        failureReason: this._isCancellationError(error)
          ? "cancelled"
          : this._isTimeoutError(error)
            ? "timeout"
            : "api_error",
        errorMessage:
          this._isTimeoutError(error) || this._isCancellationError(error)
            ? null
            : error?.message,
        attempts: error?.attempts || PLAYER_STATS_PROVIDER_MAX_ATTEMPTS,
      };
    }
  }

  /**
   * 请求 Hypixel 官方玩家数据，当前数据源最多尝试三次后再切换备用源。
   */
  async _requestHypixelPlayer(uuid, signal = null) {
    const apiKey = this._getHypixelApiKey();
    if (!apiKey) {
      return { success: false, failureReason: "not_configured" };
    }

    try {
      const { response, data, attempts } = await this._fetchJsonWithRetry(
        `${HYPIXEL_PLAYER_URL}?uuid=${encodeURIComponent(uuid)}`, // Hypixel 官方 API 作为主源或备用源
        {
          headers: {
            Accept: "application/json",
            "API-Key": apiKey, // Hypixel 官方接口使用 API-Key 请求头鉴权
            "User-Agent": "BedWarsUtilities/2.2.0", // 标记当前插件版本，便于官方接口侧排查请求
          },
          signal, // 新局、切图、换 Key 或 rerank 时中止旧 Hypixel 请求
        },
        {
          timeoutMs: HYPIXEL_PLAYER_TIMEOUT_MS,
          maxAttempts: PLAYER_STATS_PROVIDER_MAX_ATTEMPTS, // 当前 Hypixel API 固定最多尝试三次
          retryDelayMs: HYPIXEL_PLAYER_RETRY_DELAY_MS,
          executeAttempt: (task) =>
            this._enqueuePlayerStatsProviderRequest(
              "hypixel",
              task,
              signal
            ), // 备用源同样按单次尝试公平调度，整批玩家可以稳定推进
          shouldRetryResponse: (retryResponse, retryData) =>
            retryResponse.status === 408 ||
            retryResponse.status === 425 ||
            retryResponse.status >= 500 ||
            (retryResponse.ok && retryData?.success === false) ||
            (retryResponse.ok &&
              retryData?.success &&
              retryData.player &&
              !this._isValidPlayerPayload(retryData.player, uuid)), // 临时错误或无效响应重试，鉴权/限流/不存在玩家直接切换
        }
      );

      if (!response.ok) {
        return {
          success: false,
          failureReason: `http_${response.status}`,
          errorMessage: data?.cause || data?.error || null,
          attempts,
        };
      }
      if (!data?.success) {
        return {
          success: false,
          failureReason: data?.cause || data?.error || "api_error",
          attempts,
        };
      }
      if (!data.player) {
        return {
          success: false,
          failureReason: "player_not_found",
          attempts,
        }; // 单个 UUID 不存在时直接交给备用源
      }
      if (!this._isValidPlayerPayload(data.player, uuid)) {
        return {
          success: false,
          failureReason: "invalid_player_payload",
          attempts,
        };
      }

      return {
        success: true,
        player: data.player,
        attempts,
      };
    } catch (error) {
      return {
        success: false,
        failureReason: this._isCancellationError(error)
          ? "cancelled"
          : this._isTimeoutError(error)
            ? "timeout"
            : "api_error",
        errorMessage:
          this._isTimeoutError(error) || this._isCancellationError(error)
            ? null
            : error?.message,
        attempts: error?.attempts || PLAYER_STATS_PROVIDER_MAX_ATTEMPTS,
      };
    }
  }

  /**
   * 判断接口返回的玩家对象是否包含可用于确认身份的基础字段。
   */
  _isValidPlayerPayload(player, expectedUuid = null) {
    if (!player || typeof player !== "object") {
      return false;
    }

    const playerUuid = this._normalizeUuid(player.uuid);
    const normalizedExpectedUuid = this._normalizeUuid(expectedUuid);
    if (
      playerUuid &&
      normalizedExpectedUuid &&
      playerUuid.toLowerCase() !== normalizedExpectedUuid.toLowerCase()
    ) {
      return false; // 拒绝缓存层意外返回的其他玩家数据
    }

    const hasPlayerName = Boolean(player.displayname || player.playername);
    const hasStats = Boolean(player.stats && typeof player.stats === "object");
    const hasAchievements = Boolean(
      player.achievements && typeof player.achievements === "object"
    );
    return Boolean(
      (playerUuid || hasPlayerName) &&
        (hasPlayerName || hasStats || hasAchievements)
    ); // 拒绝仅含 UUID 的空壳响应，同时允许从未游玩 BedWars 的真实账号按零战绩显示
  }

  /**
   * 将接口战绩字段转换为有限数字，异常值统一按零处理。
   */
  _normalizeStatNumber(value) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : 0;
  }

  /**
   * 将 NetherAPI 与 Hypixel 官方玩家结构转换为插件统一战绩格式。
   */
  _parsePlayerStats(player, source) {
    const rankDisplay = this._getRankDisplay(player);
    const stats = player.stats?.Bedwars || {};
    const finalKills = this._normalizeStatNumber(stats.final_kills_bedwars);
    const finalDeaths = this._normalizeStatNumber(stats.final_deaths_bedwars);
    const wins = this._normalizeStatNumber(stats.wins_bedwars);
    const losses = this._normalizeStatNumber(stats.losses_bedwars);

    return {
      rank: rankDisplay,
      isNicked: false,
      unavailable: false,
      source, // 保存实际成功的数据源，便于启动提示和故障排查
      stars: this._normalizeStatNumber(
        player.achievements?.bedwars_level
      ),
      fkdr: finalKills / Math.max(1, finalDeaths),
      final_kills: finalKills,
      final_deaths: finalDeaths,
      beds_broken: this._normalizeStatNumber(stats.beds_broken_bedwars),
      winstreak: this._normalizeStatNumber(stats.winstreak),
      wins,
      losses,
      wlr: wins / Math.max(1, losses),
    };
  }

  /**
   * 创建战绩不可用结果，并将明确未找到的玩家资料归为 Nick。
   */
  _createUnavailableStats(playerName, failureReason) {
    if (
      this._isKnownNick(playerName) ||
      this._isPlayerDataMissingFailure(failureReason)
    ) {
      return { isNicked: true, unavailable: false, failureReason: "nicked" };
    }

    return {
      isNicked: false,
      unavailable: true,
      failureReason,
    };
  }

  /**
   * 判断战绩查询是否只遇到明确的玩家资料不存在响应。
   */
  _isPlayerDataMissingFailure(failureReason) {
    const providerFailures = String(failureReason || "")
      .split("|")
      .map((failure) => failure.slice(failure.indexOf(":") + 1));
    const unavailableProviders = new Set(["not_configured"]);
    const reportedReasons = providerFailures.filter(
      (reason) => !unavailableProviders.has(reason)
    );

    return (
      reportedReasons.length > 0 &&
      reportedReasons.every((reason) =>
        this._isPlayerNotFoundFailureReason(reason)
      )
    ); // 未配置的数据源不参与判断，任何真实请求故障都不能误判成 Nick
  }

  /**
   * 识别数据源明确返回的玩家资料不存在原因。
   */
  _isPlayerNotFoundFailureReason(failureReason) {
    const normalizedReason = String(failureReason || "")
      .trim()
      .toLowerCase()
      .replaceAll(/[_-]+/g, " ")
      .replace(/[.!?]+$/g, ""); // 去掉接口错误信息末尾标点，保持未找到原因稳定匹配

    return (
      normalizedReason === "http 404" ||
      normalizedReason === "player not found" ||
      normalizedReason === "player does not exist" ||
      normalizedReason === "player data not found" ||
      normalizedReason === "no player data" ||
      normalizedReason === "user not found" ||
      normalizedReason === "uuid not found"
    ); // 只匹配明确的未找到语义，不吞掉 API Key、限流或服务器错误
  }

  /**
   * 通过 Urchin API 查询玩家标签，未配置 Key 或请求失败时静默返回空结果。
   * @param {string} playerName 玩家名称
   * @returns {Promise<Array<object> | null>} 标签列表；无法查询时返回 null
   */
  async getPlayerTags(playerName) {
    const apiKey = this.api.config.get("main.urchinApiKey"); // 读取独立的 Urchin API Key
    if (!apiKey || typeof apiKey !== "string" || apiKey.trim() === "") {
      return null; // 未配置 Key 时不影响原有自动战绩流程
    }

    const normalizedName = String(playerName || "").trim();
    if (!normalizedName) return null;

    const cachedTags = this.cache.getUrchinTags(normalizedName);
    if (cachedTags !== null) return cachedTags;

    const requestEpoch = this.urchinTagRequestEpoch;
    const requestKey = `${requestEpoch}:${normalizedName.toLowerCase()}`; // Key 变更后同名请求进入新代次
    const pendingRequest = this.pendingUrchinTagRequests.get(requestKey);
    if (pendingRequest) return pendingRequest;

    const request = this._fetchPlayerTags(normalizedName, apiKey.trim(), requestEpoch)
      .finally(() => {
        if (this.pendingUrchinTagRequests.get(requestKey) === request) {
          this.pendingUrchinTagRequests.delete(requestKey); // 查询结束后允许缓存过期时重新请求
        }
      });
    this.pendingUrchinTagRequests.set(requestKey, request);
    return request;
  }

  /**
   * 请求 Urchin 玩家标签，仅缓存有效响应并丢弃旧 Key 请求的迟到结果。
   */
  async _fetchPlayerTags(playerName, apiKey, requestEpoch) {
    try {
      const { response, data } = await this._fetchJsonWithTimeout(
        `${URCHIN_API_BASE_URL}/v3/player/tags?player=${encodeURIComponent(
          playerName
        )}`,
        {
          headers: { "X-API-Key": apiKey.trim() }, // 按 Urchin v3 接口要求传递鉴权头
        },
        3000
      );

      if (response.status === 404) {
        return []; // 未找到玩家或标签时按无标签处理
      }

      if (!response.ok) {
        console.error(
          `[BWU URCHIN API] Failed to fetch tags for ${playerName}: HTTP ${response.status}`
        );
        return null;
      }

      const tags = Array.isArray(data?.tags) ? data.tags : [];
      if (
        Array.isArray(data?.tags) &&
        requestEpoch === this.urchinTagRequestEpoch
      ) {
        this.cache.setUrchinTags(playerName, tags); // 成功的有标签或空标签响应统一缓存十分钟
      }
      return tags;
    } catch (error) {
      const reason = this._isTimeoutError(error)
        ? "request timed out"
        : error.message;
      console.error(
        `[BWU URCHIN API] Failed to fetch tags for ${playerName}: ${reason}`
      );
      return null;
    }
  }

  /**
   * 更换 Urchin API Key 后清理标签缓存并隔离尚未完成的旧请求。
   */
  resetUrchinTagProviderState() {
    this.urchinTagRequestEpoch++; // 旧请求完成后不得把旧凭证结果写入新缓存
    this.pendingUrchinTagRequests.clear();
    this.cache.clearUrchinTags();
  }

  /**
   * 清空尚未开始的 Ping 请求，并让等待方立即按无 Ping 继续渲染。
   */
  _clearQueuedPingRequests() {
    const queuedRequests = this.pingRequestQueue.splice(0);
    for (const queued of queuedRequests) {
      queued.resolve(null); // 生命周期切换时不再等待队列中的可选 Ping
    }
  }

  /**
   * 将 Aurora Ping 查询加入独立并发队列。
   */
  _enqueuePingRequest(task, signal = null) {
    return new Promise((resolve, reject) => {
      this.pingRequestQueue.push({ task, resolve, reject, signal }); // Ping 队列不占用玩家战绩的并发额度
      this._drainPingRequestQueue();
    });
  }

  /**
   * 按固定并发数消费 Ping 队列，接口变慢时优先保证战绩查询吞吐。
   */
  _drainPingRequestQueue() {
    while (
      this.activePingRequests < MAX_CONCURRENT_PING_REQUESTS &&
      this.pingRequestQueue.length > 0
    ) {
      const queued = this.pingRequestQueue.shift();
      if (queued.signal?.aborted) {
        queued.resolve(null); // 已失效的 Tab 查询无需再占用 Ping 网络槽位
        continue;
      }

      this.activePingRequests++;
      Promise.resolve()
        .then(queued.task)
        .then(queued.resolve, queued.reject)
        .finally(() => {
          this.activePingRequests = Math.max(0, this.activePingRequests - 1);
          this._drainPingRequestQueue(); // 当前请求结束后立即放行下一名玩家
        });
    }
  }

  /**
   * 真正获得 Ping 并发槽位后检查取消状态并执行查询。
   */
  async _requestPlayerPing(uuid, apiKey, signal = null) {
    if (signal?.aborted) {
      return null;
    }

    return this._fetchPlayerPing(uuid, apiKey, signal);
  }

  /**
   * Aurora Ping Key 变更后清理进行中请求引用与旧缓存。
   */
  resetPingProviderState() {
    for (const controller of this.pingRequestControllers.values()) {
      controller.abort(); // 更换 Key 后禁止旧 Key 的响应覆盖新状态
    }
    this.pingRequestControllers.clear();
    this._clearQueuedPingRequests(); // 更换 Key 后丢弃尚未使用旧 Key 发出的排队请求
    this.pendingPingRequests.clear(); // 旧请求可以自然完成，但新 Key 不再复用旧 Promise
    this.cache.clearPing();
  }

  /**
   * 查询 Aurora Ping，并合并同一 UUID 的并发请求。
   */
  async getPlayerPing(uuid) {
    const normalizedUuid = this._normalizeUuid(uuid);
    if (!normalizedUuid) return null;

    const cached = this.cache.getPing(normalizedUuid);
    if (cached !== null) return cached;

    const rawApiKey = this.api.config.get("main.auroraApiKey");
    const apiKey =
      typeof rawApiKey === "string" ? rawApiKey.trim() : "";
    if (!apiKey || apiKey === "YOUR_AURORA_API_KEY_HERE") return null;

    const pendingRequest = this.pendingPingRequests.get(normalizedUuid);
    if (pendingRequest) return pendingRequest;

    const requestController = new AbortController();
    this.pingRequestControllers.set(normalizedUuid, requestController); // 当前 UUID 的 Ping 共享同一取消控制器
    const request = this._enqueuePingRequest(
      () =>
        this._requestPlayerPing(
          normalizedUuid,
          apiKey,
          requestController.signal
        ),
      requestController.signal
    )
      .finally(() => {
        if (this.pendingPingRequests.get(normalizedUuid) === request) {
          this.pendingPingRequests.delete(normalizedUuid); // Ping 完成后允许后续刷新重新查询
        }
        if (
          this.pingRequestControllers.get(normalizedUuid) === requestController
        ) {
          this.pingRequestControllers.delete(normalizedUuid); // Ping 完成后释放控制器引用
        }
      });
    this.pendingPingRequests.set(normalizedUuid, request);
    return request;
  }

  /**
   * 查询 Aurora Ping，瞬时失败最多尝试三次且不会暂停后续玩家查询。
   */
  async _fetchPlayerPing(uuid, apiKey, signal = null) {
    try {
      const { response, data, attempts } = await this._fetchJsonWithRetry(
        `https://bordic.xyz/api/v2/resources/ping?origin=true&key=${encodeURIComponent(
          apiKey
        )}&uuid=${encodeURIComponent(uuid)}`, // 对查询参数编码，避免特殊字符破坏 Aurora 请求
        { signal }, // 新局、切图或更换 Key 时中止旧 Ping 请求
        {
          timeoutMs: AURORA_PING_TIMEOUT_MS,
          maxAttempts: AURORA_PING_MAX_ATTEMPTS, // 当前 Ping 查询最多实际请求三次
          retryDelayMs: AURORA_PING_RETRY_DELAY_MS,
          shouldRetryResponse: (retryResponse, retryData) =>
            retryResponse.status === 408 ||
            retryResponse.status === 425 ||
            retryResponse.status >= 500 ||
            (retryResponse.ok && retryData?.success === false), // 瞬时服务错误和业务错误重试，404/鉴权/限流直接结束
        }
      );

      if (!response.ok) {
        if (response.status === 404) {
          return null; // 单个玩家没有 Aurora Ping 样本属于正常结果，不输出错误
        }
        console.error(
          `[BWU AURORA PING API] Failed to fetch ping for ${uuid} after ${attempts} attempt${attempts === 1 ? "" : "s"}: HTTP ${response.status}`
        ); // 最终失败只记录一次，不设置全局冷却或跳过后续玩家
        return null;
      }

      if (!data?.success) {
        const failureReason =
          data?.cause || data?.error || "invalid_ping_response";
        console.error(
          `[BWU AURORA PING API] Failed to fetch ping for ${uuid} after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${failureReason}`
        ); // Aurora 返回业务失败时同样不禁用后续查询
        return null;
      }

      if (!Array.isArray(data.data) || data.data.length === 0) return null;

      const rawAverage = Number(data.data[0].avg);
      if (!Number.isFinite(rawAverage)) return null;

      const avgPing = Math.round(rawAverage);
      this.cache.setPing(uuid, avgPing);
      return avgPing;
    } catch (error) {
      if (signal?.aborted || this._isCancellationError(error)) {
        return null; // 生命周期切换导致的主动取消不计入 Ping 接口故障
      }
      const failureReason = this._isTimeoutError(error)
        ? "timeout"
        : "api_error";
      const reason = failureReason === "timeout" ? "request timed out" : error.message;
      const attempts = error?.attempts || AURORA_PING_MAX_ATTEMPTS;
      console.error(
        `[BWU AURORA PING API] Failed to fetch ping for ${uuid} after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${reason}`
      ); // 超时重试结束后仅返回无 Ping，不影响后续玩家继续查询
      return null;
    }
  }

  async getNameHistory(playerName) {
    try {
      const response = await fetch(
        `https://laby.net/api/v3/search/profiles/${playerName}`
      );

      if (!response.ok) return null;

      const data = await response.json();
      if (
        !data.users ||
        !Array.isArray(data.users) ||
        data.users.length === 0
      ) {
        return null;
      }

      const user = data.users[0];
      if (!user.history || !Array.isArray(user.history)) {
        return null;
      }

      return {
        currentName: user.name,
        uuid: user.uuid,
        history: user.history.map((entry) => ({
          name: entry.name,
          changedAt: entry.changed_at,
          accurate: entry.accurate,
          lastSeenAt: entry.last_seen_at,
        })),
      };
    } catch (error) {
      console.error(
        `[BWU LABY API] Failed to fetch name history for ${playerName}: ${error.message}`
      );
      return null;
    }
  }
}

module.exports = ApiService;
