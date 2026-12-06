/* global Zotero, Services, Components, ChromeUtils, IOUtils, PathUtils, fetch, TextDecoder,
   setTimeout, clearTimeout, setInterval, clearInterval, APP_SHUTDOWN, ADDON_UNINSTALL */

var chromeHandle = null;

function install() {}

async function startup({ id, version, rootURI }, reason) {
  await Zotero.initializationPromise;

  const aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"].getService(
    Components.interfaces.amIAddonManagerStartup
  );
  const manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [["content", "think-like-author", rootURI + "content/"]]);

  // Names the plugin script uses that are globals of this bootstrap sandbox
  const ctx = {
    Zotero,
    Services,
    Components,
    ChromeUtils,
    IOUtils,
    PathUtils,
    fetch,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    pluginID: id,
    pluginVersion: version,
  };
  Services.scriptloader.loadSubScriptWithOptions(rootURI + "content/plugin.js", {
    target: ctx,
    ignoreCache: true,
  });

  await Zotero.ThinkLikeAuthor.startup({ id, version, rootURI });
}

async function onMainWindowLoad({ window }) {
  await Zotero.ThinkLikeAuthor?.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }) {
  await Zotero.ThinkLikeAuthor?.onMainWindowUnload(window);
}

async function shutdown({ id, version, rootURI }, reason) {
  if (Zotero.ThinkLikeAuthor) {
    try {
      await Zotero.ThinkLikeAuthor.shutdown({ appShutdown: reason === APP_SHUTDOWN });
    } catch (e) {
      Zotero.logError(e);
    }
  }
  if (reason === APP_SHUTDOWN) return;

  delete Zotero.ThinkLikeAuthor;
  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

function uninstall(data, reason) {
  if (reason !== ADDON_UNINSTALL) return;
  const prefix = "extensions.zotero.think-like-author.";
  for (const key of ["bridgeUrl", "backend", "bridgeScript", "nodePath"]) {
    const full = prefix + key;
    if (Services.prefs.prefHasUserValue(full)) {
      Services.prefs.clearUserPref(full);
    }
  }
}
