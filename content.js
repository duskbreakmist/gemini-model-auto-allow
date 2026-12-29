(() => {
  "use strict";

  const pickerSelector = [
    'button[data-test-id="bard-mode-menu-button"]',
    '[aria-label^="Open mode picker" i]',
    'button[data-test-id="model-selector"]'
  ].join(", ");
  const menuSelector = '[role="menu"], [role="listbox"], gem-menu';
  const menuItemSelector = [
    '[role="menuitemradio"]', '[role="menuitem"]', '[role="option"]',
    'gem-menu-item', 'button'
  ].join(", ");
  const cardSelector = [
    'mcp-consent-card', 'tool-confirmation-card', 'remy-confirmation-card',
    'remy-confirmation-card-v2', 'confirmation-card',
    'chat-window [role="dialog"]', 'chat-window [role="alertdialog"]'
  ].join(", ");
  const chatSelector = 'chat-window, model-response, conversation-container, [id^="model-response-message-content"]';
  const buttonSelector = 'button, [role="button"]';
  const alwaysLabels = ["always allow", "始终允许", "一律允许", "總是允許", "一律允許"];
  const companionLabels = [
    "allow once", "allow for this chat", "don't allow", "do not allow", "deny", "cancel",
    "允许一次", "仅允许一次", "仅在此对话中允许", "不允许", "拒绝", "取消",
    "允許一次", "僅允許一次", "不允許", "拒絕"
  ];
  const effortLabels = {
    low: ["low", "低"],
    medium: ["medium", "中"],
    high: ["high", "高"],
    xhigh: ["xhigh", "x-high", "extra high", "超高", "极高", "極高"]
  };
  const ignoredContent = 'user-query, [contenteditable="true"], pre, code';
  const permissionHelp = 'a[href^="https://support.google.com/gemini?p=lm_task_permissions"]';
  const oneTimeLabels = ["allow once", "允许一次", "仅允许一次", "允許一次", "僅允許一次"];
  const denyLabels = ["don't allow", "do not allow", "deny", "不允许", "拒绝", "不允許", "拒絕"];
  const permissionLinkLabels = ["view permissions", "查看权限", "查看權限", "檢視權限"];

  let settings;
  let busy = false;
  let timer;
  let failedModel;
  let phase = "正在读取页面";
  let readySince = 0;
  let lastApprovalAt = 0;
  let lastUserAction = 0;
  const handledCards = new WeakSet();

  function normalize(value) {
    return (value || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  }

  function visible(element) {
    return element?.isConnected && element.getClientRects().length > 0 &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      getComputedStyle(element).visibility === "visible";
  }

  function clickable(element) {
    return visible(element) && !element.matches(":disabled") &&
      !element.closest('[aria-disabled="true"]') &&
      getComputedStyle(element).pointerEvents !== "none";
  }

  function visibleAll(root, selector) {
    return Array.from(root.querySelectorAll(selector)).filter(visible);
  }

  function labels(element) {
    const text = element.innerText || "";
    return [element.getAttribute("aria-label"), element.querySelector(".label")?.innerText,
      text.split("\n")[0], text]
      .map(value => normalize(value).replace(/(?:^|\s)(?:expand_more|arrow_drop_down|check|keyboard_arrow_down)$/, "").trim())
      .filter(Boolean);
  }

  function modelPicker() {
    for (const selector of ['[aria-label^="Open mode picker" i]', pickerSelector,
      'bard-mode-switcher :is(button, [role="button"])[aria-haspopup]']) {
      const pickers = visibleAll(document, selector);
      if (pickers.length === 1) return pickers[0];
    }
    return null;
  }

  function modelName(value, target) {
    return value === target || value.replace(/^gemini(?: [\d.]+)? /, "") === target;
  }

  function splitModel(value) {
    const cleaned = value.replace(/^(?:selected model|current model|model|当前模型|目前模型)\s*:\s*/, "");
    for (const [effort, names] of Object.entries(effortLabels)) {
      for (const name of names) {
        const formatted = cleaned.replace(/[()[\]，,·：:]/g, " ").replace(/\s+/g, " ").trim();
        if (formatted.endsWith(" " + name)) {
          return { name: formatted.slice(0, -name.length).trim(), effort };
        }
        if (/^[\u4e00-\u9fff]+$/.test(name) && formatted.endsWith(name)) {
          return { name: formatted.slice(0, -name.length).trim(), effort };
        }
      }
    }
    return { name: cleaned, effort: "" };
  }

  function modelMatches(element, target, effort = "") {
    const current = normalize(element.getAttribute("aria-label")).match(/^open mode picker,\s*currently\s+(.+)$/);
    const names = current ? [current[1]] : labels(element);
    if (!current && element.matches('[role="menuitemradio"], gem-menu-item, [data-mode-id], [role="option"], [role="menuitem"]')) {
      names.push(...element.innerText.split(/\r?\n/).map(normalize));
      names.push(normalize(element.querySelector(".sublabel")?.innerText));
      for (const name of [...names]) {
        names.push(name.replace(/^(?:selected )?(?:deeper analysis|everyday help|code & complex work)\s+/, ""));
      }
    }
    return names.some(label => {
      const parsed = splitModel(label);
      return (modelName(label, target) && !effort) ||
        (modelName(parsed.name, target) && (!effort || parsed.effort === effort));
    });
  }

  function optionUnlocked(element) {
    return clickable(element) &&
      !element.querySelector('[fonticon="lock"], [data-mat-icon-name="lock"], [data-icon="lock"]') &&
      !Array.from(element.querySelectorAll("mat-icon, gem-icon"))
        .some(icon => normalize(icon.textContent) === "lock");
  }

  function onlyMatching(items, accept) {
    const matches = items.filter(accept);
    return matches.length === 1 ? matches[0] : null;
  }

  function menus() {
    const candidates = visibleAll(document, menuSelector);
    return candidates.filter(menu => !candidates.some(other => other !== menu && menu.contains(other) &&
      !menu.hasAttribute("role")));
  }

  function popupMenu(trigger, previous) {
    const id = trigger.getAttribute("aria-controls") || trigger.getAttribute("aria-owns");
    const linked = id && document.getElementById(id);
    if (visible(linked)) return linked;
    if (trigger.getAttribute("aria-expanded") === "false") return null;
    return onlyMatching(menus(), menu => !previous.includes(menu));
  }

  async function waitFor(find, active, milliseconds = 3500) {
    const deadline = performance.now() + milliseconds;
    while (active() && performance.now() < deadline) {
      const result = find();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 65));
    }
    return null;
  }

  async function openMenu(trigger, active) {
    if (!active() || !clickable(trigger)) return null;
    const previous = menus();
    trigger.click();
    return waitFor(() => {
      const menu = popupMenu(trigger, previous);
      return menu && menuItems(menu).some(clickable) && menu;
    }, active);
  }

  function menuItems(menu) {
    return visibleAll(menu, menuItemSelector).filter(item => {
      const parent = item.parentElement?.closest(menuItemSelector);
      return !parent || !menu.contains(parent);
    });
  }

  function collapse(trigger, active) {
    if (active() && clickable(trigger) && trigger.getAttribute("aria-expanded") === "true") {
      trigger.click();
    }
  }

  async function selectModel(picker, target, effort, active) {
    const selected = () => {
      const current = modelPicker();
      return current && modelMatches(current, target, effort);
    };
    const findEffort = container => onlyMatching(menuItems(container), item =>
      !item.hasAttribute("data-mode-id") &&
      labels(item).some(label => effortLabels[effort]?.includes(label)));
    let trigger = picker;
    try {
      let menu = await openMenu(trigger, active);
      if (!menu) return false;
      let items = await waitFor(() => {
        const options = menuItems(menu);
        return options.some(item => modelMatches(item, target) && clickable(item)) && options;
      }, active);
      if (!items || !active()) return false;
      const combined = onlyMatching(items, item => modelMatches(item, target, effort));
      if (combined && optionUnlocked(combined)) {
        combined.click();
        return Boolean(await waitFor(selected, active));
      }

      const model = onlyMatching(items, item => modelMatches(item, target));
      if (!model || !optionUnlocked(model)) return false;
      if (!modelMatches(picker, target) && model.getAttribute("aria-checked") !== "true") {
        const previous = menus();
        model.click();
        const result = await waitFor(() => {
          const current = modelPicker();
          if (current && modelMatches(current, target)) return { current };
          const submenu = popupMenu(model, previous);
          const option = submenu && findEffort(submenu);
          return option && { option };
        }, active);
        if (!result) return false;
        if (result.option) {
          if (!optionUnlocked(result.option)) return false;
          result.option.click();
          return Boolean(await waitFor(selected, active));
        }
        trigger = result.current;
        // A closing menu can remain visible while Gemini updates the picker.
        await new Promise(resolve => setTimeout(resolve, 350));
        if (!active()) return false;
        trigger = modelPicker();
        if (!trigger || !modelMatches(trigger, target)) return false;
      }
      if (selected()) return true;

      if (!visible(menu)) {
        menu = await openMenu(trigger, active);
        if (!menu) return false;
      }
      items = menuItems(menu);
      let option = findEffort(menu);
      if (!option) {
        const thinking = onlyMatching(items, item => item.getAttribute("value") === "thinking_level" ||
          labels(item).some(label => ["thinking level", "reasoning effort", "思考级别", "思考等级", "思考層級"].includes(label)));
        if (!thinking || !optionUnlocked(thinking)) return false;
        const previous = menus();
        thinking.dispatchEvent(new MouseEvent("mouseenter"));
        option = await waitFor(() => {
          const submenu = popupMenu(thinking, previous);
          return (submenu && findEffort(submenu)) || findEffort(menu);
        }, active, 450);
        if (!option && active() && thinking.getAttribute("aria-expanded") !== "true") {
          thinking.click();
          option = await waitFor(() => {
            const submenu = popupMenu(thinking, previous);
            return (submenu && findEffort(submenu)) || findEffort(menu);
          }, active);
        }
      }
      if (!active() || !option || !optionUnlocked(option)) return false;
      option.click();
      return Boolean(await waitFor(selected, active));
    } finally {
      collapse(trigger || picker, active);
    }
  }

  function appMatches(card, app) {
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement;
      const owner = parent.closest(cardSelector);
      if ((!owner || owner === card || !card.contains(owner)) &&
          !parent.closest(buttonSelector + ", " + ignoredContent) && visible(parent) &&
          (normalize(parent.innerText) === app || normalize(walker.currentNode.nodeValue) === app)) return true;
    }
    return false;
  }

  function cardButtons(card) {
    return visibleAll(card, buttonSelector).filter(button => {
      const owner = button.closest(cardSelector);
      return (!owner || owner === card || !card.contains(owner)) && !button.closest(ignoredContent);
    });
  }

  function hasLabel(element, allowed) {
    return labels(element).some(label => allowed.includes(label));
  }

  function availableApprovalButtons() {
    return Array.from(document.querySelectorAll(buttonSelector)).filter(button =>
      hasLabel(button, alwaysLabels) &&
      button.closest(chatSelector) && !button.closest(ignoredContent) && clickable(button));
  }

  function findInlineApprovalCards(app, buttons = availableApprovalButtons()) {
    const cards = new Set();
    for (const button of buttons) {
      const chat = button.closest(chatSelector);
      for (let card = button.parentElement; card && card !== chat.parentElement; card = card.parentElement) {
        const text = card.innerText || "";
        if (text.length > 1800) break;
        const controls = cardButtons(card);
        if (onlyMatching(controls, control => hasLabel(control, alwaysLabels)) !== button) break;
        if (!onlyMatching(controls, control => hasLabel(control, oneTimeLabels)) ||
            !onlyMatching(controls, control => hasLabel(control, denyLabels))) continue;
        const cardText = normalize(text);
        if (!/要(?:允許|允许)\s*gemini\s*(?:使用|執行|执行)|(?:allow|let)\s+gemini\s+(?:to\s+)?(?:use|run)/i.test(cardText)) continue;
        const permissionLinks = visibleAll(card, 'a, [role="link"], button, [role="button"], span');
        if (!permissionLinks.some(control => hasLabel(control, permissionLinkLabels))) continue;
        if (button.closest(".markdown, markdown") &&
            (!card.querySelector(permissionHelp) || !card.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]'))) continue;
        if (appMatches(card, app)) {
          cards.add(card);
          break;
        }
      }
    }
    return [...cards];
  }

  async function approve(card, active, modelReady) {
    const controls = cardButtons(card);
    const direct = onlyMatching(controls, button => labels(button).some(label => alwaysLabels.includes(label)));
    if (direct && !direct.hasAttribute("aria-haspopup") &&
        controls.some(button => labels(button).some(label => companionLabels.includes(label)))) {
      if (!active() || !modelReady() || !clickable(direct)) return;
      handledCards.add(card);
      lastApprovalAt = Date.now();
      direct.click();
      return true;
    }

    const dropdown = onlyMatching(controls, button => button.matches(
      'confirmation-split-button button[aria-haspopup], button[aria-haspopup="menu"], [role="button"][aria-haspopup="menu"]'
    ));
    if (!dropdown || dropdown.getAttribute("aria-expanded") === "true" || !modelReady()) return;
    try {
      const menu = await openMenu(dropdown, active);
      if (!menu || !active() || !modelReady() || !visible(card)) return;
      const items = menuItems(menu);
      if (!items.some(item => labels(item).some(label => companionLabels.includes(label)))) return;
      const option = onlyMatching(items, item => labels(item).some(label => alwaysLabels.includes(label)));
      if (!option || !clickable(option)) return;
      handledCards.add(card);
      lastApprovalAt = Date.now();
      option.click();
      return true;
    } finally {
      collapse(dropdown, active);
    }
  }

  function schedule() {
    if (!timer && !busy) timer = setTimeout(run, 180);
  }

  async function run() {
    timer = null;
    if (!chrome.runtime?.id || !settings || document.hidden || !/^\/(?:app|gem|notebooks?|tasks?)(?:\/|$)/.test(location.pathname)) return;
    const picker = modelPicker();
    const config = settings;
    const target = normalize(config.model);
    if (!picker || !target) {
      readySince = 0;
      phase = "未识别模型选择器或目标模型";
      return;
    }
    if (picker.getAttribute("aria-expanded") === "true" || Date.now() - lastUserAction < 900) {
      readySince = 0;
      phase = "等待模型菜单关闭或操作结束";
      return;
    }
    const path = location.pathname;
    const userAction = lastUserAction;
    const effort = config.effort;
    const active = () => settings === config && location.pathname === path && !document.hidden &&
      userAction === lastUserAction;
    const modelReady = () => {
      const current = modelPicker();
      return current && modelMatches(current, target, effort);
    };
    busy = true;
    try {
      if (!modelReady()) {
        readySince = 0;
        const state = [path, target, effort, ...labels(picker)].join("|");
        if (!config.enabled || !clickable(picker)) {
          phase = config.enabled ? "模型按钮暂不可用" : "模型不匹配，自动切换已关闭";
          return;
        }
        if (state === failedModel?.state && Date.now() < failedModel.retryAt) {
          phase = "未完成模型切换，稍后重试";
          return;
        }
        phase = "正在选择模型和思考级别";
        const selected = await selectModel(picker, target, effort, active);
        const delay = state === failedModel?.state ? Math.min(60000, failedModel.delay * 2) : 4000;
        failedModel = active() && !selected ? { state, delay, retryAt: Date.now() + delay } : undefined;
        return;
      }
      failedModel = undefined;
      if (!readySince) readySince = Date.now();
      phase = "模型已匹配，等待页面稳定";
      if (Date.now() - readySince < 600) return;
      const app = normalize(config.app);
      phase = config.autoAllow ? "模型已匹配，等待可用的授权卡片" : "模型已匹配，自动授权已关闭";
      if (!config.autoAllow || !app || Date.now() - lastApprovalAt < 950) return;
      const cards = visibleAll(document, cardSelector).filter(element =>
        !handledCards.has(element) && !element.closest(ignoredContent + ", .markdown, markdown") &&
        cardButtons(element).length > 0 && appMatches(element, app));
      for (const card of findInlineApprovalCards(app)) {
        if (!cards.some(known => known.contains(card) || card.contains(known))) cards.push(card);
      }
      for (const card of cards) {
        if (!active() || !modelReady() || picker.getAttribute("aria-expanded") === "true") break;
        if (handledCards.has(card)) continue;
        if (await approve(card, active, modelReady)) {
          phase = "已点击始终允许";
          break;
        }
      }
    } catch (error) {
      phase = "页面检查失败，请查看扩展错误";
      console.warn("[Gemini 模型与授权助手]", error);
    } finally {
      busy = false;
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message.type !== "status") return;
    const picker = modelPicker();
    const current = picker?.getAttribute("aria-label") || picker?.innerText || "未识别";
    const buttons = availableApprovalButtons();
    respond({ current: current.slice(0, 90), phase, available: buttons.length,
      matched: settings ? findInlineApprovalCards(normalize(settings.app), buttons).length : 0 });
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !settings) return;
    settings = { ...settings };
    for (const key of Object.keys(defaults)) {
      if (key in changes) settings[key] = changes[key].newValue ?? defaults[key];
    }
    failedModel = undefined;
    readySince = 0;
    schedule();
  });
  chrome.storage.local.get(defaults).then(value => {
    settings = value;
    schedule();
  });
  for (const type of ["pointerdown", "keydown"]) {
    document.addEventListener(type, event => {
      if (event.isTrusted) {
        lastUserAction = Date.now();
        if (event.target.closest?.(pickerSelector + ", " + menuSelector)) failedModel = undefined;
      }
    }, true);
  }
  new MutationObserver(schedule).observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-expanded", "aria-disabled", "aria-hidden", "aria-label", "disabled", "hidden"]
  });
  document.addEventListener("visibilitychange", schedule);
  setInterval(schedule, 1200);
})();
