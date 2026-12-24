// Patcher need to be first, unless it wont work; lets bypass starfish :fire:
require("./bw-utilities-src/core/patcher");

const BedWarsUtilities = require("./bw-utilities-src/BedWarsUtilities");
const createConfigSchema = require("./bw-utilities-src/config/configSchema");
const { Localizer } = require("./bw-utilities-src/i18n/Localizer");

module.exports = function BedWarsUtilitiesPlugin(api) {
  process.on("uncaughtException", (err, _origin) => {
    console.error(`[BWU FATAL] UNHANDLED ERROR: ${err.stack}`);
  });

  api.metadata({
    name: "bwu",
    displayName: "BedWars Utilities",
    prefix: "§6BWU",
    version: "2.2.1", // 插件发布版本
    author: "Grille (silly_brazil)",
    description:
      "A versatile Bedwars plugin offering a variety of useful features to enhance gameplay.",
    dependencies: [{ name: "denicker", minVersion: "1.1.0" }],
    optionalDependencies: [{ name: "numdenicker", minVersion: "1.0.3" }],
  });

  const localizer = new Localizer(api, {
    defaultLocale: "zh-CN",
    fallbackLocale: "en-US",
  });

  api.t = (key, params, fallback) => localizer.t(key, params, fallback);
  api.tForLocale = (locale, key, params, fallback) =>
    localizer.tForLocale(locale, key, params, fallback);

  const startupLocale = localizer.getConfiguredLocale();
  const configSchema = createConfigSchema((key, params, fallback) =>
    localizer.tForLocale(startupLocale, key, params, fallback)
  );

  api.initializeConfig(configSchema);
  api.configSchema(configSchema);

  const bwu = new BedWarsUtilities(api);
  bwu.registerHandlers();

  return bwu;
};
