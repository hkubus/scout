const api = globalThis.browser ?? globalThis.chrome;
const form = document.getElementById("form");
const serverUrl = document.getElementById("serverUrl");
const apiToken = document.getElementById("apiToken");
const parcelSize = document.getElementById("parcelSize");
const result = document.getElementById("result");

api.storage.local.get(["serverUrl", "apiToken", "parcelSize"]).then((stored) => {
  serverUrl.value = stored.serverUrl || "";
  apiToken.value = stored.apiToken || "";
  parcelSize.value = stored.parcelSize || "";
});
parcelSize.addEventListener("change", () => { void api.storage.local.set({ parcelSize: parcelSize.value }); });

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  let origin;
  try {
    const url = new URL(serverUrl.value.trim());
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    origin = url.origin;
  } catch {
    result.textContent = "Enter the address you open Scout at, e.g. https://scout.example.com.";
    return;
  }
  // The browser asks once for access to the Scout server; the marketplaces
  // were granted at install. Chromium MV3 allows the request because the
  // manifest lists http://*/* and https://*/* as optional host permissions.
  const granted = await api.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) {
    result.textContent = "The browser needs permission to reach your Scout server. Accept the permission prompt and save again.";
    return;
  }
  await api.storage.local.set({ serverUrl: origin, apiToken: apiToken.value.trim(), parcelSize: parcelSize.value });
  result.textContent = "Testing…";
  const reply = await api.runtime.sendMessage({ type: "flips" });
  result.textContent = reply?.ok
    ? `Connected. ${reply.result.flips.filter((flip) => !flip.soldOn).length} unsold flips.`
    : `Saved, but Scout said: ${reply?.error || "no answer"}`;
});
