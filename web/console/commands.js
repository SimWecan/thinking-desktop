/* Console command palette: ⌘K/Ctrl+K, searchable actions and contained focus. */
(function initializeCommands() {
  "use strict";

  const dialog = $("commandPalette");
  const trigger = $("commandTrigger");
  const input = $("commandInput");
  const results = $("commandResults");
  if (!dialog || !trigger || !input || !results) return;

  let filteredCommands = [];
  let lastTrigger = trigger;
  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  $("commandShortcut").textContent = isMac ? "⌘K" : "Ctrl K";

  function definitions() {
    const navigation = [
      ["overview", "tabOverview", "overview preview 概览 预览"],
      ["clients", "tabClients", "channels clients bindings 通道 客户端 绑定"],
      ["history", "tabHistory", "history thoughts search 思考 历史 回溯"],
      ["system", "tabSystem", "system integrations pricing updates 系统 集成 价格 更新"],
    ].map(([id, label, keywords]) => ({
      id: "nav-" + id,
      group: t("commandGroupNav"),
      label: t(label),
      keywords,
      run: () => switchTab(id, { focus: true }),
    }));

    const actions = [
      {
        id: "wallpaper",
        group: t("commandGroupActions"),
        label: t(wallpaperEnabled ? "cmdWallpaperDisable" : "cmdWallpaperEnable"),
        keywords: "wallpaper eco gpu 壁纸 省电",
        run: () => $("toggleWallpaper")?.click(),
      },
      ...["Server", "Wallpaper", "Both"].map((suffix) => ({
        id: "restart-" + suffix.toLowerCase(),
        group: t("commandGroupActions"),
        label: t("restart" + suffix),
        keywords: "restart service wallpaper 重启 服务 壁纸",
        run: () => $("restart" + suffix)?.click(),
      })),
    ];

    const tools = [
      ["config", "openConfig", "settings configuration 配置 设置", () => $("openConfig")?.click()],
      ["ledger", "cmdOpenLedger", "token cost ledger heatmap 账本 费用 热力图", () => {
        switchTab("overview");
        setTimeout(openLedgerModal, 0);
      }],
      ["guide", "cmdOpenGuide", "guide help onboarding 指南 帮助", openGuide],
      ["download", "openDownload", "download update website 下载 更新 官网", () => $("openDownload")?.click()],
      ["contact", "contactDev", "contact support developer 联系 支持 开发者", () => $("contactDev")?.click()],
    ].map(([id, label, keywords, run]) => ({ id, group: t("commandGroupTools"), label: t(label), keywords, run }));

    return [...navigation, ...actions, ...tools];
  }

  function focusCommand(index) {
    const buttons = [...results.querySelectorAll(".command-item")];
    if (!buttons.length) return;
    const normalized = (index + buttons.length) % buttons.length;
    buttons.forEach((button, i) => button.classList.toggle("is-active", i === normalized));
    buttons[normalized].focus();
  }

  function execute(command) {
    if (!command) return;
    closePalette();
    setTimeout(() => command.run(), 0);
  }

  function renderCommandResults() {
    const query = input.value.trim().toLocaleLowerCase();
    filteredCommands = definitions().filter((command) =>
      !query || `${command.label} ${command.group} ${command.keywords}`.toLocaleLowerCase().includes(query));
    results.replaceChildren();

    if (!filteredCommands.length) {
      const empty = document.createElement("div");
      empty.className = "command-empty";
      empty.textContent = t("commandEmpty");
      results.appendChild(empty);
      return;
    }

    filteredCommands.forEach((command, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "command-item" + (index === 0 ? " is-active" : "");
      button.dataset.commandId = command.id;
      const label = document.createElement("span");
      label.textContent = command.label;
      const group = document.createElement("span");
      group.className = "command-group";
      group.textContent = command.group;
      button.append(label, group);
      button.addEventListener("focus", () => {
        results.querySelectorAll(".command-item").forEach((item) => item.classList.toggle("is-active", item === button));
      });
      button.addEventListener("click", () => execute(command));
      results.appendChild(button);
    });
  }

  function openPalette() {
    lastTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
    if (!dialog.open) dialog.showModal();
    trigger.setAttribute("aria-expanded", "true");
    input.value = "";
    renderCommandResults();
    input.focus();
  }

  function closePalette() {
    if (dialog.open) dialog.close();
  }

  trigger.addEventListener("click", openPalette);
  dialog.addEventListener("close", () => {
    trigger.setAttribute("aria-expanded", "false");
    if (lastTrigger?.isConnected) lastTrigger.focus();
    else trigger.focus();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closePalette();
  });
  input.addEventListener("input", renderCommandResults);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusCommand(event.key === "ArrowDown" ? 0 : filteredCommands.length - 1);
    } else if (event.key === "Enter" && filteredCommands.length) {
      event.preventDefault();
      execute(filteredCommands[0]);
    }
  });
  results.addEventListener("keydown", (event) => {
    const current = event.target.closest?.(".command-item");
    if (!current) return;
    const buttons = [...results.querySelectorAll(".command-item")];
    const index = buttons.indexOf(current);
    let next = null;
    if (event.key === "ArrowDown") next = index + 1;
    else if (event.key === "ArrowUp") next = index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    if (next == null) return;
    event.preventDefault();
    focusCommand(next);
  });
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLocaleLowerCase() === "k") {
      event.preventDefault();
      if (dialog.open) { input.focus(); input.select(); }
      else openPalette();
    }
  });

  window.TDCommands = Object.freeze({ open: openPalette, close: closePalette, render: renderCommandResults });
  renderCommandResults();
})();
