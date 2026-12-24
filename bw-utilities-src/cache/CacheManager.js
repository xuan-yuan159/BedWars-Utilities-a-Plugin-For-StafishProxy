const MAX_PLAYER_STATS_CACHE_ENTRIES = 512; // 长时间运行时最多保留五百一十二名玩家战绩
const MAX_PING_CACHE_ENTRIES = 512; // Ping 缓存限制与战绩缓存保持一致
const MAX_URCHIN_TAG_CACHE_ENTRIES = 512; // Urchin 标签缓存限制与其他远程数据缓存保持一致
const MAX_UUID_CACHE_ENTRIES = 1024; // UUID 体积较小，允许保留更多玩家映射
const PING_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // Ping 缓存固定为两小时
const URCHIN_TAG_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // Urchin 标签固定缓存两小时，降低重复请求

class CacheManager {
  /**
   * 初始化玩家战绩、Ping、Urchin 标签与 UUID 缓存。
   */
  constructor(api) {
    this.api = api;
    this.playerStatsCache = new Map();
    this.pingCache = new Map();
    this.urchinTagCache = new Map(); // 保存两小时有效的 Urchin 标签结果
    this.uuidCache = new Map();
  }

  /**
   * 读取尚未过期的玩家战绩，并及时移除过期项。
   */
  getPlayerStats(playerName) {
    const lowerCaseName = playerName.toLowerCase();
    const configuredCacheTtlMs =
      (this.api.config.get("performance.cacheTTL") || 300) * 1000;
    const cached = this.playerStatsCache.get(lowerCaseName);
    const cacheTtlMs = cached?.ttlMs || configuredCacheTtlMs; // Hypixel 官方结果可以携带更长的独立缓存时间

    if (cached && Date.now() - cached.timestamp < cacheTtlMs) {
      return cached.data;
    }
    if (cached) {
      this.playerStatsCache.delete(lowerCaseName); // 访问到过期战绩时立即释放内存
    }
    return null;
  }

  /**
   * 写入玩家战绩并限制缓存容量。
   */
  setPlayerStats(playerName, stats, ttlMs = null) {
    const lowerCaseName = playerName.toLowerCase();
    this._setBoundedCacheEntry(this.playerStatsCache, lowerCaseName, {
      data: stats,
      timestamp: Date.now(),
      ttlMs:
        Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
          ? Number(ttlMs)
          : null, // 未指定独立 TTL 时继续使用 performance.cacheTTL
    }, MAX_PLAYER_STATS_CACHE_ENTRIES); // 超过容量时移除最早写入的战绩
  }

  /**
   * 读取尚未过期的 Ping，并及时移除过期项。
   */
  getPing(uuid) {
    const uuidKey = String(uuid || "").replaceAll("-", "").trim().toLowerCase(); // 统一 UUID 格式，避免大小写或连字符拆分同一缓存
    if (!uuidKey) return null;
    const cached = this.pingCache.get(uuidKey);

    if (cached && Date.now() - cached.timestamp < PING_CACHE_TTL_MS) {
      return cached.data;
    }
    if (cached) {
      this.pingCache.delete(uuidKey); // 访问到过期 Ping 时立即释放内存
    }
    return null;
  }

  /**
   * 写入 Ping 并限制缓存容量。
   */
  setPing(uuid, ping) {
    const uuidKey = String(uuid || "").replaceAll("-", "").trim().toLowerCase(); // 写入时同样规范化，避免不同调用格式重复存储
    if (!uuidKey || !Number.isFinite(ping) || ping < 0) return;
    this._setBoundedCacheEntry(
      this.pingCache,
      uuidKey,
      { data: ping, timestamp: Date.now() },
      MAX_PING_CACHE_ENTRIES
    ); // 超过容量时移除最早写入的 Ping
  }

  /**
   * 读取尚未过期的 Urchin 标签，并及时移除过期项。
   */
  getUrchinTags(playerName) {
    const lowerCaseName = String(playerName || "").trim().toLowerCase();
    const cached = this.urchinTagCache.get(lowerCaseName);

    if (cached && Date.now() - cached.timestamp < URCHIN_TAG_CACHE_TTL_MS) {
      return cached.data;
    }
    if (cached) {
      this.urchinTagCache.delete(lowerCaseName); // 访问到过期标签时立即释放内存
    }
    return null;
  }

  /**
   * 写入成功获取的 Urchin 标签，并限制缓存容量。
   */
  setUrchinTags(playerName, tags) {
    const lowerCaseName = String(playerName || "").trim().toLowerCase();
    if (!lowerCaseName || !Array.isArray(tags)) return;
    const normalizedTags = tags.map((tag) => ({
      ...tag,
      type: tag?.type || tag?.tag_type, // 统一两套 Urchin 查询路径使用的标签类型字段
    }));

    this._setBoundedCacheEntry(
      this.urchinTagCache,
      lowerCaseName,
      { data: normalizedTags, timestamp: Date.now() },
      MAX_URCHIN_TAG_CACHE_ENTRIES
    ); // 包括空标签列表在内，只缓存有效接口响应
  }

  /**
   * 按玩家名读取 UUID 缓存。
   */
  getUuid(playerName) {
    return this.uuidCache.get(playerName.toLowerCase());
  }

  /**
   * 写入 UUID 并限制缓存容量。
   */
  setUuid(playerName, uuid) {
    this._setBoundedCacheEntry(
      this.uuidCache,
      playerName.toLowerCase(),
      uuid,
      MAX_UUID_CACHE_ENTRIES
    ); // UUID 缓存达到上限后移除最早映射
  }

  /**
   * 写入有容量上限的 Map，并优先淘汰最早插入的记录。
   */
  _setBoundedCacheEntry(cache, key, value, maxEntries) {
    if (cache.has(key)) {
      cache.delete(key); // 更新记录时同步刷新其淘汰顺序
    }
    cache.set(key, value);

    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey); // Map 保持插入顺序，可低成本淘汰最早记录
    }
  }
}

module.exports = CacheManager;
