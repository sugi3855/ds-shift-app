import { useState, useEffect, useCallback, useMemo } from "react";

// ─── Constants ───────────────────────────────────────────
const SHIFT_TYPES = {
  work: { label: "出勤", color: "#2563EB", bg: "#EFF6FF", emoji: "○" },
  off: { label: "休み", color: "#9CA3AF", bg: "#F3F4F6", emoji: "×" },
};

const DEFAULT_ADMIN_PASS = "admin1234";

// ─── Utility ─────────────────────────────────────────────
const genId = () => Math.random().toString(36).slice(2, 10);
const getDaysInMonth = (y, m) => new Date(y, m, 0).getDate();
const getDayOfWeek = (y, m, d) => ["日", "月", "火", "水", "木", "金", "土"][new Date(y, m - 1, d).getDay()];

// ─── Japanese national holidays (祝日) ───────────────────
// 春分・秋分は国立天文台の公定値、その他は計算（ハッピーマンデー等）。
// 振替休日・国民の休日も自動算出。判定ロジックは2025/2026の公式祝日と一致を確認済み。
const _SHUNBUN = { 2024: 20, 2025: 20, 2026: 20, 2027: 21, 2028: 20, 2029: 20, 2030: 20 };
const _SHUUBUN = { 2024: 22, 2025: 23, 2026: 23, 2027: 23, 2028: 22, 2029: 23, 2030: 23 };
const _nthMonday = (y, m, n) => {
  const firstDow = new Date(y, m - 1, 1).getDay();
  return 1 + ((8 - firstDow) % 7) + (n - 1) * 7;
};
const _holidayCache = {};
const _buildHolidays = (year) => {
  if (_holidayCache[year]) return _holidayCache[year];
  const h = {};
  const set = (m, d, name) => { h[`${m}-${d}`] = name; };
  set(1, 1, "元日");
  set(1, _nthMonday(year, 1, 2), "成人の日");
  set(2, 11, "建国記念の日");
  set(2, 23, "天皇誕生日");
  set(3, _SHUNBUN[year] || 20, "春分の日");
  set(4, 29, "昭和の日");
  set(5, 3, "憲法記念日");
  set(5, 4, "みどりの日");
  set(5, 5, "こどもの日");
  set(7, _nthMonday(year, 7, 3), "海の日");
  set(8, 11, "山の日");
  set(9, _nthMonday(year, 9, 3), "敬老の日");
  set(9, _SHUUBUN[year] || 23, "秋分の日");
  set(10, _nthMonday(year, 10, 2), "スポーツの日");
  set(11, 3, "文化の日");
  set(11, 23, "勤労感謝の日");
  // 振替休日: 日曜と重なった祝日 → 翌日以降の最初の非祝日
  Object.keys(h).forEach((k) => {
    const [m, d] = k.split("-").map(Number);
    if (new Date(year, m - 1, d).getDay() === 0) {
      let nd = new Date(year, m - 1, d + 1);
      while (h[`${nd.getMonth() + 1}-${nd.getDate()}`]) nd = new Date(year, nd.getMonth(), nd.getDate() + 1);
      h[`${nd.getMonth() + 1}-${nd.getDate()}`] = "振替休日";
    }
  });
  // 国民の休日: 祝日に挟まれた平日(日曜以外)
  for (let mm = 1; mm <= 12; mm++) {
    const dim = new Date(year, mm, 0).getDate();
    for (let dd = 1; dd <= dim; dd++) {
      if (h[`${mm}-${dd}`]) continue;
      if (new Date(year, mm - 1, dd).getDay() === 0) continue;
      const prev = new Date(year, mm - 1, dd - 1);
      const next = new Date(year, mm - 1, dd + 1);
      if (h[`${prev.getMonth() + 1}-${prev.getDate()}`] && h[`${next.getMonth() + 1}-${next.getDate()}`]) {
        h[`${mm}-${dd}`] = "国民の休日";
      }
    }
  }
  _holidayCache[year] = h;
  return h;
};
const getHoliday = (y, m, d) => _buildHolidays(y)[`${m}-${d}`] || null;

const getDayColor = (y, m, d) => {
  const dow = new Date(y, m - 1, d).getDay();
  if (dow === 0 || getHoliday(y, m, d)) return "#EF4444"; // 日曜・祝日
  if (dow === 6) return "#2563EB"; // 土曜
  return "#374151";
};
const isWeekend = (y, m, d) => {
  const dow = new Date(y, m - 1, d).getDay();
  return dow === 0 || dow === 6;
};

// Get display name: prefer lastName, fallback to first part of name (for backward compatibility)
const getLastName = (staff) => {
  if (staff.lastName && staff.lastName.trim()) return staff.lastName.trim();
  // Backward compat: extract first part (before space) from old `name` field
  if (staff.name) return staff.name.split(/[\s　]/)[0];
  return "";
};

// Get full display name for staff lists/dropdowns
const getFullName = (staff) => {
  if (staff.lastName || staff.firstName) {
    return `${staff.lastName || ""} ${staff.firstName || ""}`.trim();
  }
  return staff.name || "";
};

// Month-scoped key for paren/event overrides (avoids overrides leaking across months)
const ovKey = (groupId, year, month, day, staffId) => `${groupId}_${year}-${month}_${day}_${staffId}`;

// Whether to render a name in parentheses. Own-group: only when explicitly overridden.
// Other-group: parens by default, removed when overridden.
const showParen = (isOtherGroup, overridden) => (isOtherGroup ? !overridden : overridden);

// HTML escape — required when building the downloadable PDF HTML by string concatenation
const escapeHtml = (s) =>
  String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// ─── Toast notifications ─────────────────────────────────
// Lightweight pub/sub so any handler can surface success/failure to the user.
let _toastListeners = [];
const notify = (message, type = "error") => {
  const toast = { id: genId(), message, type };
  _toastListeners.forEach((fn) => fn(toast));
};

const now = new Date();
const currentYear = now.getFullYear();
const currentMonth = now.getMonth() + 1;

// ─── Supabase Client ─────────────────────────────────────
const SUPABASE_URL = "https://pitsuukwownhfhaewugg.supabase.co";
const SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBpdHN1dWt3b3duaGZoYWV3dWdnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY0MDYxMjksImV4cCI6MjA5MTk4MjEyOX0.WeV6rbaRYY8J_sbNsDGHSaQuyzpUS0Sf_VB7kzOX1Dk";

const sb = (table) => `${SUPABASE_URL}/rest/v1/${table}`;
const headers = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  "Content-Type": "application/json",
  Prefer: "return=representation",
};

const api = {
  async get(table, params = "") {
    const res = await fetch(`${sb(table)}?${params}`, { headers });
    if (!res.ok) throw new Error(`GET ${table} failed`);
    return res.json();
  },
  async post(table, data) {
    const res = await fetch(sb(table), {
      method: "POST", headers: { ...headers, Prefer: "return=representation" }, body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`POST ${table} failed`);
    return res.json();
  },
  async upsert(table, data) {
    const res = await fetch(sb(table), {
      method: "POST",
      headers: { ...headers, Prefer: "return=representation,resolution=merge-duplicates" },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`UPSERT ${table} failed`);
    return res.json();
  },
  async patch(table, params, data) {
    const res = await fetch(`${sb(table)}?${params}`, {
      method: "PATCH", headers, body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`PATCH ${table} failed`);
    return res.json();
  },
  async del(table, params) {
    const res = await fetch(`${sb(table)}?${params}`, { method: "DELETE", headers });
    if (!res.ok) throw new Error(`DELETE ${table} failed`);
  },
};

// Convert DB row to app staff format
const dbToStaff = (row) => ({
  id: row.id,
  lastName: row.last_name || "",
  firstName: row.first_name || "",
  name: [row.last_name, row.first_name].filter(Boolean).join(" "),
  phone: row.phone || "",
  group: row.group,
});

// Convert DB shift row to app format key-value
const dbShiftsToMap = (rows) => {
  const map = {};
  rows.forEach((r) => {
    const key = `${r.staff_id}_${r.year}-${r.month}`;
    map[key] = { staffId: r.staff_id, year: r.year, month: r.month, shifts: r.shifts, submittedAt: r.submitted_at };
  });
  return map;
};

// Convert paren_overrides rows to app format map (month-scoped)
const dbParenToMap = (rows) => {
  const map = {};
  rows.forEach((r) => {
    if (r.year == null || r.month == null) return; // legacy rows (before year/month columns) are ignored
    map[ovKey(r.view_group, r.year, r.month, r.day, r.staff_id)] = true;
  });
  return map;
};

// Convert event_overrides rows to app format map (keyed by all groups dynamically, month-scoped)
const dbEventToMap = (rows, groupIds) => {
  const map = {};
  rows.forEach((r) => {
    if (r.year == null || r.month == null) return;
    groupIds.forEach((gid) => { map[ovKey(gid, r.year, r.month, r.day, r.staff_id)] = true; });
  });
  return map;
};

// ─── Styles ──────────────────────────────────────────────
const styles = {
  app: {
    fontFamily: "'Noto Sans JP', 'Hiragino Sans', 'Meiryo', sans-serif",
    minHeight: "100vh",
    background: "#F8FAFC",
    color: "#1E293B",
  },
  header: {
    background: "#FFFFFF",
    borderBottom: "3px solid #2563EB",
    padding: "14px 20px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    position: "sticky",
    top: 0,
    zIndex: 100,
    boxShadow: "0 2px 8px rgba(0,0,0,0.06)",
  },
  logo: {
    fontSize: 18,
    fontWeight: 800,
    color: "#2563EB",
    letterSpacing: "-0.03em",
  },
  container: {
    maxWidth: 960,
    margin: "0 auto",
    padding: "24px 16px",
  },
  card: {
    background: "#FFFFFF",
    borderRadius: 12,
    border: "1px solid #E2E8F0",
    padding: 24,
    marginBottom: 16,
    boxShadow: "0 1px 3px rgba(0,0,0,0.05), 0 1px 2px rgba(0,0,0,0.03)",
  },
  btn: (color = "#2563EB", outline = false) => ({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    padding: "12px 24px",
    borderRadius: 10,
    border: outline ? `2px solid ${color}` : "none",
    background: outline ? "#FFFFFF" : color,
    color: outline ? color : "#FFFFFF",
    fontSize: 15,
    fontWeight: 600,
    cursor: "pointer",
    transition: "all 0.2s ease",
    fontFamily: "inherit",
    minHeight: 48,
    boxShadow: outline ? "none" : "0 1px 3px rgba(0,0,0,0.1)",
  }),
  btnSm: (color = "#2563EB", outline = false) => ({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    padding: "8px 16px",
    borderRadius: 8,
    border: outline ? `1.5px solid ${color}` : "none",
    background: outline ? "#FFFFFF" : color,
    color: outline ? color : "#FFFFFF",
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
    transition: "all 0.2s ease",
    fontFamily: "inherit",
    minHeight: 36,
  }),
  input: {
    width: "100%",
    padding: "12px 14px",
    borderRadius: 8,
    border: "1.5px solid #CBD5E1",
    fontSize: 15,
    fontFamily: "inherit",
    outline: "none",
    boxSizing: "border-box",
    transition: "border-color 0.15s",
  },
  select: {
    width: "100%",
    padding: "12px 14px",
    borderRadius: 8,
    border: "1.5px solid #CBD5E1",
    fontSize: 15,
    fontFamily: "inherit",
    outline: "none",
    background: "#FFFFFF",
    boxSizing: "border-box",
    cursor: "pointer",
  },
  badge: (color) => ({
    display: "inline-block",
    padding: "3px 10px",
    borderRadius: 20,
    fontSize: 12,
    fontWeight: 600,
    background: color + "18",
    color: color,
  }),
  backBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    padding: "6px 12px",
    borderRadius: 6,
    border: "none",
    background: "transparent",
    color: "#64748B",
    fontSize: 14,
    cursor: "pointer",
    fontFamily: "inherit",
  },
};

const PRINT_CSS = `
@media print {
  @page { size: A4 portrait; margin: 8mm; }
  body * { visibility: hidden !important; }
  #print-area, #print-area * { visibility: visible !important; }
  #print-area { position: absolute !important; left: 0; top: 0; width: 100%; background: white !important; }
  .no-print { display: none !important; }
  .page-break { page-break-before: always; }
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes slideIn {
  from { opacity: 0; transform: translateX(-12px); }
  to { opacity: 1; transform: translateX(0); }
}
@keyframes scaleIn {
  from { opacity: 0; transform: scale(0.95); }
  to { opacity: 1; transform: scale(1); }
}
@keyframes popIn {
  0% { transform: scale(0.8); opacity: 0; }
  70% { transform: scale(1.05); }
  100% { transform: scale(1); opacity: 1; }
}
.fade-in { animation: fadeIn 0.3s ease-out both; }
.fade-in-d1 { animation: fadeIn 0.3s ease-out 0.05s both; }
.fade-in-d2 { animation: fadeIn 0.3s ease-out 0.1s both; }
.fade-in-d3 { animation: fadeIn 0.3s ease-out 0.15s both; }
.slide-in { animation: slideIn 0.25s ease-out both; }
.scale-in { animation: scaleIn 0.2s ease-out both; }
.pop-in { animation: popIn 0.35s ease-out both; }
`;

// ─── Components ──────────────────────────────────────────
function Header({ title, onBack, rightAction }) {
  return (
    <div style={styles.header} className="no-print">
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        {onBack && (
          <button style={styles.backBtn} onClick={onBack}>
            ← 戻る
          </button>
        )}
        <span style={styles.logo}>{title || "DS シフト管理"}</span>
      </div>
      {rightAction && <div>{rightAction}</div>}
    </div>
  );
}

function MonthSelector({ year, month, onChange }) {
  const prev = () => {
    if (month === 1) onChange(year - 1, 12);
    else onChange(year, month - 1);
  };
  const next = () => {
    if (month === 12) onChange(year + 1, 1);
    else onChange(year, month + 1);
  };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 16, justifyContent: "center", margin: "8px 0 16px" }}>
      <button style={styles.btnSm("#64748B", true)} onClick={prev}>◀</button>
      <span style={{ fontSize: 18, fontWeight: 700, minWidth: 120, textAlign: "center" }}>
        {year}年 {month}月
      </span>
      <button style={styles.btnSm("#64748B", true)} onClick={next}>▶</button>
    </div>
  );
}

