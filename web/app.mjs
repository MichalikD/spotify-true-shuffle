import { LocalizedError, setLanguage, t } from "./i18n.mjs?v=6";
import { controls, resolveSettings, settingsFromLegacy, shuffleUris, templates } from "./engine.mjs?v=11";
import {
  api, callbackUrl, completeSignIn, loadTracks, LoginRequired, playlistId,
  signIn, SpotifyError, storage, writeCache
} from "./spotify.mjs?v=7";

const ui = Object.fromEntries(
  ["language", "setup", "ready", "callback-url", "client-id", "login", "shuffle", "playlist",
    "source-copy-help", "open-source", "shuffle-in-place",
    "mode", "template-settings", "template-controls", "template-reset", "legacy-settings",
    "presets", "preset-links", "preset-form", "preset-name", "preset-autostart",
    "preset-result", "preset-url", "destination", "destination-playlist", "cache-link", "logout", "status"]
    .map(id => [id, document.getElementById(id)])
);
const launch = new URL(location.href);
const presetId = launch.searchParams.get("preset");
const authReturn = launch.searchParams.has("code") || launch.searchParams.has("error");
const pendingKey = "spotify-true-shuffle-web:pending-shuffle";
const presetKey = "presets";
const tuningKey = "custom-tuning";
let activeLegacy = null;
let busy = false;
let statusMessage;

function setStatus(key, ...values) {
  statusMessage = { key, values };
  ui.status.textContent = t(key, ...values);
}

