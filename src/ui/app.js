import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const TIER_META = {
  ok: { label: "Tốt", cls: "tier-ok", fill: "fill-ok" },
  warn: { label: "Lưu ý", cls: "tier-warn", fill: "fill-warn" },
  high: { label: "Nên xử lý", cls: "tier-high", fill: "fill-high" },
  critical: { label: "Sắp đầy", cls: "tier-critical", fill: "fill-critical" },
};

const HANDOFF_PROMPT =
  "Context hiện tại đang cao. Hãy dùng skill `context-handoff` để tạo file HANDOFF.md ngắn gọn (Mục tiêu, Đã hoàn thành & file liên quan, Quyết định kỹ thuật, Việc tiếp theo, Lệnh kiểm tra) và cung cấp 1 đoạn prompt ngắn để tôi dán sang cuộc hội thoại mới.";

const SUBAGENT_PROMPT =
  "Từ bước này, khi cần đọc nhiều file lớn hoặc tìm kiếm rộng trong codebase, hãy giao cho `research` subagent (`invoke_subagent`) rồi chỉ giữ lại kết luận ngắn ở luồng chat chính để tiết kiệm context.";

const state = {
  snapshot: null,
  selectedConversationId: "",
  autoRefresh: true,
  showSettings: false,
  timerId: null,
  capabilities: {},
  toastMsg: "",
  toastTimer: null,
  copyFallbackText: "",
};