// ─── TOAST CONTAINER ─────────────────────────────────────
function ToastContainer() {
  const [toasts, setToasts] = useState([]);
  useEffect(() => {
    const fn = (t) => {
      setToasts((prev) => [...prev, t]);
      setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== t.id)), 4500);
    };
    _toastListeners.push(fn);
    return () => { _toastListeners = _toastListeners.filter((x) => x !== fn); };
  }, []);

  const colors = {
    error: { bg: "#FEF2F2", border: "#FECACA", color: "#B91C1C", icon: "⚠️" },
    success: { bg: "#F0FDF4", border: "#BBF7D0", color: "#15803D", icon: "✅" },
    info: { bg: "#EFF6FF", border: "#BFDBFE", color: "#1D4ED8", icon: "ℹ️" },
  };

  return (
    <div
      className="no-print"
      style={{ position: "fixed", left: 0, right: 0, bottom: 16, display: "flex", flexDirection: "column", alignItems: "center", gap: 8, zIndex: 9999, pointerEvents: "none", padding: "0 12px" }}
      aria-live="polite"
      role="status"
    >
      {toasts.map((t) => {
        const c = colors[t.type] || colors.info;
        return (
          <div
            key={t.id}
            className="pop-in"
            style={{
              maxWidth: 420, width: "100%", background: c.bg, border: `1.5px solid ${c.border}`,
              color: c.color, borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600,
              boxShadow: "0 4px 16px rgba(0,0,0,0.15)", display: "flex", alignItems: "center", gap: 8,
              pointerEvents: "auto",
            }}
          >
            <span style={{ fontSize: 16 }}>{c.icon}</span>
            <span>{t.message}</span>
          </div>
        );
      })}
    </div>
  );
}

// ─── TOP PAGE ────────────────────────────────────────────
function TopPage({ onNavigate }) {
  return (
    <>
      <Header />
      <div style={styles.container}>
        <div style={{ textAlign: "center", padding: "40px 0 32px" }} className="fade-in">
          <div style={{ fontSize: 40, marginBottom: 8 }} className="pop-in">📅</div>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: "0 0 6px", color: "#1E293B" }}>
            DSシフト管理
          </h1>
          <p style={{ color: "#64748B", fontSize: 14, margin: 0 }}>
            シフトの提出・確認がかんたんにできます
          </p>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 400, margin: "0 auto" }}>
          <button
            className="fade-in-d1"
            style={{ ...styles.btn("#2563EB"), padding: "20px 24px", fontSize: 17, borderRadius: 14 }}
            onClick={() => onNavigate("staffSelect")}
            onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-2px)"; e.currentTarget.style.boxShadow = "0 4px 12px rgba(37,99,235,0.3)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.transform = "translateY(0)"; e.currentTarget.style.boxShadow = "0 1px 3px rgba(0,0,0,0.1)"; }}
          >
            📝 スタッフ用（シフト提出）
          </button>
          <button
            className="fade-in-d2"
            style={{ ...styles.btn("#475569"), padding: "20px 24px", fontSize: 17, borderRadius: 14 }}
            onClick={() => onNavigate("adminLogin")}
            onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-2px)"; e.currentTarget.style.boxShadow = "0 4px 12px rgba(71,85,105,0.3)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.transform = "translateY(0)"; e.currentTarget.style.boxShadow = "0 1px 3px rgba(0,0,0,0.1)"; }}
          >
            🔒 管理者用
          </button>
          <button
            className="fade-in-d3"
            style={{ ...styles.btn("#10B981"), padding: "20px 24px", fontSize: 17, borderRadius: 14 }}
            onClick={() => onNavigate("staffCalendar")}
            onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-2px)"; e.currentTarget.style.boxShadow = "0 4px 12px rgba(16,185,129,0.3)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.transform = "translateY(0)"; e.currentTarget.style.boxShadow = "0 1px 3px rgba(0,0,0,0.1)"; }}
          >
            📋 確定シフトを見る
          </button>
        </div>
      </div>
    </>
  );
}

// ─── STAFF SELECT ────────────────────────────────────────
function StaffSelectPage({ staffList, groups, onSelect, onBack }) {
  const grouped = useMemo(() => {
    const g = {};
    groups.forEach((gr) => { g[gr.id] = []; });
    staffList.forEach((s) => { if (g[s.group]) g[s.group].push(s); });
    return g;
  }, [staffList, groups]);

  return (
    <>
      <Header title="名前を選択" onBack={onBack} />
      <div style={styles.container}>
        {staffList.length === 0 ? (
          <div style={{ ...styles.card, textAlign: "center", color: "#64748B" }}>
            <p style={{ fontSize: 16 }}>スタッフが登録されていません</p>
            <p style={{ fontSize: 13 }}>管理者にスタッフ登録を依頼してください</p>
          </div>
        ) : (
          groups.map((gr) => (
            <div key={gr.id} style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#64748B", marginBottom: 8, paddingLeft: 4 }}>
                {gr.name}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {grouped[gr.id]?.map((staff) => (
                  <button
                    key={staff.id}
                    style={{
                      ...styles.card,
                      marginBottom: 0, padding: "16px 20px", cursor: "pointer",
                      display: "flex", alignItems: "center", justifyContent: "space-between",
                      border: "1.5px solid #E2E8F0", transition: "all 0.12s", textAlign: "left",
                      fontFamily: "inherit", fontSize: 16, fontWeight: 500, color: "#1E293B", background: "#FFFFFF",
                    }}
                    onClick={() => onSelect(staff)}
                    onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#2563EB"; e.currentTarget.style.background = "#F8FAFF"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#E2E8F0"; e.currentTarget.style.background = "#FFFFFF"; }}
                  >
                    <span>{getFullName(staff)}</span>
                    <span style={{ color: "#94A3B8", fontSize: 14 }}>→</span>
                  </button>
                ))}
                {(!grouped[gr.id] || grouped[gr.id].length === 0) && (
                  <div style={{ color: "#94A3B8", fontSize: 13, paddingLeft: 4 }}>スタッフなし</div>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}

// ─── SHIFT INPUT ─────────────────────────────────────────
function ShiftInputPage({ staff, year, month, existingShifts, onSubmit, onBack, onChangeMonth, deadline, isLocked }) {
  const days = getDaysInMonth(year, month);
  const [shifts, setShifts] = useState({});
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (isLocked || submitting) return;
    setSubmitting(true);
    const ok = await onSubmit(shifts);
    if (!ok) setSubmitting(false); // on success the page navigates away
  };

  useEffect(() => {
    if (existingShifts) setShifts(existingShifts);
    else setShifts({});
  }, [existingShifts, year, month]);

  const toggle = (d) => {
    if (isLocked) return;
    setShifts((prev) => {
      const cur = prev[d];
      if (!cur) return { ...prev, [d]: "work" };
      const next = { ...prev };
      delete next[d];
      return next;
    });
  };

  const filledCount = Object.keys(shifts).length;

  return (
    <>
      <Header title={`${getFullName(staff)} さんのシフト`} onBack={onBack} />
      <div style={styles.container}>
        <MonthSelector year={year} month={month} onChange={onChangeMonth} />

        {/* Deadline info */}
        {deadline && (
          <div style={{
            ...styles.card, padding: "12px 16px", marginBottom: 12,
            background: isLocked ? "#FEF2F2" : "#FFFBEB",
            borderColor: isLocked ? "#FECACA" : "#FDE68A",
          }}>
            <div style={{ fontSize: 13, color: isLocked ? "#DC2626" : "#92400E", display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 16 }}>{isLocked ? "🔒" : "⏰"}</span>
              {isLocked ? (
                <span><strong>提出期限を過ぎています</strong>（期限: {deadline}）。変更が必要な場合は管理者にご連絡ください。</span>
              ) : (
                <span>提出期限: <strong>{deadline}</strong></span>
              )}
            </div>
          </div>
        )}

        <div style={{ ...styles.card, padding: 16, opacity: isLocked ? 0.6 : 1 }}>
          <div style={{ fontSize: 13, color: "#64748B", marginBottom: 12, textAlign: "center" }}>
            {isLocked ? "提出期限を過ぎているため編集できません" : "日付をタップして「出勤 ○ → 未入力」を切り替え"}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4, marginBottom: 8 }}>
            {["日", "月", "火", "水", "木", "金", "土"].map((d, i) => (
              <div key={d} style={{
                textAlign: "center", fontSize: 12, fontWeight: 600, padding: "4px 0",
                color: i === 0 ? "#EF4444" : i === 6 ? "#2563EB" : "#64748B",
              }}>
                {d}
              </div>
            ))}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
            {Array.from({ length: new Date(year, month - 1, 1).getDay() }, (_, i) => (
              <div key={`empty-${i}`} />
            ))}
            {Array.from({ length: days }, (_, i) => {
              const d = i + 1;
              const val = shifts[d];
              const st = val ? SHIFT_TYPES[val] : null;
              const weekend = isWeekend(year, month, d);
              const hol = getHoliday(year, month, d);
              return (
                <button
                  key={d}
                  onClick={() => toggle(d)}
                  aria-pressed={!!val}
                  aria-label={`${month}月${d}日（${getDayOfWeek(year, month, d)}）${hol ? hol + " " : ""}${val ? "出勤" : "未入力"}`}
                  title={hol || undefined}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: "8px 2px",
                    borderRadius: 8,
                    border: val ? `2px solid ${st.color}` : "1.5px solid #E2E8F0",
                    background: val ? st.bg : hol ? "#FEF2F2" : weekend ? "#FAFAFA" : "#FFFFFF",
                    cursor: isLocked ? "default" : "pointer",
                    fontFamily: "inherit",
                    transition: "all 0.1s",
                    minHeight: 56,
                  }}
                >
                  <span style={{ fontSize: 13, fontWeight: 600, color: getDayColor(year, month, d) }}>{d}</span>
                  <span style={{ fontSize: 16, fontWeight: 700, color: st?.color || "transparent", marginTop: 2 }}>
                    {st?.emoji || "ー"}
                  </span>
                  {hol && <span style={{ fontSize: 8, fontWeight: 600, color: "#C00000", lineHeight: 1, marginTop: 2, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{hol}</span>}
                </button>
              );
            })}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <span style={{ fontSize: 13, color: "#64748B" }}>
            入力済み: {filledCount} / {days} 日
          </span>
          <div style={{ display: "flex", gap: 12, fontSize: 13 }}>
            <span style={{ color: SHIFT_TYPES.work.color }}>○ 出勤</span>
            <span style={{ color: "#CBD5E1" }}>ー 未入力</span>
          </div>
        </div>

        <button
          style={{ ...styles.btn(isLocked || submitting ? "#94A3B8" : "#2563EB"), width: "100%", cursor: isLocked || submitting ? "not-allowed" : "pointer" }}
          onClick={handleSubmit}
          disabled={isLocked || submitting}
        >
          {isLocked ? "🔒 提出期限が過ぎています" : submitting ? "送信中..." : "✓ シフトを提出する"}
        </button>
      </div>
    </>
  );
}

// ─── SUBMIT COMPLETE ─────────────────────────────────────
function CompletePage({ staff, onBack }) {
  return (
    <>
      <Header title="提出完了" />
      <div style={styles.container}>
        <div style={{ ...styles.card, textAlign: "center", padding: "48px 24px" }} className="scale-in">
          <div style={{ fontSize: 48, marginBottom: 16 }} className="pop-in">✅</div>
          <h2 style={{ fontSize: 20, fontWeight: 700, margin: "0 0 8px", color: "#1E293B" }}>
            シフトを提出しました！
          </h2>
          <p style={{ color: "#64748B", fontSize: 14, margin: "0 0 32px" }}>
            {getFullName(staff)} さんのシフトが保存されました
          </p>
          <button style={styles.btn("#2563EB")} onClick={onBack}>
            トップに戻る
          </button>
        </div>
      </div>
    </>
  );
}

// ─── ADMIN LOGIN ─────────────────────────────────────────
function AdminLoginPage({ onLogin, onBack, adminPass }) {
  const [pass, setPass] = useState("");
  const [error, setError] = useState("");

  const handleLogin = () => {
    if (pass === adminPass) {
      onLogin();
    } else {
      setError("パスワードが違います");
    }
  };

  return (
    <>
      <Header title="管理者ログイン" onBack={onBack} />
      <div style={styles.container}>
        <div style={{ ...styles.card, maxWidth: 400, margin: "40px auto" }} className="fade-in">
          <div style={{ textAlign: "center", marginBottom: 24 }}>
            <div style={{ fontSize: 36, marginBottom: 8 }} className="pop-in">🔒</div>
            <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>管理者ログイン</h2>
          </div>

          <div style={{ marginBottom: 16 }}>
            <label htmlFor="admin-pass" style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 6 }}>
              パスワード
            </label>
            <input
              id="admin-pass"
              type="password"
              style={styles.input}
              value={pass}
              onChange={(e) => { setPass(e.target.value); setError(""); }}
              onKeyDown={(e) => e.key === "Enter" && handleLogin()}
              placeholder="パスワードを入力"
            />
            {error && <div role="alert" style={{ color: "#EF4444", fontSize: 13, marginTop: 6 }}>{error}</div>}
          </div>

          <button style={{ ...styles.btn("#2563EB"), width: "100%" }} onClick={handleLogin}>
            ログイン
          </button>
        </div>
      </div>
    </>
  );
}

// ─── ADMIN DASHBOARD ─────────────────────────────────────
function AdminDashboard({ staffList, shiftsData, year, month, onChangeMonth, onNavigate, onLogout, deadlines, onSaveDeadline, onRemoveDeadline, groups }) {
  const [deadlineInput, setDeadlineInput] = useState("");

  const dlKey = `${year}-${month}`;
  const currentDeadline = deadlines[dlKey] || "";
  const _t = new Date();
  const todayStr = `${_t.getFullYear()}-${String(_t.getMonth() + 1).padStart(2, "0")}-${String(_t.getDate()).padStart(2, "0")}`;

  useEffect(() => {
    setDeadlineInput(currentDeadline);
  }, [currentDeadline]);
  const submitted = useMemo(() => {
    const key = `${year}-${month}`;
    return staffList.filter((s) => shiftsData[`${s.id}_${key}`]);
  }, [staffList, shiftsData, year, month]);

  const notSubmitted = useMemo(() => {
    const key = `${year}-${month}`;
    return staffList.filter((s) => !shiftsData[`${s.id}_${key}`]);
  }, [staffList, shiftsData, year, month]);

  return (
    <>
      <Header
        title="管理者メニュー"
        rightAction={
          <button style={styles.btnSm("#64748B", true)} onClick={onLogout}>
            ログアウト
          </button>
        }
      />
      <div style={styles.container}>
        <MonthSelector year={year} month={month} onChange={onChangeMonth} />

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10, marginBottom: 20 }}>
          {[
            { label: "スタッフ数", val: staffList.length, color: "#2563EB" },
            { label: "提出済み", val: submitted.length, color: "#10B981" },
            { label: "未提出", val: notSubmitted.length, color: "#F59E0B" },
          ].map((s) => (
            <div key={s.label} style={{ ...styles.card, textAlign: "center", padding: 16, marginBottom: 0 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: s.color }}>{s.val}</div>
              <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>{s.label}</div>
            </div>
          ))}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 20 }}>
          <button
            style={{ ...styles.card, marginBottom: 0, padding: "18px 20px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", border: "1.5px solid #2563EB", fontFamily: "inherit", textAlign: "left", background: "#EFF6FF" }}
            onClick={() => onNavigate("pdfView")}
          >
            <div>
              <div style={{ fontSize: 16, fontWeight: 700, color: "#2563EB" }}>📄 PDFカレンダー表示・出力</div>
              <div style={{ fontSize: 13, color: "#475569", marginTop: 2 }}>両店舗のシフト表をPDFで印刷・保存</div>
            </div>
            <span style={{ color: "#2563EB" }}>→</span>
          </button>

          {groups.map((gr) => (
            <button
              key={gr.id}
              style={{ ...styles.card, marginBottom: 0, padding: "18px 20px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", border: "1.5px solid #E2E8F0", fontFamily: "inherit", textAlign: "left", background: "#FFFFFF" }}
              onClick={() => onNavigate("calendar", gr.id)}
              onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#2563EB"; }}
              onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#E2E8F0"; }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 600, color: "#1E293B" }}>📋 {gr.name}（簡易表示）</div>
                <div style={{ fontSize: 13, color: "#64748B", marginTop: 2 }}>スタッフごとの出勤状況を一覧</div>
              </div>
              <span style={{ color: "#94A3B8" }}>→</span>
            </button>
          ))}
          <button
            style={{ ...styles.card, marginBottom: 0, padding: "18px 20px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", border: "1.5px solid #E2E8F0", fontFamily: "inherit", textAlign: "left", background: "#FFFFFF" }}
            onClick={() => onNavigate("staffManage")}
            onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#2563EB"; }}
            onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#E2E8F0"; }}
          >
            <div>
              <div style={{ fontSize: 16, fontWeight: 600, color: "#1E293B" }}>👥 スタッフ管理</div>
              <div style={{ fontSize: 13, color: "#64748B", marginTop: 2 }}>追加・編集・連絡先・グループ変更</div>
            </div>
            <span style={{ color: "#94A3B8" }}>→</span>
          </button>
          <button
            style={{ ...styles.card, marginBottom: 0, padding: "18px 20px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", border: "1.5px solid #E2E8F0", fontFamily: "inherit", textAlign: "left", background: "#FFFFFF" }}
            onClick={() => onNavigate("groupManage")}
            onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#2563EB"; }}
            onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#E2E8F0"; }}
          >
            <div>
              <div style={{ fontSize: 16, fontWeight: 600, color: "#1E293B" }}>🏪 店舗グループ管理</div>
              <div style={{ fontSize: 13, color: "#64748B", marginTop: 2 }}>店舗の追加・編集・削除</div>
            </div>
            <span style={{ color: "#94A3B8" }}>→</span>
          </button>
          <button
            style={{ ...styles.card, marginBottom: 0, padding: "18px 20px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", border: "1.5px solid #E2E8F0", fontFamily: "inherit", textAlign: "left", background: "#FFFFFF" }}
            onClick={() => onNavigate("changePass")}
            onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#2563EB"; }}
            onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#E2E8F0"; }}
          >
            <div>
              <div style={{ fontSize: 16, fontWeight: 600, color: "#1E293B" }}>🔑 パスワード変更</div>
              <div style={{ fontSize: 13, color: "#64748B", marginTop: 2 }}>管理者パスワードを変更</div>
            </div>
            <span style={{ color: "#94A3B8" }}>→</span>
          </button>
        </div>

        {notSubmitted.length > 0 && (
          <div style={styles.card}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 10, color: "#F59E0B" }}>
              ⚠ 未提出のスタッフ（{notSubmitted.length}名）
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {notSubmitted.map((s) => (
                <span key={s.id} style={styles.badge("#F59E0B")}>{getFullName(s)}</span>
              ))}
            </div>
          </div>
        )}

        {/* 提出期限設定 */}
        <div style={styles.card}>
          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 12 }}>⏰ シフト提出期限</div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input
              type="date"
              style={{ ...styles.input, flex: "1 1 180px" }}
              value={deadlineInput}
              onChange={(e) => setDeadlineInput(e.target.value)}
            />
            <button
              style={styles.btnSm("#2563EB")}
              onClick={() => {
                if (deadlineInput) onSaveDeadline(year, month, deadlineInput);
              }}
            >
              設定
            </button>
            {currentDeadline && (
              <button
                style={styles.btnSm("#EF4444", true)}
                onClick={() => { if (window.confirm(`${year}年${month}月の提出期限を解除しますか？`)) onRemoveDeadline(year, month); }}
              >
                解除
              </button>
            )}
          </div>
          {currentDeadline && (
            <div style={{ fontSize: 13, color: "#475569", marginTop: 8 }}>
              現在の期限: <strong>{currentDeadline}</strong>
              {currentDeadline < todayStr
                ? <span style={{ color: "#EF4444", marginLeft: 8 }}>（期限切れ — スタッフは編集不可）</span>
                : <span style={{ color: "#10B981", marginLeft: 8 }}>（受付中）</span>
              }
            </div>
          )}
          {!currentDeadline && (
            <div style={{ fontSize: 12, color: "#94A3B8", marginTop: 8 }}>
              ※ 期限を設定しない場合、スタッフはいつでもシフトを提出・変更できます
            </div>
          )}
        </div>
      </div>
    </>
  );
}