function applyLanguage(language) {
  setLanguage(language);
  document.documentElement.lang = language;
  ui.language.value = language;
  for (const element of document.querySelectorAll("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const element of document.querySelectorAll("[data-i18n-placeholder]")) {
    element.placeholder = t(element.dataset.i18nPlaceholder);
  }
  const selectedMode = ui.mode.value;
  ui.mode.replaceChildren(...Object.entries(templates).map(([id, { label }]) =>
    new Option(label, id)));
  if (selectedMode) ui.mode.value = selectedMode;
  renderPresetLinks();
  if (statusMessage) ui.status.textContent = t(statusMessage.key, ...statusMessage.values);
}

ui.language.addEventListener("change", () => {
  const language = ui.language.value;
  storage.set("language", language);
  applyLanguage(language);
});

function templateMode(mode) {
  if (mode === "custom") return "balanced";
  return Object.hasOwn(templates, mode) ? mode : null;
}

function currentSettings() {
  return Object.fromEntries(Array.from(
    ui["template-controls"].querySelectorAll("input"),
    input => [input.name, input.valueAsNumber]
  ));
}

function useSharedSettings() {
  activeLegacy = null;
  ui["legacy-settings"].hidden = true;
}

function renderTemplateControls(settings) {
  const values = resolveSettings(ui.mode.value, settings);
  const container = ui["template-controls"];
  container.replaceChildren();
  for (const [key, control] of Object.entries(controls)) {
    const id = "template-" + key;
    const label = document.createElement("label");
    label.htmlFor = id;
    const title = document.createElement("span");
    title.dataset.i18n = control.label;
    title.textContent = t(control.label);
    const value = document.createElement("span");
    label.append(title, value);
    const input = document.createElement("input");
    input.type = "range";
    input.id = id;
    input.name = key;
    input.min = 0;
    input.max = 10;
    input.value = values[key];
    value.textContent = ` (${input.value}/10)`;
    input.addEventListener("input", () => {
      useSharedSettings();
      value.textContent = ` (${input.value}/10)`;
    });
    const hint = document.createElement("small");
    hint.id = id + "-hint";
    hint.dataset.i18n = control.hint;
    hint.textContent = t(control.hint);
    input.setAttribute("aria-describedby", hint.id);
    container.append(label, input, hint);
  }
}

function resetTemplateControls() {
  useSharedSettings();
  renderTemplateControls();
}

ui.mode.addEventListener("change", resetTemplateControls);
ui["template-reset"].addEventListener("click", resetTemplateControls);

function showConnection() {
  const connected = Boolean(storage.get("tokens"));
  ui.setup.hidden = connected;
  ui.ready.hidden = !connected;
}

function setBusy(value) {
  busy = value;
  for (const control of document.querySelectorAll("button, input, select")) control.disabled = value;
}

function report(error) {
  if (error instanceof LocalizedError) setStatus(error.key, ...error.values);
  else setStatus("failed");
  if (error instanceof LoginRequired || error.cause instanceof LoginRequired) showConnection();
}

function showCache(cacheId) {
  ui["cache-link"].href = "https://open.spotify.com/playlist/" + cacheId;
  ui["cache-link"].hidden = false;
}

async function getCacheSettings() {
  const profile = await api("me");
  const accountId = profile?.account_id ?? profile?.id;
  if (!accountId) throw new LocalizedError("unknownAccount");

  return { profile, cacheKey: "cache:" + accountId };
}

ui.playlist.addEventListener("input", () => {
  if (ui["source-copy-help"].hidden) return;
  ui["source-copy-help"].hidden = true;
  if (["sourceDenied", "sourceUnavailable"].includes(statusMessage?.key)) {
    statusMessage = undefined;
    ui.status.textContent = "";
  }
});

async function readPlaybackPlaylist(id, fields) {
  try {
    return await api("playlists/" + id + "?fields=" + fields);
  } catch (error) {
    if (error instanceof SpotifyError && error.status === 404) {
      throw new LocalizedError("inPlaceUnavailable");
    }
    throw error;
  }
}

async function shuffle(inPlace) {
  const sourceInput = playlistId(ui.playlist.value);
  if (!inPlace && !sourceInput) throw new LocalizedError("invalidSource");

  const { profile, cacheKey } = await getCacheSettings();
  let cacheId = storage.get(cacheKey);
  let playbackPlaylist;
  if (inPlace) {
    if (!cacheId) throw new LocalizedError("missingInPlaceDestination");
    showCache(cacheId);
    playbackPlaylist = await readPlaybackPlaylist(cacheId, "name,owner(id),snapshot_id");
    if (!profile.id || playbackPlaylist?.owner?.id !== profile.id) {
      throw new LocalizedError("notYourDestination");
    }
  } else if (cacheId === sourceInput) {
    throw new LocalizedError("sameAsDestination");
  }

  const sourceId = inPlace ? cacheId : sourceInput;
  setStatus("loadingPlaylist");
  let tracks;
  try {
    tracks = await loadTracks(sourceId, { requireAllTracks: inPlace });
  } catch (error) {
    if (!(error instanceof SpotifyError)) throw error;
    if (inPlace && error.status === 404) throw new LocalizedError("inPlaceUnavailable");
    if (!inPlace && [403, 404].includes(error.status)) {
      ui["open-source"].href = "https://open.spotify.com/playlist/" + sourceId;
      ui["source-copy-help"].hidden = false;
      throw new LocalizedError(error.status === 404 ? "sourceUnavailable" : "sourceDenied");
    }
    throw error;
  }
  if (!tracks.length) throw new LocalizedError(inPlace ? "inPlaceEmpty" : "emptyPlaylist");
  if (inPlace && !window.confirm(t("confirmShuffleInPlace", playbackPlaylist.name || cacheId))) {
    setStatus("shuffleCancelled");
    return;
  }
  if (!inPlace) storage.set("source", sourceId);
  storage.set("mode", ui.mode.value);
  const shuffled = await shuffleUris(tracks, currentSettings(), activeLegacy);

  const snapshot = playbackPlaylist?.snapshot_id;
  if (snapshot) {
    const current = await readPlaybackPlaylist(cacheId, "snapshot_id");
    if (current?.snapshot_id !== snapshot) throw new LocalizedError("playlistChanged");
  }

  setStatus("writingPlaylist");
  if (!cacheId) {
    const created = await api("me/playlists", {
      method: "POST",
      body: { name: "True Shuffle – Web", public: false }
    });
    cacheId = playlistId(created?.id ?? "");
    if (!cacheId) throw new LocalizedError("invalidDestinationId");
    storage.set(cacheKey, cacheId);
  }

  showCache(cacheId);
  try {
    await writeCache(cacheId, shuffled);
  } catch (error) {
    if (error instanceof SpotifyError && error.status === 404) {
      throw new LocalizedError("destinationWriteUnavailable");
    }
    throw error;
  }
  try {
    await api("me/player/shuffle?state=false", { method: "PUT" });
    await api("me/player/play", {
      method: "PUT",
      body: { context_uri: "spotify:playlist:" + cacheId }
    });
  } catch (error) {
    if (error instanceof SpotifyError && error.status === 404) {
      throw new LocalizedError("noDevice");
    }
    throw error;
  }
  setStatus(shuffled.length === 1 ? "playedOne" : "playedMany", shuffled.length);
}

ui.login.addEventListener("submit", async event => {
  event.preventDefault();
  setBusy(true);
  try {
    const clientId = ui["client-id"].value.trim();
    storage.set("client-id", clientId);
    sessionStorage.setItem(pendingKey, JSON.stringify({
      source: playlistId(ui.playlist.value),
      mode: ui.mode.value,
      preset: ui["preset-name"].value.trim().toLowerCase(),
      settings: currentSettings(),
      legacy: activeLegacy
    }));
    await signIn(clientId);
  } catch (error) {
    report(error);
    setBusy(false);
  }
});

ui.destination.addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  try {
    const cacheId = playlistId(ui["destination-playlist"].value);
    if (!cacheId) throw new LocalizedError("invalidDestination");
    if (cacheId === playlistId(ui.playlist.value)) {
      throw new LocalizedError("samePlaylists");
    }
    const { profile, cacheKey } = await getCacheSettings();
    const playlist = await api("playlists/" + cacheId + "?fields=name,owner(id),public");
    if (!profile.id || playlist?.owner?.id !== profile.id) {
      throw new LocalizedError("notYourDestination");
    }
    storage.set(cacheKey, cacheId);
    showCache(cacheId);
    const canModifyPublic = storage.get("tokens")?.scope?.split(" ").includes("playlist-modify-public");
    setStatus(playlist.public === true && !canModifyPublic ? "destinationSavedReconnect" : "destinationSaved",
      playlist.name || cacheId);
  } catch (error) {
    report(error);
  } finally {
    setBusy(false);
  }
});

