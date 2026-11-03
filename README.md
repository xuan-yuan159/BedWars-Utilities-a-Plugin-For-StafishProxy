# BedWars Utilities（Starfish Proxy 插件）

一个用于 BedWars 的实用插件，提供自动查分与大厅辅助能力，减少手动操作。

## 项目来源

本项目基于以下仓库开发：

- [Grillekkj/BedWars-Utilities-a-Plugin-For-StafishProxy](https://github.com/Grillekkj/BedWars-Utilities-a-Plugin-For-StafishProxy)
- [UrchinGG/Starfish-Proxy](https://github.com/UrchinGG/Starfish-Proxy)

## 本项目主要改动

1. **`/bwu` 相关界面与提示汉化**  
   对 `bwu` 相关交互界面和提示信息进行了中文化处理。

2. **`autowho` 显示优化**  
   基于设定阈值（默认 `1 FKDR / 200 Star`）进行提示，在计算后的队伍数据后追加显示 `[追加信息]`。

3. **`denick` 交互优化**  
   点击 `denick` 警告时，会自动将相关信息粘贴到聊天输入栏，方便快速处理。

4. **增加自动更新配置项**  
   新增自动更新开关，可按需关闭自动更新功能。

5. **AutiCheat功能增加**
   允许检测玩家手持物品，当检测玩家切换invs，ob or pearl时，发送警报

6. **autofind功能优化**
   允许设置玩家星数阈值

## 功能概览

- 自动显示玩家核心数据：星数、FKDR、破床数、连胜等
- 赛前大厅发言自动查分
- 被提及时自动查分
- 自动执行 `/who` 并进行队伍威胁排序
- 按 FKDR 阈值自动重排队（Auto Requeue）
- 通过缓存降低 API 请求频率

## 快速开始

### 1. 安装插件

将以下内容放入 Starfish 的 `plugins` 目录：

- `bw-utilities-core-x-x-x.js`
- `bw-utilities-src` 文件夹

### 2. 配置玩家战绩 API

默认使用 `NetherAPI -> Hypixel Official API`：优先查询 NetherAPI，失败或超时后自动切换 Hypixel 官方 API。要启用完整主备链路，应分别配置两套接口的 Key；只配置其中一套时仍可使用对应的单源模式：

每个玩家在当前战绩源遇到可重试故障时最多实际请求三次，仍失败后才切换备用源。接口失败不会再触发 15 秒冷却或临时禁用，后续玩家仍会按配置继续查询。

```text
/bwu setnether <NetherAPI Key>
/bwu sethypixel <Hypixel API Key>
```

可在插件配置的 `API - 玩家战绩` 中切换查询顺序或强制使用单一接口。开局 `/who` 与手动 `rerank` 会先显示战绩，再通过带 `origin=true` 的 Aurora 接口异步查询 Ping；查询成功后补到 Tab，失败或没有样本时不显示 Ping 字段：

```text
/bwu setaurora <Aurora API Key>
```

Hypixel 官方 API 的成功战绩缓存 1 小时，NetherAPI 结果继续使用 `performance.cacheTTL`；成功 Ping 按 `performance.pingCacheTTL` 缓存（默认 60 秒），Urchin 标签和有效的无标签响应缓存 10 分钟。手动 `rerank` 会复用这些 TTL 内的成功结果，避免重复批量请求。

修改 API Key 不会清空已有缓存，也不会取消正在进行的查询；缓存过期后的新请求使用最新配置的 Key。

### 3. 验证是否生效

- 输入 `/bwu` 查看命令列表
- 进入大厅后观察是否出现自动查分信息

### 4. 可选：启用严格 Tab 表格

严格 Tab 表格使用本地资源包，不会向客户端发送服务器资源包请求。

1. 在游戏中执行 `/bwu tabtable pack`，查看 `BWU-TabTable-1.8.9.zip` 的实际路径。
2. 将该 ZIP 覆盖复制到 `%APPDATA%\.minecraft\resourcepacks`；若此前复制过同名文件，必须替换旧文件，再在 Minecraft 的“资源包”界面启用它。
3. 执行 `/bwu tabtable ready` 确认已启用资源包，再执行 `/bwu tabtable on` 开启严格表格。

Minecraft 无法让代理可靠检测本地资源包是否启用；若手动关闭该资源包，请执行 `/bwu tabtable unready`，避免 Tab 行出现不可见填充字符。

## 常用命令

```text
/bwu
/bwu stats
/bwu setthreshold <value>
/bwu find
```

- `/bwu`：查看全部命令与当前可用选项
- `/bwu stats`：查询玩家数据
- `/bwu setthreshold <value>`：设置自动重排队阈值
- `/bwu find`：自动寻找 Lobby 1 组队

## 命令说明（全部）

以下命令均使用 `/bwu` 前缀。

### 基础与配置

- `/bwu`  
  查看可用子命令列表。

- `/bwu setaurora <apikey>`  
  设置仅供 Ping 查询使用的 Aurora API Key。

- `/bwu sethypixel <apikey>`  
  设置 Hypixel 官方 API Key，用作玩家战绩主源或备用源。

- `/bwu setnether <apikey>`  
  设置 NetherAPI Key；默认作为玩家战绩首选源，失败或超时后自动使用 Hypixel 官方 API。

- `/bwu setthreshold <threshold>`  
  设置自动重排队 FKDR 阈值（需为 `>= 0` 的数字）。

- `/bwu ping`  
  显示当前 Ping。

- `/bwu clearstats`  
  清空当前已显示/管理的战绩数据。

- `/bwu rerank`  
  强制重新触发 `/who`，刷新队伍威胁排行与 Tab 战绩。

- `/bwu setinparty <true|false>`  
  手动设置 `inParty` 状态（调试命令）。

- 自动更新说明  
  自动更新为配置项 `updater.checkOnStartup`，当前版本没有单独的 `/bwu` 开关命令。

### 查分与对局

- `/bwu stats <nickname>`  
  查询指定玩家战绩。

- `/bwu allstats [color] [sendTo]`  
  显示当前追踪到的全部玩家战绩。  
  `color` 可选：`red|blue|green|yellow|aqua|white|pink|gray`  
  `sendTo` 可选：`private|team|party`（默认 `private`）

- `/bwu gamestats`  
  显示当前对局实时统计。

- `/bwu playerstats <player>`  
  显示当前对局指定玩家实时统计。

- `/bwu gametab [setting] [value]`  
  配置 Tab 对局统计显示。  
  `setting` 可选：`on|off|kills|deaths|fk|bb|delay`  
  当 `setting=delay` 时，`value` 必须在 `5-10`（秒）。  
  不带参数时显示当前配置。

- `/bwu tabtable <on|off|pack|ready|unready|status>`  
  管理 Proxhy 风格严格 Tab 表格及其本地资源包确认状态。

### 组队招募（Find）

- `/bwu find <mode> <playersToFind> <fkdrThreshold> <starsThreshold> [positions...]`  
  自动招募队友。  
  `mode`：`2|3|4`  
  `playersToFind`：`1|2|3`，且必须小于 `mode`  
  `fkdrThreshold`：最低 FKDR  
  `starsThreshold`：最低 BedWars 星数  
  `positions`：可选招募附加信息；多个参数会合并为空格分隔的一条固定信息（如 `rush def`）

- `/bwu find stop`  
  停止自动招募。

### 队列消息（Queue Dodge）

- `/bwu setqdmsg <slot> <message...>`  
  保存队列消息到槽位 `1-5`。  
  省略 `message` 时会清空该槽位。

- `/bwu listqdmsg`  
  查看所有队列消息槽位。

- `/bwu qdmsg <slot>`  
  发送指定槽位消息（发送到 `/ac`）。

### Sniped 消息

- `/bwu setsniped <slot> <message...>`  
  保存 sniped 消息到槽位 `1-5`。  
  省略 `message` 时会清空该槽位。

- `/bwu listsniped`  
  查看所有 sniped 消息槽位。

- `/bwu sniped <slot> [ac]`  
  发送指定 sniped 消息。  
  默认走 `/shout`（带冷却排队）；传 `ac` 则走 `/ac`。

### 宏命令

- `/bwu setmacro <name> <content...>`  
  新建/覆盖宏。

- `/bwu delmacro <name>`  
  删除宏。

- `/bwu macros`  
  查看所有宏。

- `/bwu m <name>`  
  执行宏。

### 名称历史

- `/bwu mcnames <ign>`  
  查询玩家历史名称（含当前名称与 UUID）。

## 使用建议

- 先完成 API Key 配置，再使用自动查分功能
- 阈值可从较高值开始，按实战体验逐步调整
