const fields = Object.fromEntries(Object.keys(defaults).map(key => [key, document.getElementById(key)]));
const form = document.querySelector("form");
const save = form.querySelector("button");
const status = form.querySelector("output");

async function showDiagnostics() {
  const panel = document.getElementById("diagnostics");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const info = await chrome.tabs.sendMessage(tab.id, { type: "status" });
    panel.textContent = [info.current, info.phase,
      "可用的始终允许按钮 " + info.available + " 个，匹配的内嵌卡片 " + info.matched + " 张"].join(" · ");
  } catch {
    panel.textContent = "未连接页面脚本，请打开 Gemini 对话并刷新网页";
  }
}

showDiagnostics();
setInterval(showDiagnostics, 1500);

chrome.storage.local.get(defaults).then(settings => {
  for (const [key, field] of Object.entries(fields)) {
    if (field.type === "checkbox") field.checked = settings[key];
    else field.value = settings[key];
  }
  save.disabled = false;
}).catch(() => {
  status.textContent = "无法读取设置";
});

form.addEventListener("input", () => {
  fields.model.setCustomValidity("");
  fields.app.setCustomValidity("");
  status.textContent = "";
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  const settings = Object.fromEntries(Object.entries(fields).map(([key, field]) => [
    key, field.type === "checkbox" ? field.checked : field.value.trim()
  ]));
  fields.model.setCustomValidity(settings.model ? "" : "请输入模型名称");
  fields.app.setCustomValidity(settings.autoAllow && !settings.app ? "请输入授权卡片显示的应用名" : "");
  if (!form.reportValidity()) return;
  save.disabled = true;
  try {
    await chrome.storage.local.set(settings);
    status.textContent = "已保存";
  } catch {
    status.textContent = "保存失败";
  } finally {
    save.disabled = false;
  }
});