async function runShuffle(inPlace = false) {
  if (busy) return;
  setBusy(true);
  ui["source-copy-help"].hidden = true;
  ui["cache-link"].hidden = true;
  setStatus("checkingSpotify");
  try {
    if (navigator.locks) {
      await navigator.locks.request("spotify-true-shuffle-web", { ifAvailable: true }, lock => {
        if (!lock) throw new LocalizedError("shuffleBusy");
        return shuffle(inPlace);
      });
    } else {
      await shuffle(inPlace);
    }
  } catch (error) {
    report(error);
  } finally {
    setBusy(false);
  }
}

ui.shuffle.addEventListener("submit", event => {
  event.preventDefault();
  void runShuffle();
});

ui["shuffle-in-place"].addEventListener("click", () => void runShuffle(true));

function presetUrl(id) {
  const url = new URL(callbackUrl);
  url.searchParams.set("preset", id);
  return url;
}

function deletePreset(id) {
  if (busy) return;
  const presets = storage.get(presetKey) ?? {};
  if (!Object.hasOwn(presets, id)) {
    renderPresetLinks();
    return;
  }
  const { name } = presets[id];
  if (!window.confirm(t("confirmDelete", name))) return;

  delete presets[id];
  storage.set(presetKey, presets);
  if (ui["preset-url"].value === presetUrl(id).href) {
    ui["preset-url"].value = "";
    ui["preset-result"].hidden = true;
  }
  if (ui["preset-name"].value.trim().toLowerCase() === id) {
    ui["preset-name"].value = "";
    ui["preset-autostart"].checked = false;
  }
  renderPresetLinks();
  ui["preset-name"].focus();
  setStatus("presetDeleted", name);
}

function renderPresetLinks() {
  const links = ui["preset-links"];
  links.replaceChildren();
  for (const [id, preset] of Object.entries(storage.get(presetKey) ?? {})) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.href = presetUrl(id).href;
    link.textContent = preset.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = t("delete");
    remove.setAttribute("aria-label", t("deletePreset", preset.name));
    remove.addEventListener("click", () => deletePreset(id));
    item.append(link, remove);
    links.append(item);
  }
  links.hidden = !links.childElementCount;
}

ui["preset-form"].addEventListener("submit", event => {
  event.preventDefault();
  if (busy) return;
  const name = ui["preset-name"].value.trim();
  const id = name.toLowerCase();
  const source = playlistId(ui.playlist.value);
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
    setStatus("invalidPresetName");
    return;
  }
  if (!source) {
    setStatus("missingPresetPlaylist");
    return;
  }
  const preset = {
    name, source, mode: ui.mode.value,
    autostart: ui["preset-autostart"].checked,
    settings: currentSettings()
  };
  storage.set(presetKey, { ...storage.get(presetKey), [id]: preset });
  useSharedSettings();
  ui["preset-url"].value = presetUrl(id).href;
  ui["preset-result"].hidden = false;
  renderPresetLinks();
  setStatus("presetSaved");
});