const app = new App({ name: "Context Monitor", version: "1.0.0" }, {});

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1000000) return `${(num / 1000000).toFixed(2).replace(/\.00$/, "")}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(num);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  state.toastMsg = msg;
  render();
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toastMsg = "";
    render();
  }, 2600);
}

async function copyText(text, label) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      state.copyFallbackText = "";
      showToast(`Đã copy ${label}`);
      return;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) {
      state.copyFallbackText = "";
      showToast(`Đã copy ${label}`);
      return;
    }
  } catch {
    // Show inline box below
  }
  state.copyFallbackText = text;
  showToast("Hãy copy từ ô bên dưới");
}

async function sendOrCopyPrompt(text, label) {
  if (state.capabilities?.message) {
    try {
      const res = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text }],
      });
      if (!res?.isError) {
        showToast(`Đã gửi yêu cầu ${label} vào chat`);
        return;
      }
    } catch {
      // Fallback to copy
    }
  }
  await copyText(text, `prompt ${label}`);
}

async function refreshSnapshot() {
  try {
    const res = await app.callServerTool({
      name: "get_context_snapshot",
      arguments: {
        conversationId: state.selectedConversationId || undefined,
        includeOverhead: true,
      },
    });
    if (res?.structuredContent) {
      applySnapshot(res.structuredContent);
    }
  } catch {
    // Ignore transient polling errors while frame reloads or closes.
  }
}

async function updateSettings(patch) {
  try {
    const res = await app.callServerTool({
      name: "update_monitor_settings",
      arguments: {
        conversationId: state.selectedConversationId || undefined,
        ...patch,
      },
    });
    if (res?.structuredContent) {
      applySnapshot(res.structuredContent);
      showToast("Đã cập nhật cấu hình");
    }
  } catch {
    showToast("Không thể lưu cấu hình");
  }
}

function applySnapshot(snapshot) {
  state.snapshot = snapshot;
  if (!state.selectedConversationId && snapshot?.activeSession?.conversationId) {
    state.selectedConversationId = snapshot.activeSession.conversationId;
  }
  scheduleAutoRefresh();
  render();
}

function scheduleAutoRefresh() {
  if (state.timerId) {
    clearInterval(state.timerId);
    state.timerId = null;
  }
  const sec = Number(state.snapshot?.settings?.autoRefreshSec ?? 3);
  if (state.autoRefresh && sec > 0) {
    state.timerId = setInterval(() => {
      refreshSnapshot();
    }, sec * 1000);
  }
}

function buildSparklineSvg(session, settings) {
  const pts = session?.chartSteps || [];
  if (pts.length === 0) {
    return `<div class="muted-text">Chưa có bước PLANNER_RESPONSE nào.</div>`;
  }

  const w = 520;
  const h = 112;
  const padX = 8;
  const padY = 10;
  const maxVal = Math.max(
    session.activeLimit || 300000,
    ...pts.map((p) => p.totalContext || 0),
    1000,
  );

  const toX = (idx) =>
    pts.length === 1
      ? w / 2
      : padX + (idx / (pts.length - 1)) * (w - padX * 2);
  const toY = (val) =>
    h - padY - (Math.min(val, maxVal) / maxVal) * (h - padY * 2);

  const polyline = pts.map((p, i) => `${toX(i).toFixed(1)},${toY(p.totalContext).toFixed(1)}`).join(" ");
  const areaPoints = `${toX(0).toFixed(1)},${h - padY} ${polyline} ${toX(pts.length - 1).toFixed(1)},${h - padY}`;

  const warnY = toY((session.activeLimit * (settings.warnPct || 60)) / 100);
  const highY = toY((session.activeLimit * (settings.highPct || 75)) / 100);

  const cpMarkers = (session.checkpoints || [])
    .map((cp) => {
      const idx = pts.findIndex((p) => p.stepIndex >= cp.stepIndex);
      if (idx === -1) return "";
      const x = toX(idx).toFixed(1);
      return `<line x1="${x}" y1="${padY}" x2="${x}" y2="${h - padY}" stroke="#14b8a6" stroke-width="1.5" stroke-dasharray="3 2" />`;
    })
    .join("");

  const last = pts[pts.length - 1];
  const lastX = toX(pts.length - 1).toFixed(1);
  const lastY = toY(last.totalContext).toFixed(1);

  return `
    <svg class="chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="ctxArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#6366f1" stop-opacity="0.35" />
          <stop offset="100%" stop-color="#6366f1" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      <line x1="${padX}" y1="${warnY.toFixed(1)}" x2="${w - padX}" y2="${warnY.toFixed(1)}" stroke="#f59e0b" stroke-opacity="0.45" stroke-dasharray="4 4" />
      <line x1="${padX}" y1="${highY.toFixed(1)}" x2="${w - padX}" y2="${highY.toFixed(1)}" stroke="#ef4444" stroke-opacity="0.45" stroke-dasharray="4 4" />
      ${cpMarkers}
      <polygon points="${areaPoints}" fill="url(#ctxArea)" />
      <polyline fill="none" stroke="#6366f1" stroke-width="2.2" stroke-linejoin="round" points="${polyline}" />
      <circle cx="${lastX}" cy="${lastY}" r="3.6" fill="#f59e0b" />
    </svg>
  `;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  const snap = state.snapshot;
  if (!snap) {
    root.innerHTML = `<div class="app"><div class="card muted-text">Đang đọc dữ liệu context từ transcript...</div></div>`;
    return;
  }

  const s = snap.activeSession;
  const settings = snap.settings || {};
  const sessions = snap.sessions || [];
  const overhead = snap.overhead;
  const tierInfo = TIER_META[s?.tier || "ok"] || TIER_META.ok;
  const canMsg = Boolean(state.capabilities?.message);

  const sessionOptions = sessions
    .map((item) => {
      const selected = item.conversationId === s?.conversationId ? "selected" : "";
      const label = `${item.title || item.conversationId.slice(0, 8)} (${fmtTokens(item.currentContext)} · ${item.pctOfActive}%)`;
      return `<option value="${escapeHtml(item.conversationId)}" ${selected}>${escapeHtml(label)}</option>`;
    })
    .join("");

  const activePctBar = Math.min(100, s?.pctOfActive || 0);
  const hardPctBar = Math.min(100, s?.pctOfHard || 0);
  const estLeftText =
    s?.estStepsLeftActive === null || s?.estStepsLeftActive === undefined
      ? "—"
      : `~${s.estStepsLeftActive} bước`;

  const rec = s?.recommendedStrategy || "none";

  const consumersHtml =
    s?.topConsumers?.length > 0
      ? s.topConsumers
          .map(
            (c) => `
          <div class="list-row">
            <span class="list-label" title="${escapeHtml(c.label)}">#${c.stepIndex} · ${escapeHtml(c.label)}</span>
            <span class="delta-badge">+${fmtTokens(c.delta)}</span>
          </div>`,
          )
          .join("")
      : `<div class="muted-text">Chưa có bước tăng context đáng kể sau mốc gần nhất.</div>`;

  const overheadHtml = overhead
    ? `
      <details style="margin-top:8px;">
        <summary>Chi phí nền: ~${fmtTokens(overhead.estimatedToolAndSkillTokens)} tokens (${overhead.mcpServers.length} MCP · ${overhead.totalSkills} skills · ${overhead.rulesCount} rules)</summary>
        <div style="margin-top:6px;">
          ${
            overhead.mcpServers.length > 0
              ? overhead.mcpServers
                  .map(
                    (m) => `
                  <div class="list-row">
                    <span class="list-label">MCP: ${escapeHtml(m.name)}</span>
                    <span class="list-meta">${escapeHtml(m.source)}</span>
                  </div>`,
                  )
                  .join("")
              : `<div class="muted-text">Không có MCP server nào đang cấu hình.</div>`
          }
        </div>
      </details>`
    : "";

  const settingsHtml = state.showSettings
    ? `
      <div class="settings-panel">
        <div class="preset-row">
          <span class="muted-text">Ngưỡng chất lượng:</span>
          ${[200000, 300000, 400000]
            .map((val) => {
              const active = settings.useEffectiveLimit && settings.effectiveLimit === val ? "btn-active" : "";
              return `<button class="btn ${active}" data-preset="${val}">${fmtTokens(val)}</button>`;
            })
            .join("")}
          <button class="btn ${!settings.useEffectiveLimit ? "btn-active" : ""}" data-preset="hard">Trần cứng model</button>
        </div>
        <div class="input-row">
          <label class="input-field">Lưu ý % <input id="inp-warn" type="number" min="10" max="90" value="${settings.warnPct}" /></label>
          <label class="input-field">Xử lý % <input id="inp-high" type="number" min="20" max="95" value="${settings.highPct}" /></label>
          <label class="input-field">Báo động % <input id="inp-crit" type="number" min="30" max="100" value="${settings.criticalPct}" /></label>
          <button id="btn-save-pct" class="btn btn-primary">Lưu %</button>
          ${
            s
              ? `<button id="btn-mute" class="btn">${s.isMuted ? "Bật lại cảnh báo phiên này" : "Tắt cảnh báo phiên này"}</button>`
              : ""
          }
        </div>
      </div>`
    : "";

  const fallbackBoxHtml = state.copyFallbackText
    ? `
      <div class="copy-fallback">
        <div>Trình duyệt iframe chặn tự copy — nhấn Ctrl+C từ ô này:</div>
        <textarea rows="3" readonly>${escapeHtml(state.copyFallbackText)}</textarea>
      </div>`
    : "";

  root.innerHTML = `
    <div class="app">
      <div class="card header">
        <select id="session-select" class="session-select" aria-label="Chọn phiên hội thoại">
          ${sessionOptions || `<option value="">Chưa có phiên nào</option>`}
        </select>
        <div class="btn-group">
          <button id="btn-live" class="btn ${state.autoRefresh ? "btn-active" : ""}" title="Bật/tắt tự cập nhật">
            <span class="live-dot ${state.autoRefresh ? "" : "paused"}"></span>
            Live
          </button>
          <button id="btn-refresh" class="btn" title="Làm mới ngay">Làm mới</button>
          <button id="btn-settings" class="btn ${state.showSettings ? "btn-active" : ""}" title="Cài đặt ngưỡng">Ngưỡng</button>
        </div>
      </div>

      ${
        s
          ? `
      <div class="card">
        <div class="gauge-top">
          <div>
            <div class="big-metric">
              <span class="big-num">${fmtTokens(s.currentContext)}</span>
              <span class="big-sub">/ ${fmtTokens(s.activeLimit)} (${s.pctOfActive}%)</span>
            </div>
            <div class="muted-text">Model: <strong>${escapeHtml(s.model)}</strong> · Nguồn: ${escapeHtml(s.source)}</div>
          </div>
          <span class="pill ${tierInfo.cls}">${tierInfo.label}</span>
        </div>

        <div class="bar-wrap">
          <div class="bar-label">
            <span>${s.useEffectiveLimit ? "Ngưỡng chất lượng hiệu quả" : "Trần cứng model"}</span>
            <span>${s.pctOfActive}%</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill ${tierInfo.fill}" style="width:${activePctBar}%"></div>
          </div>
        </div>

        <div class="bar-wrap">
          <div class="bar-label">
            <span>Trần cứng model (${fmtTokens(s.hardLimit)})</span>
            <span>${s.pctOfHard}%</span>
          </div>
          <div class="bar-track thin">
            <div class="bar-fill fill-hard" style="width:${hardPctBar}%"></div>
          </div>
        </div>

        <div class="chips">
          <div class="chip">
            <div class="chip-k">Cache Hit</div>
            <div class="chip-v">${s.cacheHitRate}%</div>
          </div>
          <div class="chip">
            <div class="chip-k">Tốc độ / bước</div>
            <div class="chip-v">+${fmtTokens(s.avgBurnPerStep)}</div>
          </div>
          <div class="chip">
            <div class="chip-k">Còn tới ngưỡng</div>
            <div class="chip-v">${estLeftText}</div>
          </div>
          <div class="chip">
            <div class="chip-k">Số lần /compact</div>
            <div class="chip-v">${s.compactionCount}</div>
          </div>
        </div>
        ${settingsHtml}
      </div>

      <div class="card">
        <div class="section-title">
          <span>Biểu đồ tăng trưởng (${s.plannerStepCount} bước)</span>
          <span class="list-meta">Đường đứt xanh = /compact</span>
        </div>
        <div class="chart-box">
          ${buildSparklineSvg(s, settings)}
        </div>
      </div>

      <div class="card">
        <div class="section-title">
          <span>4 Cách Xử Lý Khi Context Sắp Đầy</span>
          <span class="list-meta">${canMsg ? "Chạy trực tiếp trong chat" : "Chế độ Copy prompt"}</span>
        </div>
        <div class="strategies">
          <div class="strategy-card ${rec === "compact_or_handoff" ? "recommended" : ""}">
            <div>
              <div class="strategy-head">
                <span class="strategy-title">1. Dùng /compact</span>
                ${rec === "compact_or_handoff" ? `<span class="strategy-badge">Đang phù hợp</span>` : ""}
              </div>
              <p class="strategy-desc">Nén lịch sử cũ tại chỗ khi đang làm dở giữa chừng 1 đầu việc.</p>
            </div>
            <button id="btn-compact" class="btn">Copy /compact</button>
          </div>

          <div class="strategy-card ${rec === "urgent_handoff" || rec === "compact_or_handoff" ? "recommended" : ""}">
            <div>
              <div class="strategy-head">
                <span class="strategy-title">2. Handoff & Chat Mới</span>
                ${rec === "urgent_handoff" ? `<span class="strategy-badge">Khuyên dùng ngay</span>` : ""}
              </div>
              <p class="strategy-desc">Tạo file HANDOFF.md ngắn gọn rồi mở chat mới để context về ~15k token.</p>
            </div>
            <button id="btn-handoff" class="btn btn-primary">${canMsg ? "Tạo Handoff ngay" : "Copy Prompt Handoff"}</button>
          </div>

          <div class="strategy-card ${rec === "subagent_and_hygiene" ? "recommended" : ""}">
            <div>
              <div class="strategy-head">
                <span class="strategy-title">3. Đẩy cho Subagent</span>
                ${rec === "subagent_and_hygiene" ? `<span class="strategy-badge">Từ 50–60%</span>` : ""}
              </div>
              <p class="strategy-desc">Giao đọc nhiều file lớn / tìm kiếm rộng cho research subagent.</p>
            </div>
            <button id="btn-subagent" class="btn">${canMsg ? "Nhắc dùng Subagent" : "Copy Lệnh Subagent"}</button>
          </div>

          <div class="strategy-card">
            <div>
              <div class="strategy-head">
                <span class="strategy-title">4. Cắt "rác" tốn token</span>
              </div>
              <p class="strategy-desc">Không dán log dài vào chat; tắt bớt MCP/plugin không dùng bên dưới.</p>
            </div>
            <button id="btn-scroll-bloat" class="btn">Xem top tốn token</button>
          </div>
        </div>
        ${fallbackBoxHtml}
      </div>

      <div id="bloat-section" class="card">
        <div class="section-title">
          <span>Top Bước Làm Tăng Context</span>
          <span class="list-meta">Từ mốc gần nhất</span>
        </div>
        ${consumersHtml}
        ${overheadHtml}
      </div>
      `
          : `<div class="card muted-text">Chưa tìm thấy transcript nào trong Antigravity. Hãy gửi ít nhất 1 tin nhắn để bắt đầu theo dõi.</div>`
      }
    </div>
    ${state.toastMsg ? `<div class="toast">${escapeHtml(state.toastMsg)}</div>` : ""}
  `;

  bindDomEvents();
}

function bindDomEvents() {
  document.getElementById("session-select")?.addEventListener("change", (e) => {
    state.selectedConversationId = e.target.value;
    refreshSnapshot();
  });

  document.getElementById("btn-live")?.addEventListener("click", () => {
    state.autoRefresh = !state.autoRefresh;
    scheduleAutoRefresh();
    render();
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    refreshSnapshot();
  });

  document.getElementById("btn-settings")?.addEventListener("click", () => {
    state.showSettings = !state.showSettings;
    render();
  });

  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = btn.getAttribute("data-preset");
      if (val === "hard") {
        updateSettings({ useEffectiveLimit: false });
      } else {
        updateSettings({ useEffectiveLimit: true, effectiveLimit: Number(val) });
      }
    });
  });

  document.getElementById("btn-save-pct")?.addEventListener("click", () => {
    const warnPct = Number(document.getElementById("inp-warn")?.value);
    const highPct = Number(document.getElementById("inp-high")?.value);
    const criticalPct = Number(document.getElementById("inp-crit")?.value);
    updateSettings({ warnPct, highPct, criticalPct });
  });

  document.getElementById("btn-mute")?.addEventListener("click", () => {
    const s = state.snapshot?.activeSession;
    if (!s) return;
    updateSettings({ muteConversationId: s.conversationId, muted: !s.isMuted });
  });

  document.getElementById("btn-compact")?.addEventListener("click", () => {
    copyText("/compact", "lệnh /compact");
  });

  document.getElementById("btn-handoff")?.addEventListener("click", () => {
    sendOrCopyPrompt(HANDOFF_PROMPT, "Handoff");
  });

  document.getElementById("btn-subagent")?.addEventListener("click", () => {
    sendOrCopyPrompt(SUBAGENT_PROMPT, "dùng Subagent");
  });

  document.getElementById("btn-scroll-bloat")?.addEventListener("click", () => {
    document.getElementById("bloat-section")?.scrollIntoView({ behavior: "smooth" });
  });
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

// Register handlers BEFORE connect() so initial tool input/result aren't missed.
app.ontoolinput = ({ arguments: args }) => {
  if (args?.conversationId) {
    state.selectedConversationId = args.conversationId;
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  render();
  await app.connect();
  state.capabilities = app.getHostCapabilities() || {};
  applyTheme(app.getHostContext());
  if (!state.snapshot) {
    await refreshSnapshot();
  }
}

init().catch((err) => {
  const root = document.getElementById("root");
  if (root) {
    root.innerHTML = `<div class="app"><div class="card muted-text">Lỗi khởi tạo Context Monitor UI: ${escapeHtml(err?.message || err)}</div></div>`;
  }
});
