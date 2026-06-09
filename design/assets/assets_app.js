const toast = (message) => {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add("show");
  window.clearTimeout(window.__toastTimer);
  window.__toastTimer = window.setTimeout(() => el.classList.remove("show"), 1800);
};

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const target = document.querySelector(button.dataset.copy);
    const text = target ? target.innerText.trim() : button.dataset.value || "";
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制到剪贴板");
    } catch (_) {
      toast("复制内容已准备好");
    }
  });
});

document.querySelectorAll("[data-filter]").forEach((input) => {
  input.addEventListener("input", () => {
    const query = input.value.trim().toLowerCase();
    const scope = document.querySelector(input.dataset.filter);
    if (!scope) return;
    scope.querySelectorAll("[data-row]").forEach((row) => {
      row.style.display = row.innerText.toLowerCase().includes(query) ? "" : "none";
    });
  });
});

document.querySelectorAll("[data-status-filter]").forEach((select) => {
  select.addEventListener("change", () => {
    const scope = document.querySelector(select.dataset.statusFilter);
    if (!scope) return;
    scope.querySelectorAll("[data-row-status]").forEach((row) => {
      row.style.display = !select.value || row.dataset.rowStatus === select.value ? "" : "none";
    });
  });
});

document.querySelectorAll("[data-run-job]").forEach((button) => {
  button.addEventListener("click", () => {
    button.disabled = true;
    const original = button.innerHTML;
    button.innerHTML = '<span class="icon">↻</span>运行中';
    toast("任务已进入队列");
    setTimeout(() => {
      button.disabled = false;
      button.innerHTML = original;
      toast("同步任务完成，新增 3 条日志");
    }, 1400);
  });
});

document.querySelectorAll("[data-validate]").forEach((button) => {
  button.addEventListener("click", () => {
    const required = Array.from(document.querySelectorAll("[data-required]"));
    const missing = required.filter((field) => !field.value.trim());
    missing.forEach((field) => field.style.borderColor = "var(--danger)");
    if (missing.length) {
      toast("请先补齐必填配置");
      return;
    }
    toast("连接校验通过");
  });
});

document.querySelectorAll("[data-lang-option]").forEach((button) => {
  button.addEventListener("click", () => {
    const lang = button.dataset.langOption;
    const group = button.closest(".language-switch");
    if (!group) return;
    group.querySelectorAll("[data-lang-option]").forEach((item) => {
      item.classList.toggle("active", item === button);
    });
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
    toast(lang === "en" ? "已切换到 English preview" : "已切换到中文");
  });
});