ui.logout.addEventListener("click", () => {
  storage.remove("tokens");
  ui["destination-playlist"].value = "";
  ui["cache-link"].hidden = true;
  setStatus("disconnected");
  showConnection();
});

async function initialize() {
  ui["callback-url"].textContent = callbackUrl;
  const pending = authReturn ? JSON.parse(sessionStorage.getItem(pendingKey)) : null;
  if (authReturn) sessionStorage.removeItem(pendingKey);
  let signedIn = false;
  try {
    await completeSignIn();
    signedIn = authReturn && Boolean(storage.get("tokens"));
  } catch (error) {
    report(error);
  }

  const presets = storage.get(presetKey) ?? {};
  const selectedPresetId = presetId ?? pending?.preset;
  const preset = Object.hasOwn(presets, selectedPresetId) ? presets[selectedPresetId] : null;
  const directStart = presetId === null && launch.searchParams.get("autostart") === "1";
  const linkedPlaylist = playlistId(launch.searchParams.get("playlist") ?? "");
  const source = pending?.source ?? preset?.source ?? linkedPlaylist;
  const linkedMode = launch.searchParams.get("mode");
  const requestedMode = templateMode(linkedMode);
  const mode = templateMode(pending?.mode)
    ?? requestedMode
    ?? templateMode(preset?.mode)
    ?? templateMode(storage.get("mode"));
  ui.mode.value = mode ?? (directStart ? "balanced" : "random");

  const savedHistory = history.state?.playlist === source
    && (history.state.mode ?? "balanced") === ui.mode.value ? history.state : null;
  let saved = pending;
  if (!saved && linkedMode === "custom") {
    // Old mode=custom URLs without a preset used the last custom settings.
    const tuning = preset
      ? (templateMode(preset.mode) === "balanced" ? preset.tuning : undefined)
      : storage.get(tuningKey) ?? storage.get("balanced-tuning");
    saved = templateMode(preset?.mode) === "balanced" && preset.settings
      ? preset : { tuning };
  }
  saved ??= requestedMode && preset ? null : preset ?? savedHistory;
  if (saved) {
    activeLegacy = saved.settings ? saved.legacy ?? null : { mode: ui.mode.value, tuning: saved.tuning };
  }
  const settings = saved?.settings ?? (activeLegacy ? await settingsFromLegacy(activeLegacy) : undefined);
  renderTemplateControls(settings);
  ui["legacy-settings"].hidden = !activeLegacy;
  ui.playlist.value = source ?? (directStart ? "" : storage.get("source") ?? "");
  ui["client-id"].value = storage.get("client-id") ?? "";
  if (preset) {
    ui["preset-name"].value = preset.name;
    ui["preset-autostart"].checked = preset.autostart;
    ui["preset-url"].value = presetUrl(selectedPresetId).href;
    ui["preset-result"].hidden = false;
    ui.presets.open = true;
  }
  showConnection();

  if (signedIn && source) {
    setBusy(true);
    try {
      const { cacheKey } = await getCacheSettings();
      const target = storage.get(cacheKey);
      if (target) showCache(target);
      setStatus(target ? "signedIn" : "signedInNewPlaylist");
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  } else if (presetId && !preset) {
    setStatus("missingPreset");
  } else if (!authReturn && directStart && !linkedPlaylist) {
    setStatus("invalidDirectLink");
  } else if (!authReturn && (preset?.autostart || directStart) && source && storage.get("tokens")) {
    // Consume the launch URL so a reload cannot replace the playlist a second time.
    launch.searchParams.delete("preset");
    launch.searchParams.delete("autostart");
    launch.searchParams.set("playlist", source);
    launch.searchParams.set("mode", ui.mode.value);
    history.replaceState({
      playlist: source,
      mode: ui.mode.value,
      settings: currentSettings(),
      legacy: activeLegacy
    }, "", launch);
    await runShuffle();
  }
}

const savedLanguage = storage.get("language");
const browserLanguage = navigator.language?.split("-")[0].toLowerCase();
applyLanguage(savedLanguage === "de" || savedLanguage === "en" ? savedLanguage : browserLanguage === "de" ? "de" : "en");
await initialize();