// ─── GROUP CALENDAR (simple horizontal table) ────────────
function GroupCalendar({ group, groups, staffList, shiftsData, year, month, onChangeMonth, onBack, parenOverrides, onToggleParen, eventOverrides, onToggleEvent, onSaveShift }) {
  const ownStaff = useMemo(() => staffList.filter((s) => s.group === group), [staffList, group]);
  const otherStaff = useMemo(() => staffList.filter((s) => s.group !== group), [staffList, group]);
  const allStaff = useMemo(() => [...ownStaff, ...otherStaff], [ownStaff, otherStaff]);
  const days = getDaysInMonth(year, month);

  const [editMode, setEditMode] = useState(false);
  const [editAction, setEditAction] = useState(null);

  const applyAction = (staffId, d) => {
    if (!editMode || !editAction) return;

    if (editAction === "paren") {
      onToggleParen(group, d, staffId);
      return;
    }
    if (editAction === "event") {
      onToggleEvent(group, d, staffId);
      return;
    }

    const key = `${staffId}_${year}-${month}`;
    const existing = shiftsData[key]?.shifts || {};
    const updated = { ...existing };

    if (editAction === "work") {
      updated[d] = "work";
    } else if (editAction === "clear") {
      if (!updated[d]) return; // nothing to remove
      if (!window.confirm(`${month}月${d}日のこのスタッフのシフトを削除します。よろしいですか？`)) return;
      delete updated[d];
    }
    onSaveShift(staffId, year, month, updated);
  };

  const actionButtons = [
    { key: "work", label: "○ 出勤", color: "#2563EB", bg: "#EFF6FF" },
    { key: "clear", label: "ー 削除", color: "#EF4444", bg: "#FEF2F2" },
    { key: "paren", label: "( ) 括弧切替", color: "#6366F1", bg: "#EEF2FF" },
    { key: "event", label: "🎪 イベント", color: "#F59E0B", bg: "#FFFBEB" },
  ];

  return (
    <>
      <Header title={groups.find((g) => g.id === group)?.name || group} onBack={onBack} />
      <div style={{ ...styles.container, maxWidth: 1200 }}>
        <MonthSelector year={year} month={month} onChange={onChangeMonth} />

        {/* Edit Mode Toggle */}
        <div style={{
          ...styles.card, padding: "12px 16px", marginBottom: 12,
          display: "flex", alignItems: "center", justifyContent: "space-between",
          border: editMode ? "2px solid #2563EB" : "1px solid #E2E8F0",
          background: editMode ? "#F8FAFF" : "#FFFFFF",
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 16 }}>{editMode ? "✏️" : "👁"}</span>
            <span style={{ fontSize: 14, fontWeight: 600, color: editMode ? "#2563EB" : "#475569" }}>
              {editMode ? "編集モード ON" : "閲覧モード"}
            </span>
          </div>
          <button
            style={{
              ...styles.btnSm(editMode ? "#EF4444" : "#2563EB"),
              minWidth: 100,
            }}
            onClick={() => {
              setEditMode(!editMode);
              setEditAction(null);
            }}
          >
            {editMode ? "編集を終了" : "✏️ 編集する"}
          </button>
        </div>

        {/* Action Buttons (visible only in edit mode) */}
        {editMode && (
          <div style={{
            ...styles.card, padding: "12px 16px", marginBottom: 12,
            position: "sticky", top: 56, zIndex: 50,
            boxShadow: "0 4px 12px rgba(0,0,0,0.1)",
          }}>
            <div style={{ fontSize: 12, color: "#64748B", marginBottom: 8 }}>
              操作を選んでから、表のセルをタップしてください
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {actionButtons.map((ab) => (
                <button
                  key={ab.key}
                  aria-pressed={editAction === ab.key}
                  style={{
                    padding: "8px 14px",
                    borderRadius: 8,
                    border: editAction === ab.key ? `2.5px solid ${ab.color}` : "1.5px solid #E2E8F0",
                    background: editAction === ab.key ? ab.bg : "#FFFFFF",
                    color: ab.color,
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: "inherit",
                    transition: "all 0.15s",
                    boxShadow: editAction === ab.key ? `0 0 0 3px ${ab.color}22` : "none",
                  }}
                  onClick={() => setEditAction(editAction === ab.key ? null : ab.key)}
                >
                  {ab.label}
                </button>
              ))}
            </div>
            {editAction && (
              <div style={{ fontSize: 12, color: "#2563EB", marginTop: 8, fontWeight: 500 }}>
                ▶ 「{actionButtons.find((a) => a.key === editAction)?.label}」を選択中 — セルをタップして適用
              </div>
            )}
          </div>
        )}

        {allStaff.length === 0 ? (
          <div style={{ ...styles.card, textAlign: "center", color: "#64748B" }}>
            スタッフが登録されていません
          </div>
        ) : (
          <div style={{ ...styles.card, padding: 0, overflow: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr>
                  <th style={{
                    position: "sticky", left: 0, background: "#F1F5F9", padding: "10px 12px",
                    textAlign: "left", fontWeight: 600, borderBottom: "2px solid #E2E8F0",
                    minWidth: 80, zIndex: 2, fontSize: 13, color: "#475569",
                  }}>
                    名前
                  </th>
                  {Array.from({ length: days }, (_, i) => {
                    const d = i + 1;
                    const dow = getDayOfWeek(year, month, d);
                    const col = getDayColor(year, month, d);
                    const we = isWeekend(year, month, d);
                    const hol = getHoliday(year, month, d);
                    return (
                      <th key={d} title={hol || undefined} style={{
                        padding: "6px 0", textAlign: "center",
                        borderBottom: "2px solid #E2E8F0",
                        background: hol ? "#FEF2F2" : we ? "#F8FAFC" : "#F1F5F9",
                        minWidth: 36, fontWeight: 600,
                      }}>
                        <div style={{ color: col, fontSize: 13 }}>{d}</div>
                        <div style={{ color: col, fontSize: 10, opacity: 0.7 }}>{hol ? "祝" : dow}</div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {allStaff.map((staff, idx) => {
                  const key = `${staff.id}_${year}-${month}`;
                  const shiftEntry = shiftsData[key];
                  const shifts = shiftEntry?.shifts || {};
                  const workDays = Object.values(shifts).filter((v) => v === "work").length;
                  const isOther = staff.group !== group;
                  const bgColor = idx % 2 === 0 ? "#FFFFFF" : "#FAFBFC";
                  return (
                    <tr key={staff.id} style={{ background: bgColor }}>
                      <td style={{
                        position: "sticky", left: 0, padding: "10px 12px",
                        fontWeight: 500, borderBottom: "1px solid #F1F5F9",
                        background: bgColor,
                        zIndex: 1, whiteSpace: "nowrap", fontSize: 13,
                      }}>
                        {getFullName(staff)}
                        {isOther && (
                          <span style={{ ...styles.badge("#6366F1"), marginLeft: 6, fontSize: 10 }}>他店舗</span>
                        )}
                        {!shiftEntry && (
                          <span style={{ ...styles.badge("#F59E0B"), marginLeft: 6, fontSize: 10 }}>未提出</span>
                        )}
                        <div style={{ fontSize: 11, fontWeight: 600, color: workDays > 0 ? "#2563EB" : "#94A3B8", marginTop: 3 }}>
                          出勤 {workDays}日
                        </div>
                      </td>
                      {Array.from({ length: days }, (_, i) => {
                        const d = i + 1;
                        const val = shifts[d];
                        const st = val ? SHIFT_TYPES[val] : null;
                        const we = isWeekend(year, month, d);
                        const canClick = editMode && editAction;

                        let cellContent = st?.emoji || "ー";
                        let cellColor = st?.color || "#E2E8F0";
                        let cellBg = val ? st.bg : we ? "#FAFAFA" : "transparent";
                        let cellDecoration = "none";
                        let cellFontSize = 14;
                        let cellPadding = "8px 0";

                        if (val === "work") {
                          const overrideKey = ovKey(group, year, month, d, staff.id);
                          const isEvent = !!eventOverrides[overrideKey];
                          const overridden = !!parenOverrides[overrideKey];
                          const hasParen = showParen(isOther, overridden);
                          const displayName = getLastName(staff);
                          cellContent = isEvent
                            ? `${displayName}(イベ)`
                            : hasParen ? `(${displayName})` : displayName;
                          cellColor = isEvent ? "#EF4444" : hasParen ? "#6366F1" : st.color;
                          cellBg = isEvent ? "#FEF2F2" : st.bg;
                          cellDecoration = isEvent ? "line-through" : "none";
                          cellFontSize = 12;
                          cellPadding = "4px 2px";
                        }

                        return (
                          <td key={d}
                            role={canClick ? "button" : undefined}
                            tabIndex={canClick ? 0 : undefined}
                            aria-label={canClick ? `${getFullName(staff)} ${month}月${d}日` : undefined}
                            onKeyDown={canClick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); applyAction(staff.id, d); } } : undefined}
                            style={{
                            textAlign: "center", padding: cellPadding,
                            borderBottom: "1px solid #F1F5F9",
                            background: cellBg,
                            fontWeight: val === "work" ? 600 : 700,
                            fontSize: cellFontSize,
                            color: cellColor,
                            textDecoration: cellDecoration,
                            cursor: canClick ? "pointer" : "default",
                            outline: canClick ? "1px dashed #CBD5E1" : "none",
                          }}
                          onClick={() => canClick && applyAction(staff.id, d)}
                          onMouseEnter={(e) => { if (canClick) e.currentTarget.style.background = "#E0E7FF"; }}
                          onMouseLeave={(e) => { if (canClick) e.currentTarget.style.background = cellBg; }}
                          >
                            {cellContent}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}


// ─── PDF CALENDAR PAGE ───────────────────────────────────
function PDFCalendarPage({ staffList, shiftsData, year, month, onChangeMonth, onBack, parenOverrides, onToggleParen, eventOverrides, onToggleEvent, groups, onSaveShift, confirmations, onConfirm, onUnconfirm }) {
  const days = getDaysInMonth(year, month);
  const [editMode, setEditMode] = useState(false);
  const [editAction, setEditAction] = useState(null);
  const isConfirmed = !!confirmations[`${year}-${month}`];

  const buildDayEntries = (viewGroup) => {
    const entries = {};
    for (let d = 1; d <= days; d++) {
      const primary = [];
      const secondary = [];

      staffList.forEach((staff) => {
        const shiftEntry = shiftsData[`${staff.id}_${year}-${month}`];
        if (!shiftEntry) return;
        if (shiftEntry.shifts[d] !== "work") return;

        // Skip if marked as event dispatch
        if (eventOverrides[ovKey(viewGroup, year, month, d, staff.id)]) return;

        const displayName = getLastName(staff);
        const isOtherGroup = staff.group !== viewGroup;
        const overridden = !!parenOverrides[ovKey(viewGroup, year, month, d, staff.id)];
        const useParen = showParen(isOtherGroup, overridden);

        if (useParen) {
          secondary.push({ name: `(${displayName})`, staffId: staff.id, day: d, viewGroup });
        } else {
          primary.push({ name: displayName, staffId: staff.id, day: d, viewGroup });
        }
      });

      entries[d] = { primary, secondary };
    }
    return entries;
  };

  const allGroupEntries = useMemo(() => {
    const result = {};
    groups.forEach((gr) => {
      result[gr.id] = buildDayEntries(gr.id);
    });
    return result;
  }, [staffList, shiftsData, year, month, parenOverrides, eventOverrides, groups]);

  const contactList = useMemo(() => {
    return staffList.filter((s) => s.phone && s.phone.trim() !== "");
  }, [staffList]);

  const monthStr = `${year}.${String(month).padStart(2, "0")}`;

  // Generate calendar page HTML for a group
  const renderCalendarHTML = (title, entries) => {
    const firstDay = new Date(year, month - 1, 1).getDay();
    const cells = [];
    for (let i = 0; i < firstDay; i++) cells.push(null);
    for (let d = 1; d <= days; d++) cells.push(d);
    while (cells.length % 7 !== 0) cells.push(null);
    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

    const weekHeaders = ["日", "月", "火", "水", "木", "金", "土"]
      .map((d, i) => `<th class="${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${d}</th>`)
      .join("");

    const tbody = weeks.map(week =>
      "<tr>" + week.map((d, di) => {
        if (d === null) return '<td class="empty-day"></td>';
        const entry = entries[d];
        const hol = getHoliday(year, month, d);
        const dayClass = (di === 0 || hol) ? "sun" : di === 6 ? "sat" : "";
        const holHtml = hol ? `<span class="pdf-holiday">${escapeHtml(hol)}</span>` : "";
        const names = entry ? [
          ...entry.primary.map(e => `<span class="pdf-name">${escapeHtml(e.name)}</span>`),
          ...entry.secondary.map(e => `<span class="pdf-name secondary">${escapeHtml(e.name)}</span>`)
        ].join("") : "";
        return `<td class="${dayClass}"><span class="pdf-daynum ${dayClass}">${d}</span>${holHtml}${names}</td>`;
      }).join("") + "</tr>"
    ).join("");

    const contactsHTML = contactList.length > 0 ? `
      <div class="pdf-contacts">
        <div class="pdf-contacts-title">【連絡先】</div>
        <div class="pdf-contacts-list">
          ${contactList.map(c => `
            <div class="pdf-contact-item">
              <span class="pdf-contact-name">${escapeHtml(getLastName(c))}</span>
              <span class="pdf-contact-phone">${escapeHtml(c.phone)}</span>
            </div>
          `).join("")}
        </div>
      </div>
    ` : "";

    return `
      <div class="pdf-page">
        <div class="pdf-header">
          <div class="pdf-month">${escapeHtml(monthStr)}</div>
          <div class="pdf-title">${escapeHtml(title)}</div>
        </div>
        <table class="pdf-calendar">
          <thead><tr>${weekHeaders}</tr></thead>
          <tbody>${tbody}</tbody>
        </table>
        ${contactsHTML}
      </div>
    `;
  };

  const handlePrint = () => {
    const allPages = groups.map((gr) =>
      renderCalendarHTML(gr.name, allGroupEntries[gr.id] || {})
    ).join("\n");

    const html = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <title>${monthStr} シフト表</title>
  <style>
    @page { size: A4 portrait; margin: 8mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: 'Noto Sans JP', 'Hiragino Sans', 'Yu Gothic', 'Meiryo', sans-serif;
      color: #000;
      background: #E5E7EB;
    }
    .toolbar {
      max-width: 210mm;
      margin: 0 auto 20px;
      display: flex;
      gap: 10px;
      justify-content: center;
      flex-wrap: wrap;
    }
    .toolbar button {
      padding: 12px 28px;
      font-size: 15px;
      font-weight: 600;
      border-radius: 8px;
      border: none;
      background: #2563EB;
      color: white;
      cursor: pointer;
      font-family: inherit;
    }
    .toolbar button.secondary {
      background: #64748B;
    }
    .toolbar .hint {
      width: 100%;
      text-align: center;
      color: #475569;
      font-size: 13px;
      margin-top: 6px;
    }
    .pdf-page {
      width: 210mm;
      height: 296mm;
      padding: 6mm 6mm 4mm;
      margin: 0 auto 20px;
      background: white;
      box-shadow: 0 2px 8px rgba(0,0,0,0.15);
      page-break-after: always;
      overflow: hidden;
    }
    .pdf-page:last-child { page-break-after: auto; }
    .pdf-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 3mm;
      padding: 0 2mm 1.5mm;
      border-bottom: 1px solid #000;
    }
    .pdf-month {
      font-size: 18pt;
      font-weight: 700;
      letter-spacing: 0.02em;
      border-bottom: 2px solid #000;
      padding-bottom: 1mm;
    }
    .pdf-title {
      font-size: 14pt;
      font-weight: 500;
    }
    .pdf-calendar {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      margin-bottom: 2mm;
    }
    .pdf-calendar th {
      border: 1px solid #333;
      padding: 1mm 0;
      font-size: 9pt;
      font-weight: 600;
      text-align: center;
      background: #F5F5F5;
    }
    .pdf-calendar th.sun { color: #C00000; }
    .pdf-calendar th.sat { color: #0070C0; }
    .pdf-calendar td {
      border: 1px solid #333;
      vertical-align: top;
      padding: 0.8mm 0.5mm 1mm;
      height: 22mm;
      font-size: 8pt;
      line-height: 1.25;
      overflow: hidden;
      text-align: center;
    }
    .pdf-calendar td.sun { background: #FDF4F4; }
    .pdf-calendar td.sat { background: #F4F8FD; }
    .pdf-calendar td.empty-day { background: #FAFAFA; }
    .pdf-daynum {
      font-weight: 700;
      font-size: 9pt;
      display: block;
      margin-bottom: 0.3mm;
      text-align: center;
    }
    .pdf-daynum.sun { color: #C00000; }
    .pdf-daynum.sat { color: #0070C0; }
    .pdf-name {
      display: block;
      font-size: 8pt;
      font-weight: 500;
      line-height: 1.25;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
    }
    .pdf-name.secondary {
      color: #555;
      font-weight: 400;
    }
    .pdf-holiday {
      display: block;
      font-size: 6pt;
      font-weight: 600;
      color: #C00000;
      line-height: 1.05;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pdf-contacts {
      margin-top: 2mm;
      padding: 2mm 4mm;
      border: 1px solid #333;
      background: #FAFAFA;
    }
    .pdf-contacts-title {
      font-size: 10pt;
      font-weight: 700;
      margin-bottom: 1.5mm;
      letter-spacing: 0.05em;
    }
    .pdf-contacts-list {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 1mm 4mm;
      font-size: 9pt;
    }
    .pdf-contact-item {
      display: flex;
      align-items: baseline;
      gap: 2mm;
    }
    .pdf-contact-item::before {
      content: "・";
      margin-right: 0.5mm;
    }
    .pdf-contact-name {
      min-width: 10mm;
      font-weight: 600;
    }
    .pdf-contact-phone {
      font-weight: 400;
      letter-spacing: 0.02em;
    }
    @media print {
      body { background: white; padding: 0; }
      .toolbar { display: none !important; }
      .pdf-page { box-shadow: none; margin: 0; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <button onclick="window.print()">🖨 印刷 / PDF保存</button>
    <button class="secondary" onclick="window.close()">閉じる</button>
    <div class="hint">「印刷 / PDF保存」を押して、送信先で「PDFに保存」を選ぶとPDFが作成できます。</div>
  </div>
  ${allPages}
</body>
</html>`;

    // Download HTML file (works inside sandboxed iframes)
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `シフト表_${monthStr}.html`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <>
      <Header
        title="PDFカレンダー表示"
        onBack={onBack}
        rightAction={
          <button style={styles.btn("#2563EB")} onClick={handlePrint}>
            📥 PDF用ファイルをダウンロード
          </button>
        }
      />
      <div className="no-print" style={styles.container}>
        <MonthSelector year={year} month={month} onChange={onChangeMonth} />
        <div style={{ ...styles.card, background: "#FFFBEB", borderColor: "#FDE68A" }}>
          <div style={{ fontSize: 13, color: "#92400E", lineHeight: 1.7 }}>
            <strong>📥 PDFの作り方：</strong><br />
            ① 右上の「📥 PDF用ファイルをダウンロード」ボタンをクリック<br />
            ② <strong>HTMLファイル</strong>がダウンロードされます<br />
            ③ ダウンロードしたファイルを<strong>ダブルクリックで開く</strong>（ブラウザで開きます）<br />
            ④ 開いた画面で「印刷 / PDF保存」ボタン → 送信先で「<strong>PDFに保存</strong>」を選択
          </div>
        </div>

        {/* Confirm / Unconfirm */}
        <div style={{
          ...styles.card, padding: "16px 20px",
          border: isConfirmed ? "2px solid #10B981" : "1.5px solid #E2E8F0",
          background: isConfirmed ? "#F0FDF4" : "#FFFFFF",
        }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
            <div>
              <div style={{ fontSize: 15, fontWeight: 700, color: isConfirmed ? "#10B981" : "#475569" }}>
                {isConfirmed ? "✅ シフト確定済み" : "シフト未確定"}
              </div>
              <div style={{ fontSize: 12, color: isConfirmed ? "#065F46" : "#94A3B8", marginTop: 2 }}>
                {isConfirmed
                  ? `${year}年${month}月のシフトは確定済みです。スタッフ画面にカレンダーが表示されています。`
                  : "確定するとスタッフ画面でカレンダーが閲覧できるようになります。"
                }
              </div>
            </div>
            {isConfirmed ? (
              <button
                style={styles.btnSm("#EF4444", true)}
                onClick={() => { if (window.confirm(`${year}年${month}月の確定を解除しますか？\nスタッフ画面からカレンダーが見えなくなります。`)) onUnconfirm(year, month); }}
              >
                確定を解除
              </button>
            ) : (
              <button
                style={styles.btn("#10B981")}
                onClick={() => onConfirm(year, month)}
              >
                ✅ シフトを確定する
              </button>
            )}
          </div>
        </div>

        {/* Edit Mode Toggle */}
        <div style={{
          ...styles.card, padding: "12px 16px", marginBottom: 12,
          display: "flex", alignItems: "center", justifyContent: "space-between",
          border: editMode ? "2px solid #2563EB" : "1px solid #E2E8F0",
          background: editMode ? "#F8FAFF" : "#FFFFFF",
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 16 }}>{editMode ? "✏️" : "👁"}</span>
            <span style={{ fontSize: 14, fontWeight: 600, color: editMode ? "#2563EB" : "#475569" }}>
              {editMode ? "編集モード ON" : "閲覧モード"}
            </span>
          </div>
          <button
            style={{ ...styles.btnSm(editMode ? "#EF4444" : "#2563EB"), minWidth: 100 }}
            onClick={() => { setEditMode(!editMode); setEditAction(null); }}
          >
            {editMode ? "編集を終了" : "✏️ 編集する"}
          </button>
        </div>

        {editMode && (
          <div style={{
            ...styles.card, padding: "12px 16px", marginBottom: 12,
            position: "sticky", top: 56, zIndex: 50,
            boxShadow: "0 4px 12px rgba(0,0,0,0.1)",
          }}>
            <div style={{ fontSize: 12, color: "#64748B", marginBottom: 8 }}>
              操作を選んでから、カレンダーの名前をタップしてください
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {[
                { key: "paren", label: "( ) 括弧切替", color: "#6366F1", bg: "#EEF2FF" },
                { key: "event", label: "🎪 イベント", color: "#F59E0B", bg: "#FFFBEB" },
              ].map((ab) => (
                <button
                  key={ab.key}
                  style={{
                    padding: "8px 14px", borderRadius: 8,
                    border: editAction === ab.key ? `2.5px solid ${ab.color}` : "1.5px solid #E2E8F0",
                    background: editAction === ab.key ? ab.bg : "#FFFFFF",
                    color: ab.color, fontSize: 13, fontWeight: 600,
                    cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s",
                    boxShadow: editAction === ab.key ? `0 0 0 3px ${ab.color}22` : "none",
                  }}
                  onClick={() => setEditAction(editAction === ab.key ? null : ab.key)}
                >
                  {ab.label}
                </button>
              ))}
            </div>
            {editAction && (
              <div style={{ fontSize: 12, color: "#2563EB", marginTop: 8, fontWeight: 500 }}>
                ▶ 「{editAction === "paren" ? "( ) 括弧切替" : "🎪 イベント"}」を選択中 — 名前をタップして適用
              </div>
            )}
          </div>
        )}

        <div style={{ fontSize: 13, color: "#64748B", textAlign: "center", margin: "16px 0 8px" }}>
          ↓ 以下がPDFに出力される内容（画面プレビュー）です ↓
        </div>
      </div>

      <div id="print-area">
        <style>{`
          .pdf-page {
            width: 194mm;
            padding: 4mm 2mm;
            margin: 0 auto 20px;
            background: white;
            box-sizing: border-box;
            font-family: 'Noto Sans JP', 'Hiragino Sans', 'Yu Gothic', 'Meiryo', sans-serif;
            color: #000;
          }
          .pdf-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 3mm;
            padding: 0 2mm 1.5mm;
            border-bottom: 1px solid #000;
          }
          .pdf-month {
            font-size: 18pt;
            font-weight: 700;
            letter-spacing: 0.02em;
            border-bottom: 2px solid #000;
            padding-bottom: 1mm;
          }
          .pdf-title {
            font-size: 14pt;
            font-weight: 500;
          }
          .pdf-calendar {
            width: 100%;
            border-collapse: collapse;
            table-layout: fixed;
            margin-bottom: 2mm;
          }
          .pdf-calendar th {
            border: 1px solid #333;
            padding: 1mm 0;
            font-size: 9pt;
            font-weight: 600;
            text-align: center;
            background: #F5F5F5;
          }
          .pdf-calendar th.sun { color: #C00000; }
          .pdf-calendar th.sat { color: #0070C0; }
          .pdf-calendar td {
            border: 1px solid #333;
            vertical-align: top;
            padding: 0.8mm 0.5mm 1mm;
            height: 22mm;
            font-size: 8pt;
            line-height: 1.25;
            overflow: hidden;
            text-align: center;
          }
          .pdf-calendar td.sun { background: #FDF4F4; }
          .pdf-calendar td.sat { background: #F4F8FD; }
          .pdf-calendar td.empty-day { background: #FAFAFA; border: 1px solid #DDD; }
          .pdf-daynum {
            font-weight: 700;
            font-size: 9pt;
            display: block;
            margin-bottom: 0.3mm;
            text-align: center;
          }
          .pdf-daynum.sun { color: #C00000; }
          .pdf-daynum.sat { color: #0070C0; }
          .pdf-name {
            display: block;
            font-size: 8pt;
            font-weight: 500;
            line-height: 1.25;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            text-align: center;
          }
          .pdf-name.secondary {
            color: #555;
            font-weight: 400;
          }
          .pdf-holiday {
            display: block;
            font-size: 6pt;
            font-weight: 600;
            color: #C00000;
            line-height: 1.05;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .pdf-contacts {
            margin-top: 2mm;
            padding: 2mm 4mm;
            border: 1px solid #333;
            background: #FAFAFA;
          }
          .pdf-contacts-title {
            font-size: 10pt;
            font-weight: 700;
            margin-bottom: 1.5mm;
            letter-spacing: 0.05em;
          }
          .pdf-contacts-list {
            display: grid;
            grid-template-columns: 1fr 1fr 1fr;
            gap: 1mm 4mm;
            font-size: 9pt;
          }
          .pdf-contact-item {
            display: flex;
            align-items: baseline;
            gap: 2mm;
          }
          .pdf-contact-item::before {
            content: "・";
            margin-right: 0.5mm;
          }
          .pdf-contact-name {
            min-width: 10mm;
            font-weight: 600;
          }
        `}</style>

        {groups.map((gr, gi) => (
          <div key={gr.id} className={`pdf-page${gi > 0 ? " page-break" : ""}`}>
            <CalendarPage
              monthStr={monthStr}
              title={gr.name}
              year={year}
              month={month}
              days={days}
              entries={allGroupEntries[gr.id] || {}}
              contacts={contactList}
              onToggleParen={onToggleParen}
              eventOverrides={eventOverrides}
              onToggleEvent={onToggleEvent}
              viewGroup={gr.id}
              staffList={staffList}
              shiftsData={shiftsData}
              editMode={editMode}
              editAction={editAction}
            />
          </div>
        ))}
      </div>
    </>
  );
}

function CalendarPage({ monthStr, title, year, month, days, entries, contacts, onToggleParen, eventOverrides, onToggleEvent, viewGroup, staffList, shiftsData, editMode, editAction }) {
  const firstDay = new Date(year, month - 1, 1).getDay();
  const cells = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= days; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  // Build event staff list per day (those hidden from PDF)
  const eventStaffByDay = useMemo(() => {
    const result = {};
    if (!eventOverrides || !staffList) return result;
    for (let d = 1; d <= days; d++) {
      const evStaff = [];
      staffList.forEach((staff) => {
        const shiftEntry = shiftsData?.[`${staff.id}_${year}-${month}`];
        if (!shiftEntry) return;
        if (shiftEntry.shifts[d] !== "work") return;
        if (eventOverrides[ovKey(viewGroup, year, month, d, staff.id)]) {
          evStaff.push({ name: getLastName(staff), staffId: staff.id });
        }
      });
      if (evStaff.length > 0) result[d] = evStaff;
    }
    return result;
  }, [eventOverrides, staffList, shiftsData, viewGroup, year, month, days]);

  const canClick = editMode && editAction;

  const handleNameClick = (vg, day, staffId) => {
    if (!canClick) return;
    if (editAction === "paren") onToggleParen(vg, day, staffId);
    else if (editAction === "event") onToggleEvent(vg, day, staffId);
  };

  const nameStyle = {
    cursor: canClick ? "pointer" : "default",
    borderRadius: 3,
    padding: "0 2px",
    transition: "background 0.15s",
    outline: canClick ? "1px dashed #CBD5E1" : "none",
  };

  return (
    <>
      <div className="pdf-header">
        <div className="pdf-month">{monthStr}</div>
        <div className="pdf-title">{title}</div>
      </div>

      <table className="pdf-calendar">
        <thead>
          <tr>
            {["日", "月", "火", "水", "木", "金", "土"].map((d, i) => (
              <th key={d} className={i === 0 ? "sun" : i === 6 ? "sat" : ""}>
                {d}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week, wi) => (
            <tr key={wi}>
              {week.map((d, di) => {
                if (d === null) {
                  return <td key={di} className="empty-day"></td>;
                }
                const entry = entries[d];
                const hasAny = entry && (entry.primary.length > 0 || entry.secondary.length > 0);
                const hol = getHoliday(year, month, d);
                const dayClass = (di === 0 || hol) ? "sun" : di === 6 ? "sat" : "";

                return (
                  <td key={di} className={dayClass}>
                    <span className={`pdf-daynum ${dayClass}`}>{d}</span>
                    {hol && <span className="pdf-holiday">{hol}</span>}
                    {hasAny && (
                      <>
                        {entry.primary.map((e, i) => (
                          <span
                            key={`p${i}`}
                            className="pdf-name"
                            style={nameStyle}
                            onClick={() => handleNameClick(e.viewGroup, e.day, e.staffId)}
                            onMouseEnter={(ev) => { if (canClick) ev.currentTarget.style.background = "#E0E7FF"; }}
                            onMouseLeave={(ev) => { if (canClick) ev.currentTarget.style.background = "transparent"; }}
                          >{e.name}</span>
                        ))}
                        {entry.secondary.map((e, i) => (
                          <span
                            key={`s${i}`}
                            className="pdf-name secondary"
                            style={nameStyle}
                            onClick={() => handleNameClick(e.viewGroup, e.day, e.staffId)}
                            onMouseEnter={(ev) => { if (canClick) ev.currentTarget.style.background = "#E0E7FF"; }}
                            onMouseLeave={(ev) => { if (canClick) ev.currentTarget.style.background = "transparent"; }}
                          >{e.name}</span>
                        ))}
                      </>
                    )}
                    {/* Show event-dispatched staff (strikethrough, only in edit mode) */}
                    {editMode && eventStaffByDay[d] && eventStaffByDay[d].map((ev, i) => (
                      <span
                        key={`ev${i}`}
                        className="pdf-name"
                        style={{
                          textDecoration: "line-through",
                          color: "#EF4444",
                          opacity: 0.7,
                          cursor: canClick ? "pointer" : "default",
                          borderRadius: 3,
                          padding: "0 2px",
                          fontSize: "8.5pt",
                          outline: canClick ? "1px dashed #FECACA" : "none",
                        }}
                        onClick={() => { if (canClick && editAction === "event") onToggleEvent(viewGroup, d, ev.staffId); }}
                        onMouseEnter={(e) => { if (canClick) e.currentTarget.style.background = "#FEE2E2"; }}
                        onMouseLeave={(e) => { if (canClick) e.currentTarget.style.background = "transparent"; }}
                      >{ev.name}(イベント)</span>
                    ))}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>

      {contacts.length > 0 && (
        <div className="pdf-contacts">
          <div className="pdf-contacts-title">【連絡先】</div>
          <div className="pdf-contacts-list">
            {contacts.map((c) => (
              <div key={c.id} className="pdf-contact-item">
                <span className="pdf-contact-name">{getLastName(c)}</span>
                <span>{c.phone}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

// ─── CHANGE PASSWORD ─────────────────────────────────────
function ChangePasswordPage({ adminPass, onSave, onBack }) {
  const [currentPass, setCurrentPass] = useState("");
  const [newPass, setNewPass] = useState("");
  const [confirmPass, setConfirmPass] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (submitting) return;
    setError("");
    if (currentPass !== adminPass) {
      setError("現在のパスワードが違います");
      return;
    }
    if (newPass.length < 4) {
      setError("新しいパスワードは4文字以上にしてください");
      return;
    }
    if (newPass !== confirmPass) {
      setError("新しいパスワードが一致しません");
      return;
    }
    setSubmitting(true);
    const ok = await onSave(newPass);
    setSubmitting(false);
    if (ok) setSuccess(true);
    else setError("保存に失敗しました。通信状況を確認してもう一度お試しください。");
  };

  if (success) {
    return (
      <>
        <Header title="パスワード変更" onBack={onBack} />
        <div style={styles.container}>
          <div style={{ ...styles.card, textAlign: "center", padding: "48px 24px" }} className="scale-in">
            <div style={{ fontSize: 48, marginBottom: 16 }} className="pop-in">✅</div>
            <h2 style={{ fontSize: 20, fontWeight: 700, margin: "0 0 8px", color: "#1E293B" }}>
              パスワードを変更しました
            </h2>
            <p style={{ color: "#64748B", fontSize: 14, margin: "0 0 32px" }}>
              次回から新しいパスワードでログインしてください
            </p>
            <button style={styles.btn("#2563EB")} onClick={onBack}>
              管理者メニューに戻る
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <Header title="パスワード変更" onBack={onBack} />
      <div style={styles.container}>
        <div style={{ ...styles.card, maxWidth: 400, margin: "24px auto" }} className="fade-in">
          <div style={{ textAlign: "center", marginBottom: 24 }}>
            <div style={{ fontSize: 36, marginBottom: 8 }}>🔑</div>
            <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>管理者パスワード変更</h2>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div>
              <label htmlFor="cp-current" style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 6 }}>
                現在のパスワード
              </label>
              <input
                id="cp-current"
                type="password"
                style={styles.input}
                value={currentPass}
                onChange={(e) => { setCurrentPass(e.target.value); setError(""); }}
                placeholder="現在のパスワード"
              />
            </div>
            <div>
              <label htmlFor="cp-new" style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 6 }}>
                新しいパスワード
              </label>
              <input
                id="cp-new"
                type="password"
                style={styles.input}
                value={newPass}
                onChange={(e) => { setNewPass(e.target.value); setError(""); }}
                placeholder="4文字以上"
              />
            </div>
            <div>
              <label htmlFor="cp-confirm" style={{ fontSize: 13, fontWeight: 600, color: "#475569", display: "block", marginBottom: 6 }}>
                新しいパスワード（確認）
              </label>
              <input
                id="cp-confirm"
                type="password"
                style={styles.input}
                value={confirmPass}
                onChange={(e) => { setConfirmPass(e.target.value); setError(""); }}
                onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
                placeholder="もう一度入力"
              />
            </div>

            {error && (
              <div style={{ color: "#EF4444", fontSize: 13, textAlign: "center", padding: "8px 0" }}>
                {error}
              </div>
            )}

            <button style={{ ...styles.btn(submitting ? "#94A3B8" : "#2563EB"), width: "100%", marginTop: 4, cursor: submitting ? "not-allowed" : "pointer" }} onClick={handleSubmit} disabled={submitting}>
              {submitting ? "変更中..." : "パスワードを変更する"}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

// ─── STAFF MANAGEMENT ────────────────────────────────────
function StaffManagePage({ staffList, groups, onAddStaff, onUpdateStaff, onDeleteStaff, onBack }) {
  const [newLastName, setNewLastName] = useState("");
  const [newFirstName, setNewFirstName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newGroup, setNewGroup] = useState(groups[0]?.id || "");
  const [addError, setAddError] = useState("");
  const [editId, setEditId] = useState(null);
  const [editLastName, setEditLastName] = useState("");
  const [editFirstName, setEditFirstName] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editGroup, setEditGroup] = useState(groups[0]?.id || "");
  const [editError, setEditError] = useState("");

  const addStaff = () => {
    const lastName = newLastName.trim();
    if (!lastName) { setAddError("苗字を入力してください"); return; }
    if (!newGroup) { setAddError("店舗を選択してください"); return; }
    const firstName = newFirstName.trim();
    onAddStaff({
      id: genId(),
      lastName,
      firstName,
      name: `${lastName} ${firstName}`.trim(), // legacy compatibility
      phone: newPhone.trim(),
      group: newGroup,
    });
    setNewLastName("");
    setNewFirstName("");
    setNewPhone("");
    setAddError("");
  };

  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const deleteStaff = (id) => {
    if (confirmDeleteId === id) {
      onDeleteStaff(id);
      setConfirmDeleteId(null);
    } else {
      setConfirmDeleteId(id);
    }
  };

  const startEdit = (staff) => {
    setEditId(staff.id);
    setEditError("");
    // Backward compat: if lastName not set, try to split old name field
    if (staff.lastName !== undefined) {
      setEditLastName(staff.lastName || "");
      setEditFirstName(staff.firstName || "");
    } else {
      const parts = (staff.name || "").split(/[\s　]/);
      setEditLastName(parts[0] || "");
      setEditFirstName(parts.slice(1).join(" ") || "");
    }
    setEditPhone(staff.phone || "");
    setEditGroup(staff.group);
  };

  const saveEdit = () => {
    const lastName = editLastName.trim();
    if (!lastName) { setEditError("苗字を入力してください"); return; }
    const firstName = editFirstName.trim();
    const orig = staffList.find((s) => s.id === editId) || {};
    onUpdateStaff({
      ...orig,
      id: editId,
      lastName,
      firstName,
      name: `${lastName} ${firstName}`.trim(),
      phone: editPhone.trim(),
      group: editGroup,
    });
    setEditId(null);
    setEditError("");
  };

  return (
    <>
      <Header title="スタッフ管理" onBack={onBack} />
      <div style={styles.container}>
        <div style={styles.card}>
          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 12 }}>➕ スタッフを追加</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                style={{ ...styles.input, flex: 1 }}
                placeholder="苗字（必須）例: 山田"
                value={newLastName}
                onChange={(e) => setNewLastName(e.target.value)}
              />
              <input
                style={{ ...styles.input, flex: 1 }}
                placeholder="名前（任意）例: 太郎"
                value={newFirstName}
                onChange={(e) => setNewFirstName(e.target.value)}
              />
            </div>
            <input
              style={styles.input}
              placeholder="電話番号（例: 080-1234-5678）※PDFの連絡先に表示"
              value={newPhone}
              onChange={(e) => setNewPhone(e.target.value)}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <select
                style={{ ...styles.select, flex: 1 }}
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
              >
                {groups.map((gr) => (
                  <option key={gr.id} value={gr.id}>{gr.name}</option>
                ))}
              </select>
              <button style={styles.btn("#2563EB")} onClick={addStaff}>追加</button>
            </div>
            {addError && <div role="alert" style={{ color: "#EF4444", fontSize: 13 }}>{addError}</div>}
            <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
              ※ PDFカレンダーには<strong>苗字のみ</strong>が表示されます
            </div>
          </div>
        </div>

        {groups.map((gr) => {
          const members = staffList.filter((s) => s.group === gr.id);
          return (
            <div key={gr.id} style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#64748B", marginBottom: 8, paddingLeft: 4 }}>
                {gr.name}（{members.length}名）
              </div>
              {members.length === 0 ? (
                <div style={{ ...styles.card, textAlign: "center", color: "#94A3B8", fontSize: 13 }}>
                  スタッフなし
                </div>
              ) : (
                members.map((staff) => (
                  <div key={staff.id} style={{ ...styles.card, marginBottom: 6, padding: "12px 16px" }}>
                    {editId === staff.id ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ display: "flex", gap: 8 }}>
                          <input
                            style={{ ...styles.input, flex: 1 }}
                            value={editLastName}
                            onChange={(e) => setEditLastName(e.target.value)}
                            placeholder="苗字"
                          />
                          <input
                            style={{ ...styles.input, flex: 1 }}
                            value={editFirstName}
                            onChange={(e) => setEditFirstName(e.target.value)}
                            placeholder="名前（任意）"
                          />
                        </div>
                        <input
                          style={styles.input}
                          value={editPhone}
                          onChange={(e) => setEditPhone(e.target.value)}
                          placeholder="電話番号"
                        />
                        <div style={{ display: "flex", gap: 8 }}>
                          <select
                            style={{ ...styles.select, flex: 1 }}
                            value={editGroup}
                            onChange={(e) => setEditGroup(e.target.value)}
                          >
                            {groups.map((gr) => (
                              <option key={gr.id} value={gr.id}>{gr.name}</option>
                            ))}
                          </select>
                          <button style={styles.btnSm("#10B981")} onClick={saveEdit}>保存</button>
                          <button style={styles.btnSm("#64748B", true)} onClick={() => { setEditId(null); setEditError(""); }}>取消</button>
                        </div>
                        {editError && <div role="alert" style={{ color: "#EF4444", fontSize: 12 }}>{editError}</div>}
                      </div>
                    ) : (
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 15, fontWeight: 600 }}>
                            {getLastName(staff)}
                            {staff.firstName && (
                              <span style={{ color: "#64748B", fontWeight: 400, marginLeft: 6 }}>
                                {staff.firstName}
                              </span>
                            )}
                          </div>
                          {staff.phone && (
                            <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>📞 {staff.phone}</div>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
                          <button style={styles.btnSm("#2563EB", true)} onClick={() => { startEdit(staff); setConfirmDeleteId(null); }}>編集</button>
                          {confirmDeleteId === staff.id ? (
                            <>
                              <span style={{ fontSize: 12, color: "#EF4444", fontWeight: 500 }}>削除する？</span>
                              <button style={styles.btnSm("#EF4444")} onClick={() => deleteStaff(staff.id)}>はい</button>
                              <button style={styles.btnSm("#64748B", true)} onClick={() => setConfirmDeleteId(null)}>いいえ</button>
                            </>
                          ) : (
                            <button style={styles.btnSm("#EF4444", true)} onClick={() => deleteStaff(staff.id)}>削除</button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

// ─── GROUP MANAGEMENT ────────────────────────────────────
function GroupManagePage({ groups, staffList, onAddGroup, onUpdateGroup, onDeleteGroup, onReorder, onBack }) {
  const [newName, setNewName] = useState("");
  const [addError, setAddError] = useState("");
  const [editId, setEditId] = useState(null);
  const [editName, setEditName] = useState("");

  const addGroup = () => {
    const name = newName.trim();
    if (!name) { setAddError("店舗グループ名を入力してください"); return; }
    const maxOrder = groups.reduce((max, g) => Math.max(max, g.sort_order || 0), 0);
    onAddGroup({ id: genId(), name, sort_order: maxOrder + 1 });
    setNewName("");
    setAddError("");
  };

  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const deleteGroup = (id) => {
    // Guard: do not delete a group that still has staff (would orphan them)
    const members = (staffList || []).filter((s) => s.group === id);
    if (members.length > 0) {
      const gname = groups.find((g) => g.id === id)?.name || "この店舗";
      notify(`「${gname}」には${members.length}名のスタッフが所属しています。先に各スタッフを別の店舗へ移動してから削除してください。`, "error");
      setConfirmDeleteId(null);
      return;
    }
    if (confirmDeleteId === id) {
      onDeleteGroup(id);
      setConfirmDeleteId(null);
    } else {
      setConfirmDeleteId(id);
    }
  };

  const startEdit = (group) => {
    setEditId(group.id);
    setEditName(group.name);
  };

  const saveEdit = () => {
    const name = editName.trim();
    if (!name) return;
    const orig = groups.find((g) => g.id === editId) || {};
    onUpdateGroup({ ...orig, id: editId, name });
    setEditId(null);
  };

  const moveUp = (idx) => {
    if (idx === 0) return;
    const updated = [...groups];
    [updated[idx - 1], updated[idx]] = [updated[idx], updated[idx - 1]];
    onReorder(updated.map((g, i) => ({ ...g, sort_order: i + 1 })));
  };

  const moveDown = (idx) => {
    if (idx >= groups.length - 1) return;
    const updated = [...groups];
    [updated[idx], updated[idx + 1]] = [updated[idx + 1], updated[idx]];
    onReorder(updated.map((g, i) => ({ ...g, sort_order: i + 1 })));
  };

  return (
    <>
      <Header title="店舗グループ管理" onBack={onBack} />
      <div style={styles.container}>
        <div style={styles.card}>
          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 12 }}>➕ 店舗グループを追加</div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              style={{ ...styles.input, flex: 1 }}
              placeholder="店舗グループ名（例: 岐阜南店舗）"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addGroup()}
            />
            <button style={styles.btn("#2563EB")} onClick={addGroup}>追加</button>
          </div>
          {addError && <div role="alert" style={{ color: "#EF4444", fontSize: 13, marginTop: 8 }}>{addError}</div>}
        </div>

        <div style={{ fontSize: 14, fontWeight: 600, color: "#64748B", marginBottom: 8, paddingLeft: 4 }}>
          登録済み店舗（{groups.length}件）
        </div>

        {groups.length === 0 ? (
          <div style={{ ...styles.card, textAlign: "center", color: "#94A3B8", fontSize: 13 }}>
            店舗グループが登録されていません
          </div>
        ) : (
          groups.map((group, idx) => (
            <div key={group.id} style={{ ...styles.card, marginBottom: 6, padding: "12px 16px" }}>
              {editId === group.id ? (
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    style={{ ...styles.input, flex: 1 }}
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && saveEdit()}
                  />
                  <button style={styles.btnSm("#10B981")} onClick={saveEdit}>保存</button>
                  <button style={styles.btnSm("#64748B", true)} onClick={() => setEditId(null)}>取消</button>
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <button
                        style={{ border: "none", background: "transparent", cursor: idx === 0 ? "default" : "pointer", color: idx === 0 ? "#E2E8F0" : "#64748B", fontSize: 12, padding: 0, fontFamily: "inherit" }}
                        onClick={() => moveUp(idx)}
                        disabled={idx === 0}
                      >▲</button>
                      <button
                        style={{ border: "none", background: "transparent", cursor: idx >= groups.length - 1 ? "default" : "pointer", color: idx >= groups.length - 1 ? "#E2E8F0" : "#64748B", fontSize: 12, padding: 0, fontFamily: "inherit" }}
                        onClick={() => moveDown(idx)}
                        disabled={idx >= groups.length - 1}
                      >▼</button>
                    </div>
                    <span style={{ fontSize: 15, fontWeight: 600 }}>{group.name}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
                    <button style={styles.btnSm("#2563EB", true)} onClick={() => { startEdit(group); setConfirmDeleteId(null); }}>編集</button>
                    {confirmDeleteId === group.id ? (
                      <>
                        <span style={{ fontSize: 12, color: "#EF4444", fontWeight: 500 }}>削除する？</span>
                        <button style={styles.btnSm("#EF4444")} onClick={() => deleteGroup(group.id)}>はい</button>
                        <button style={styles.btnSm("#64748B", true)} onClick={() => setConfirmDeleteId(null)}>いいえ</button>
                      </>
                    ) : (
                      <button style={styles.btnSm("#EF4444", true)} onClick={() => deleteGroup(group.id)}>削除</button>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))
        )}

        <div style={{ ...styles.card, background: "#FFFBEB", borderColor: "#FDE68A", marginTop: 12 }}>
          <div style={{ fontSize: 12, color: "#92400E", lineHeight: 1.6 }}>
            💡 ▲▼ボタンで表示順を変更できます。この順番がPDFカレンダーのページ順になります。
          </div>
        </div>
      </div>
    </>
  );
}

// ─── STAFF CALENDAR VIEW (confirmed shifts for staff) ────
function StaffCalendarView({ staffList: initialStaffList, shiftsData: initialShiftsData, year, month, onChangeMonth, onBack, parenOverrides: initialParenOverrides, eventOverrides: initialEventOverrides, groups: initialGroups, confirmations: initialConfirmations }) {
  const [staffList, setStaffList] = useState(initialStaffList);
  const [shiftsData, setShiftsData] = useState(initialShiftsData);
  const [parenOverrides, setParenOverrides] = useState(initialParenOverrides);
  const [eventOverrides, setEventOverrides] = useState(initialEventOverrides);
  const [groups, setGroups] = useState(initialGroups);
  const [confirmations, setConfirmations] = useState(initialConfirmations);
  const [loading, setLoading] = useState(true);

  // Fetch latest data every time this page is opened or month changes
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [staffRows, shiftRows, parenRows, eventRows, groupRows, confirmRows] = await Promise.all([
          api.get("staff", "order=created_at"),
          api.get("shifts"),
          api.get("paren_overrides"),
          api.get("event_overrides"),
          api.get("groups", "order=sort_order"),
          api.get("shift_confirmations"),
        ]);
        if (cancelled) return;
        setStaffList(staffRows.map(dbToStaff));
        setShiftsData(dbShiftsToMap(shiftRows));
        setParenOverrides(dbParenToMap(parenRows));
        setEventOverrides(dbEventToMap(eventRows, groupRows.map((r) => r.id)));
        setGroups(groupRows.map((r) => ({ id: r.id, name: r.name, sort_order: r.sort_order })));
        const cfMap = {};
        confirmRows.forEach((r) => { cfMap[`${r.year}-${r.month}`] = r.confirmed_at; });
        setConfirmations(cfMap);
      } catch (e) { console.error("Staff calendar refresh error:", e); }
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [year, month]);
  const days = getDaysInMonth(year, month);
  const isConfirmed = !!confirmations[`${year}-${month}`];

  const buildDayEntries = (viewGroup) => {
    const entries = {};
    for (let d = 1; d <= days; d++) {
      const primary = [];
      const secondary = [];
      staffList.forEach((staff) => {
        const shiftEntry = shiftsData[`${staff.id}_${year}-${month}`];
        if (!shiftEntry) return;
        if (shiftEntry.shifts[d] !== "work") return;
        if (eventOverrides[ovKey(viewGroup, year, month, d, staff.id)]) return;
        const displayName = getLastName(staff);
        const isOtherGroup = staff.group !== viewGroup;
        const overridden = !!parenOverrides[ovKey(viewGroup, year, month, d, staff.id)];
        const useParen = showParen(isOtherGroup, overridden);
        if (useParen) {
          secondary.push({ name: `(${displayName})`, staffId: staff.id, day: d, viewGroup });
        } else {
          primary.push({ name: displayName, staffId: staff.id, day: d, viewGroup });
        }
      });
      entries[d] = { primary, secondary };
    }
    return entries;
  };

  const allGroupEntries = useMemo(() => {
    const result = {};
    groups.forEach((gr) => { result[gr.id] = buildDayEntries(gr.id); });
    return result;
  }, [staffList, shiftsData, year, month, parenOverrides, eventOverrides, groups]);

  const contactList = useMemo(() => {
    return staffList.filter((s) => s.phone && s.phone.trim() !== "");
  }, [staffList]);

  return (
    <>
      <Header title="確定シフト" onBack={onBack} />
      <div style={styles.container}>
        <MonthSelector year={year} month={month} onChange={onChangeMonth} />

        {loading ? (
          <div style={{ ...styles.card, textAlign: "center", padding: "48px 24px" }}>
            <div style={{ fontSize: 14, color: "#64748B" }}>最新データを読み込み中...</div>
          </div>
        ) : !isConfirmed ? (
          <div style={{ ...styles.card, textAlign: "center", padding: "48px 24px" }}>
            <div style={{ fontSize: 40, marginBottom: 12, opacity: 0.5 }}>📋</div>
            <div style={{ fontSize: 16, fontWeight: 600, color: "#64748B", marginBottom: 6 }}>
              {year}年{month}月のシフトはまだ確定されていません
            </div>
            <div style={{ fontSize: 13, color: "#94A3B8" }}>
              管理者がシフトを確定すると、ここにカレンダーが表示されます。
            </div>
          </div>
        ) : (
          <div id="staff-calendar-view">
            <style>{`
              .pdf-page {
                width: 100%;
                padding: 4mm 2mm;
                margin: 0 auto 20px;
                background: white;
                box-sizing: border-box;
                font-family: 'Noto Sans JP', 'Hiragino Sans', 'Yu Gothic', 'Meiryo', sans-serif;
                color: #000;
              }
              .pdf-header {
                display: flex; align-items: center; justify-content: space-between;
                margin-bottom: 3mm; padding: 0 2mm 1.5mm; border-bottom: 1px solid #000;
              }
              .pdf-month { font-size: 16pt; font-weight: 700; border-bottom: 2px solid #000; padding-bottom: 1mm; }
              .pdf-title { font-size: 13pt; font-weight: 500; }
              .pdf-calendar { width: 100%; border-collapse: collapse; table-layout: fixed; margin-bottom: 2mm; }
              .pdf-calendar th { border: 1px solid #333; padding: 1mm 0; font-size: 9pt; font-weight: 600; text-align: center; background: #F5F5F5; }
              .pdf-calendar th.sun { color: #C00000; }
              .pdf-calendar th.sat { color: #0070C0; }
              .pdf-calendar td { border: 1px solid #333; vertical-align: top; padding: 0.8mm 0.5mm 1mm; height: 22mm; font-size: 8pt; line-height: 1.25; overflow: hidden; text-align: center; }
              .pdf-calendar td.sun { background: #FDF4F4; }
              .pdf-calendar td.sat { background: #F4F8FD; }
              .pdf-calendar td.empty-day { background: #FAFAFA; border: 1px solid #DDD; }
              .pdf-daynum { font-weight: 700; font-size: 9pt; display: block; margin-bottom: 0.3mm; text-align: center; }
              .pdf-daynum.sun { color: #C00000; }
              .pdf-daynum.sat { color: #0070C0; }
              .pdf-name { display: block; font-size: 8pt; font-weight: 500; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: center; }
              .pdf-name.secondary { color: #555; font-weight: 400; }
              .pdf-holiday { display: block; font-size: 6pt; font-weight: 600; color: #C00000; line-height: 1.05; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
              .pdf-contacts { margin-top: 2mm; padding: 2mm 4mm; border: 1px solid #333; background: #FAFAFA; }
              .pdf-contacts-title { font-size: 10pt; font-weight: 700; margin-bottom: 1.5mm; }
              .pdf-contacts-list { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 1mm 4mm; font-size: 9pt; }
              .pdf-contact-item { display: flex; align-items: baseline; gap: 2mm; }
              .pdf-contact-item::before { content: "・"; margin-right: 0.5mm; }
              .pdf-contact-name { min-width: 10mm; font-weight: 600; }
            `}</style>

            {groups.map((gr) => (
              <div key={gr.id} className="pdf-page" style={{ border: "1px solid #E2E8F0", borderRadius: 8, marginBottom: 16, padding: "4mm 3mm" }}>
                <CalendarPage
                  monthStr={`${year}.${String(month).padStart(2, "0")}`}
                  title={gr.name}
                  year={year}
                  month={month}
                  days={days}
                  entries={allGroupEntries[gr.id] || {}}
                  contacts={contactList}
                  onToggleParen={() => {}}
                  eventOverrides={eventOverrides}
                  onToggleEvent={() => {}}
                  viewGroup={gr.id}
                  staffList={staffList}
                  shiftsData={shiftsData}
                  editMode={false}
                  editAction={null}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// ─── MAIN APP ────────────────────────────────────────────
export default function App() {
  const [page, setPage] = useState("top");
  const [staffList, setStaffList] = useState([]);
  const [shiftsData, setShiftsData] = useState({});
  const [adminPass, setAdminPass] = useState(DEFAULT_ADMIN_PASS);
  const [selectedStaff, setSelectedStaff] = useState(null);
  const [selectedGroup, setSelectedGroup] = useState(null);
  const [year, setYear] = useState(currentYear);
  const [month, setMonth] = useState(currentMonth);
  const [loading, setLoading] = useState(true);
  const [parenOverrides, setParenOverrides] = useState({});
  const [eventOverrides, setEventOverrides] = useState({});
  const [deadlines, setDeadlines] = useState({});
  const [confirmations, setConfirmations] = useState({});
  const [groups, setGroups] = useState([]);

  useEffect(() => {
    const styleEl = document.createElement("style");
    styleEl.textContent = PRINT_CSS;
    document.head.appendChild(styleEl);
    return () => { document.head.removeChild(styleEl); };
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [staffRows, shiftRows, adminRows, parenRows, eventRows, deadlineRows, groupRows, confirmRows] = await Promise.all([
          api.get("staff", "order=created_at"),
          api.get("shifts"),
          api.get("admin_settings"),
          api.get("paren_overrides"),
          api.get("event_overrides"),
          api.get("shift_deadlines"),
          api.get("groups", "order=sort_order"),
          api.get("shift_confirmations"),
        ]);
        setStaffList(staffRows.map(dbToStaff));
        setShiftsData(dbShiftsToMap(shiftRows));
        const passRow = adminRows.find((r) => r.key === "password");
        setAdminPass(passRow?.value || DEFAULT_ADMIN_PASS);
        setParenOverrides(dbParenToMap(parenRows));
        setEventOverrides(dbEventToMap(eventRows, groupRows.map((r) => r.id)));
        const dlMap = {};
        deadlineRows.forEach((r) => { dlMap[`${r.year}-${r.month}`] = r.deadline_date; });
        setDeadlines(dlMap);
        setGroups(groupRows.map((r) => ({ id: r.id, name: r.name, sort_order: r.sort_order })));
        const cfMap = {};
        confirmRows.forEach((r) => { cfMap[`${r.year}-${r.month}`] = r.confirmed_at; });
        setConfirmations(cfMap);
      } catch (e) {
        console.error("Load error:", e);
      }
      setLoading(false);
    })();
  }, []);

  const addStaff = useCallback(async (staff) => {
    setStaffList((prev) => [...prev, staff]);
    try {
      await api.post("staff", {
        id: staff.id, last_name: staff.lastName, first_name: staff.firstName || "",
        phone: staff.phone || "", group: staff.group,
      });
      notify("スタッフを追加しました", "success");
    } catch (e) {
      console.error("Add staff error:", e);
      setStaffList((prev) => prev.filter((s) => s.id !== staff.id)); // rollback
      notify("スタッフの追加に失敗しました", "error");
    }
  }, []);

  const updateStaff = useCallback(async (staff) => {
    let prev;
    setStaffList((cur) => cur.map((s) => { if (s.id === staff.id) { prev = s; return staff; } return s; }));
    try {
      await api.patch("staff", `id=eq.${staff.id}`, {
        last_name: staff.lastName, first_name: staff.firstName || "",
        phone: staff.phone || "", group: staff.group,
      });
      notify("スタッフ情報を更新しました", "success");
    } catch (e) {
      console.error("Update staff error:", e);
      if (prev) setStaffList((cur) => cur.map((s) => s.id === staff.id ? prev : s)); // rollback
      notify("スタッフ情報の更新に失敗しました", "error");
    }
  }, []);

  const deleteStaff = useCallback(async (id) => {
    let removed;
    setStaffList((cur) => { removed = cur.find((s) => s.id === id); return cur.filter((s) => s.id !== id); });
    try {
      await api.del("staff", `id=eq.${id}`);
      notify("スタッフを削除しました", "success");
    } catch (e) {
      console.error("Delete staff error:", e);
      if (removed) setStaffList((cur) => [...cur, removed]); // rollback
      notify("スタッフの削除に失敗しました", "error");
    }
  }, []);

  const saveAdminPass = useCallback(async (newPass) => {
    const prev = adminPass;
    setAdminPass(newPass);
    try {
      await api.patch("admin_settings", "key=eq.password", { value: newPass });
      return true;
    } catch (e) {
      console.error("Save pass error:", e);
      setAdminPass(prev); // rollback so the in-memory password matches the DB
      return false;
    }
  }, [adminPass]);

  const addGroup = useCallback(async (group) => {
    setGroups((prev) => [...prev, group]);
    try {
      await api.post("groups", { id: group.id, name: group.name, sort_order: group.sort_order || 0 });
      notify("店舗グループを追加しました", "success");
    } catch (e) {
      console.error("Add group error:", e);
      setGroups((prev) => prev.filter((g) => g.id !== group.id)); // rollback
      notify("店舗グループの追加に失敗しました", "error");
    }
  }, []);

  const updateGroup = useCallback(async (group) => {
    let prev;
    setGroups((cur) => cur.map((g) => { if (g.id === group.id) { prev = g; return group; } return g; }));
    try {
      await api.patch("groups", `id=eq.${group.id}`, { name: group.name, sort_order: group.sort_order || 0 });
      notify("店舗グループを更新しました", "success");
    } catch (e) {
      console.error("Update group error:", e);
      if (prev) setGroups((cur) => cur.map((g) => g.id === group.id ? prev : g)); // rollback
      notify("店舗グループの更新に失敗しました", "error");
    }
  }, []);

  const deleteGroup = useCallback(async (id) => {
    let removed;
    setGroups((cur) => { removed = cur.find((g) => g.id === id); return cur.filter((g) => g.id !== id); });
    try {
      await api.del("groups", `id=eq.${id}`);
      notify("店舗グループを削除しました", "success");
    } catch (e) {
      console.error("Delete group error:", e);
      if (removed) setGroups((cur) => [...cur, removed]); // rollback
      notify("店舗グループの削除に失敗しました", "error");
    }
  }, []);

  const reorderGroups = useCallback(async (list) => {
    let prev;
    setGroups((cur) => { prev = cur; return list; });
    try {
      await api.upsert("groups", list.map((g) => ({ id: g.id, name: g.name, sort_order: g.sort_order || 0 })));
    } catch (e) {
      console.error("Reorder groups error:", e);
      if (prev) setGroups(prev); // rollback
      notify("並び替えの保存に失敗しました", "error");
    }
  }, []);

  const saveDeadline = useCallback(async (y, m, dateStr) => {
    const key = `${y}-${m}`;
    const prev = deadlines;
    setDeadlines({ ...deadlines, [key]: dateStr });
    try {
      await api.upsert("shift_deadlines", { year: y, month: m, deadline_date: dateStr });
      notify("提出期限を設定しました", "success");
    } catch (e) {
      console.error("Save deadline error:", e);
      setDeadlines(prev); // rollback
      notify("提出期限の保存に失敗しました", "error");
    }
  }, [deadlines]);

  const removeDeadline = useCallback(async (y, m) => {
    const key = `${y}-${m}`;
    const prev = deadlines;
    const updated = { ...deadlines };
    delete updated[key];
    setDeadlines(updated);
    try {
      await api.del("shift_deadlines", `year=eq.${y}&month=eq.${m}`);
      notify("提出期限を解除しました", "success");
    } catch (e) {
      console.error("Remove deadline error:", e);
      setDeadlines(prev); // rollback
      notify("提出期限の解除に失敗しました", "error");
    }
  }, [deadlines]);

  const isDeadlinePassed = useCallback((y, m) => {
    const dl = deadlines[`${y}-${m}`];
    if (!dl) return false;
    // Compare YYYY-MM-DD strings to avoid timezone-dependent Date parsing
    const t = new Date();
    const todayStr = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    return dl < todayStr;
  }, [deadlines]);

  const deleteShift = useCallback(async (staffId, y, m) => {
    const key = `${staffId}_${y}-${m}`;
    let removed;
    setShiftsData((prev) => { removed = prev[key]; const updated = { ...prev }; delete updated[key]; return updated; });
    try {
      await api.del("shifts", `staff_id=eq.${staffId}&year=eq.${y}&month=eq.${m}`);
    } catch (e) {
      console.error("Delete shift error:", e);
      if (removed) setShiftsData((prev) => ({ ...prev, [key]: removed })); // rollback
      notify("シフトの削除に失敗しました", "error");
    }
  }, []);

  const confirmShift = useCallback(async (y, m) => {
    const key = `${y}-${m}`;
    const nowIso = new Date().toISOString();
    let prev;
    setConfirmations((p) => { prev = p; return { ...p, [key]: nowIso }; });
    try {
      await api.upsert("shift_confirmations", { year: y, month: m, confirmed_at: nowIso });
      notify("シフトを確定しました", "success");
    } catch (e) {
      console.error("Confirm shift error:", e);
      if (prev) setConfirmations(prev); // rollback
      notify("シフトの確定に失敗しました", "error");
    }
  }, []);

  const unconfirmShift = useCallback(async (y, m) => {
    const key = `${y}-${m}`;
    let prev;
    setConfirmations((p) => { prev = p; const updated = { ...p }; delete updated[key]; return updated; });
    try {
      await api.del("shift_confirmations", `year=eq.${y}&month=eq.${m}`);
      notify("確定を解除しました", "success");
    } catch (e) {
      console.error("Unconfirm shift error:", e);
      if (prev) setConfirmations(prev); // rollback
      notify("確定解除に失敗しました", "error");
    }
  }, []);

  const saveShift = useCallback(async (staffId, y, m, shifts) => {
    const key = `${staffId}_${y}-${m}`;
    const hasShifts = Object.keys(shifts).length > 0;
    let prev;
    setShiftsData((cur) => {
      prev = cur[key];
      if (!hasShifts) { const updated = { ...cur }; delete updated[key]; return updated; }
      return { ...cur, [key]: { staffId, year: y, month: m, shifts, submittedAt: new Date().toISOString() } };
    });
    try {
      const filter = `staff_id=eq.${staffId}&year=eq.${y}&month=eq.${m}`;
      if (hasShifts) {
        // Atomic update-in-place: never delete-before-write, so a failed write cannot lose existing data.
        const existing = await api.get("shifts", filter);
        const payload = { shifts, submitted_at: new Date().toISOString() };
        if (existing.length > 0) {
          await api.patch("shifts", filter, payload);
        } else {
          await api.post("shifts", { staff_id: staffId, year: y, month: m, ...payload });
        }
      } else {
        await api.del("shifts", filter);
      }
      return true;
    } catch (e) {
      console.error("Save shift error:", e);
      setShiftsData((cur) => { const updated = { ...cur }; if (prev) updated[key] = prev; else delete updated[key]; return updated; }); // rollback
      notify("シフトの保存に失敗しました。通信状況を確認して、もう一度お試しください。", "error");
      return false;
    }
  }, []);

  const changeMonth = useCallback((y, m) => {
    setYear(y);
    setMonth(m);
  }, []);

  const toggleParen = useCallback(async (viewGroup, day, staffId) => {
    const key = ovKey(viewGroup, year, month, day, staffId);
    const snapshot = parenOverrides;
    const exists = !!snapshot[key];
    const updated = { ...snapshot };
    if (exists) delete updated[key]; else updated[key] = true;
    setParenOverrides(updated);
    try {
      if (exists) {
        await api.del("paren_overrides", `view_group=eq.${viewGroup}&day=eq.${day}&staff_id=eq.${staffId}&year=eq.${year}&month=eq.${month}`);
      } else {
        await api.post("paren_overrides", { view_group: viewGroup, day, staff_id: staffId, year, month });
      }
    } catch (e) {
      console.error("Toggle paren error:", e);
      setParenOverrides(snapshot); // rollback
      notify("括弧表示の変更に失敗しました", "error");
    }
  }, [parenOverrides, year, month]);

  const toggleEvent = useCallback(async (viewGroup, day, staffId) => {
    const snapshot = eventOverrides;
    const updated = { ...snapshot };
    const currentKey = ovKey(viewGroup, year, month, day, staffId);
    const exists = !!updated[currentKey];
    if (exists) {
      groups.forEach((gr) => { delete updated[ovKey(gr.id, year, month, day, staffId)]; }); // remove for all groups
    } else {
      groups.forEach((gr) => { updated[ovKey(gr.id, year, month, day, staffId)] = true; }); // add for all groups
    }
    setEventOverrides(updated);
    try {
      if (exists) {
        await api.del("event_overrides", `day=eq.${day}&staff_id=eq.${staffId}&year=eq.${year}&month=eq.${month}`);
      } else {
        await api.upsert("event_overrides", { day, staff_id: staffId, year, month });
      }
    } catch (e) {
      console.error("Toggle event error:", e);
      setEventOverrides(snapshot); // rollback
      notify("イベント設定の変更に失敗しました", "error");
    }
  }, [eventOverrides, year, month, groups]);

  if (loading) {
    return (
      <div style={{ ...styles.app, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ textAlign: "center", color: "#64748B" }} className="fade-in">
          <div style={{ fontSize: 32, marginBottom: 12 }} className="pop-in">📅</div>
          <div>読み込み中...</div>
        </div>
      </div>
    );
  }

  const getExistingShifts = () => {
    if (!selectedStaff) return null;
    const entry = shiftsData[`${selectedStaff.id}_${year}-${month}`];
    return entry?.shifts || null;
  };

  return (
    <div style={styles.app}>
      {page === "top" && <TopPage onNavigate={(p) => setPage(p)} />}

      {page === "staffSelect" && (
        <StaffSelectPage
          staffList={staffList}
          groups={groups}
          onSelect={(staff) => {
            setSelectedStaff(staff);
            setYear(currentYear);
            setMonth(currentMonth);
            setPage("shiftInput");
          }}
          onBack={() => setPage("top")}
        />
      )}

      {page === "staffCalendar" && (
        <StaffCalendarView
          staffList={staffList}
          shiftsData={shiftsData}
          year={year}
          month={month}
          onChangeMonth={changeMonth}
          onBack={() => setPage("top")}
          parenOverrides={parenOverrides}
          eventOverrides={eventOverrides}
          groups={groups}
          confirmations={confirmations}
        />
      )}

      {page === "shiftInput" && selectedStaff && (
        <ShiftInputPage
          staff={selectedStaff}
          year={year}
          month={month}
          existingShifts={getExistingShifts()}
          onChangeMonth={(y, m) => changeMonth(y, m)}
          onSubmit={async (shifts) => {
            const ok = await saveShift(selectedStaff.id, year, month, shifts);
            if (ok) setPage("complete");
            return ok;
          }}
          onBack={() => setPage("staffSelect")}
          deadline={deadlines[`${year}-${month}`] || null}
          isLocked={isDeadlinePassed(year, month)}
        />
      )}

      {page === "complete" && (
        <CompletePage staff={selectedStaff} onBack={() => setPage("top")} />
      )}

      {page === "adminLogin" && (
        <AdminLoginPage
          adminPass={adminPass}
          onLogin={() => {
            setYear(currentYear);
            setMonth(currentMonth);
            setPage("adminDash");
          }}
          onBack={() => setPage("top")}
        />
      )}

      {page === "adminDash" && (
        <AdminDashboard
          staffList={staffList}
          shiftsData={shiftsData}
          year={year}
          month={month}
          onChangeMonth={changeMonth}
          onNavigate={(p, group) => {
            if (p === "calendar") {
              setSelectedGroup(group);
              setPage("calendar");
            } else {
              setPage(p);
            }
          }}
          onLogout={() => setPage("top")}
          deadlines={deadlines}
          onSaveDeadline={saveDeadline}
          onRemoveDeadline={removeDeadline}
          groups={groups}
        />
      )}

      {page === "calendar" && selectedGroup && (
        <GroupCalendar
          group={selectedGroup}
          groups={groups}
          staffList={staffList}
          shiftsData={shiftsData}
          year={year}
          month={month}
          onChangeMonth={changeMonth}
          onBack={() => setPage("adminDash")}
          parenOverrides={parenOverrides}
          onToggleParen={toggleParen}
          eventOverrides={eventOverrides}
          onToggleEvent={toggleEvent}
          onSaveShift={saveShift}
        />
      )}

      {page === "pdfView" && (
        <PDFCalendarPage
          staffList={staffList}
          shiftsData={shiftsData}
          year={year}
          month={month}
          onChangeMonth={changeMonth}
          onBack={() => setPage("adminDash")}
          parenOverrides={parenOverrides}
          onToggleParen={toggleParen}
          eventOverrides={eventOverrides}
          onToggleEvent={toggleEvent}
          groups={groups}
          onSaveShift={saveShift}
          confirmations={confirmations}
          onConfirm={confirmShift}
          onUnconfirm={unconfirmShift}
        />
      )}

      {page === "staffManage" && (
        <StaffManagePage
          staffList={staffList}
          groups={groups}
          onAddStaff={addStaff}
          onUpdateStaff={updateStaff}
          onDeleteStaff={deleteStaff}
          onBack={() => setPage("adminDash")}
        />
      )}

      {page === "groupManage" && (
        <GroupManagePage
          groups={groups}
          staffList={staffList}
          onAddGroup={addGroup}
          onUpdateGroup={updateGroup}
          onDeleteGroup={deleteGroup}
          onReorder={reorderGroups}
          onBack={() => setPage("adminDash")}
        />
      )}

      {page === "changePass" && (
        <ChangePasswordPage
          adminPass={adminPass}
          onSave={saveAdminPass}
          onBack={() => setPage("adminDash")}
        />
      )}

      <ToastContainer />
    </div>
  );
}
