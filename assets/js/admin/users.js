// ============================================================
// admin/users.js — Comprehensive Door Usher Management & Event Analytics:
// - Username + generated password creation (no email required)
// - Admin-viewable saved credentials & 1-click copy for forgotten passwords
// - Generate / reset password modal
// - Delete & Enable/Disable usher accounts
// - Strictly isolates usher analytics/counts to usher door station actions
//   (never counts public SMS/link or admin manual registrations as usher data)
// ============================================================

import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from '../config.js';
import { showToast, formatDate, formatTime, escapeHtml } from '../utils.js';
import {
  fetchDailyAttendanceSummary,
  renderDailyAttendanceTable,
  exportDailyAttendanceCountsCsv,
  exportDailyAttendanceCountsExcel,
} from './attendance-summary.js?v=4.2';

let cachedUshers = [];
let cachedCheckIns = [];
let cachedActivityLogs = [];
let cachedUsherRegistrants = [];
let cachedUsersDailySummary = null;
let hasPasscodeColumn = true;

let activePasswordUsher = null;
let activeRecordsUsher = null;

function generateReadablePassword() {
  const randomNum = Math.floor(1000 + Math.random() * 9000);
  return `Usher@${randomNum}`;
}

function getUsherLoginUrl() {
  return new URL('./login.html#usher', window.location.href).href;
}

function copyCredentialsText(username, password) {
  const loginUrl = getUsherLoginUrl();
  const text = password
    ? `Door Usher Login Credentials:\nSign In Link: ${loginUrl}\nRole: Door Usher\nUsername: ${username}\nPassword: ${password}`
    : `Door Usher Login Credentials:\nSign In Link: ${loginUrl}\nRole: Door Usher\nUsername: ${username}`;
  navigator.clipboard?.writeText(text);
  showToast(`Login details for "${username}" copied to clipboard!`, 'success');
}

export async function initUsers() {
  bindUserFormAndModals();
  await refreshUsersWorkspace();
}

export async function refreshUsersWorkspace() {
  await fetchAllUsherData();
  renderEventSummaryCards();
  renderUshersTable();
  populateAuditUsherFilter();
  renderUsherActivityLog();
  const dailyPanel = document.getElementById('users-daily-panel');
  try {
    // Strictly pass usher-recorded check-ins only (exclude admin manual & public SMS/link registrations)
    const usherIds = new Set(cachedUshers.map((u) => u.id));
    const usherOnlyCheckIns = cachedCheckIns.filter((ci) => ci.checked_in_by && usherIds.has(ci.checked_in_by));
    cachedUsersDailySummary = await fetchDailyAttendanceSummary(usherOnlyCheckIns);
    if (!cachedUsersDailySummary || cachedUsersDailySummary.days.length === 0) {
      if (dailyPanel) dailyPanel.hidden = true;
    } else {
      if (dailyPanel) dailyPanel.hidden = false;
      renderDailyAttendanceTable(document.getElementById('users-daily-tbody'), cachedUsersDailySummary);
    }
  } catch (err) {
    console.warn('Could not load daily summary inside users view:', err);
    if (dailyPanel) dailyPanel.hidden = true;
  }
}

function bindUserFormAndModals() {
  const form = document.getElementById('add-usher-form');
  if (form && !form.dataset.bound) {
    form.dataset.bound = 'true';
    form.addEventListener('submit', handleCreate);

    form.querySelectorAll('.toggle-visibility').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.target);
        if (!input) return;
        const isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
        const icon = btn.querySelector('i');
        if (icon) {
          icon.className = isPassword ? 'bi bi-eye-slash-fill' : 'bi bi-eye-fill';
        }
      });
    });

    const genPwdBtn = document.getElementById('btn-generate-usher-pwd');
    if (genPwdBtn) {
      genPwdBtn.addEventListener('click', () => {
        const generated = generateReadablePassword();
        const pwdInput = document.getElementById('usher-password-new');
        if (pwdInput) {
          pwdInput.type = 'text';
          pwdInput.value = generated;
          navigator.clipboard?.writeText(generated);
          showToast(`Password generated: ${generated} (copied)`, 'info');
        }
      });
    }

    const copyCredsBtn = document.getElementById('btn-copy-usher-creds');
    if (copyCredsBtn) {
      copyCredsBtn.addEventListener('click', () => {
        const u = document.getElementById('created-usher-user')?.textContent || '';
        const p = document.getElementById('created-usher-pass')?.textContent || '';
        copyCredentialsText(u, p);
      });
    }
  }

  const refreshSummaryBtn = document.getElementById('refresh-usher-summary-btn');
  if (refreshSummaryBtn && !refreshSummaryBtn.dataset.bound) {
    refreshSummaryBtn.dataset.bound = 'true';
    refreshSummaryBtn.addEventListener('click', async () => {
      refreshSummaryBtn.classList.add('btn-spinning');
      try {
        await refreshUsersWorkspace();
        showToast('Usher summary and records refreshed.', 'info');
      } finally {
        setTimeout(() => refreshSummaryBtn.classList.remove('btn-spinning'), 500);
      }
    });
  }

  const refreshActivityBtn = document.getElementById('refresh-usher-activity-btn');
  if (refreshActivityBtn && !refreshActivityBtn.dataset.bound) {
    refreshActivityBtn.dataset.bound = 'true';
    refreshActivityBtn.addEventListener('click', async () => {
      refreshActivityBtn.classList.add('btn-spinning');
      try {
        await refreshUsersWorkspace();
        showToast('Event attendance log refreshed.', 'info');
      } finally {
        setTimeout(() => refreshActivityBtn.classList.remove('btn-spinning'), 500);
      }
    });
  }

  // Audit Log Filters
  const filterUsher = document.getElementById('audit-filter-usher');
  if (filterUsher && !filterUsher.dataset.bound) {
    filterUsher.dataset.bound = 'true';
    filterUsher.addEventListener('change', renderUsherActivityLog);
  }
  const filterAction = document.getElementById('audit-filter-action');
  if (filterAction && !filterAction.dataset.bound) {
    filterAction.dataset.bound = 'true';
    filterAction.addEventListener('change', renderUsherActivityLog);
  }

      // Daily Attendance Counts-Only Export buttons
      const dailyCsvBtn = document.getElementById('users-export-daily-csv-btn');
      if (dailyCsvBtn && !dailyCsvBtn.dataset.bound) {
        dailyCsvBtn.dataset.bound = 'true';
        dailyCsvBtn.addEventListener('click', () => exportDailyAttendanceCountsCsv(cachedUsersDailySummary));
      }
      const dailyExcelBtn = document.getElementById('users-export-daily-excel-btn');
      if (dailyExcelBtn && !dailyExcelBtn.dataset.bound) {
        dailyExcelBtn.dataset.bound = 'true';
        dailyExcelBtn.addEventListener('click', () => exportDailyAttendanceCountsExcel(cachedUsersDailySummary));
      }

  // Usher Records Modal Events
  const recordsModal = document.getElementById('usher-records-modal');
  document.getElementById('usher-records-close-x')?.addEventListener('click', () => recordsModal?.close());
  document.getElementById('usher-records-close-btn')?.addEventListener('click', () => recordsModal?.close());
  document.getElementById('usher-records-copy-creds-btn')?.addEventListener('click', () => {
    if (!activeRecordsUsher) return;
    copyCredentialsText(activeRecordsUsher.username, activeRecordsUsher.access_passcode || '');
  });

  // Usher Password Modal Events
  const pwdModal = document.getElementById('usher-password-modal');
  document.getElementById('usher-pwd-close-x')?.addEventListener('click', () => pwdModal?.close());
  document.getElementById('usher-pwd-cancel-btn')?.addEventListener('click', () => pwdModal?.close());
  document.getElementById('usher-pwd-modal-gen-btn')?.addEventListener('click', () => {
    const input = document.getElementById('usher-pwd-modal-input');
    if (input) {
      input.value = generateReadablePassword();
      input.focus();
    }
  });
  document.getElementById('usher-pwd-save-btn')?.addEventListener('click', handleSaveNewPassword);
}

// -------------------------------------------------------------
// Fetch Ushers + Usher-Only Event Records
// -------------------------------------------------------------

async function fetchAllPaged(buildPageQuery) {
  const PAGE_SIZE = 1000;
  let all = [];
  let from = 0;
  while (true) {
    const { data, error } = await buildPageQuery().range(from, from + PAGE_SIZE - 1);
    if (error) return { data: all, error };
    const rows = data || [];
    all = all.concat(rows);
    if (rows.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return { data: all, error: null };
}

async function fetchAllUsherData() {
  let profilesRes = await supabase
    .from('profiles')
    .select('id, username, is_active, access_passcode, created_at')
    .eq('role', 'usher')
    .order('created_at', { ascending: false });

  if (profilesRes.error && profilesRes.error.message?.includes('access_passcode')) {
    hasPasscodeColumn = false;
    profilesRes = await supabase
      .from('profiles')
      .select('id, username, is_active, created_at')
      .eq('role', 'usher')
      .order('created_at', { ascending: false });
  } else if (!profilesRes.error) {
    hasPasscodeColumn = true;
  }

  cachedUshers = profilesRes.data || [];

  const [checkInsRes, logsRes, walkInsRes] = await Promise.all([
    fetchAllPaged(() =>
      supabase
        .from('check_ins')
        .select('id, registrant_id, adults, children, sex, checked_in_by, checked_in_at, registrants(full_name, church_affiliation, category, contact_phone)')
        .order('checked_in_at', { ascending: false })
    ),
    fetchAllPaged(() =>
      supabase
        .from('usher_activity_log')
        .select('id, usher_id, action, registrant_id, details, created_at, registrants(full_name, church_affiliation, contact_phone)')
        .order('created_at', { ascending: false })
    ),
    fetchAllPaged(() =>
      supabase
        .from('registrants')
        .select('id, full_name, category, church_affiliation, contact_phone, number_of_members, registered_by, registered_via, created_at')
        .eq('registered_via', 'usher')
        .order('created_at', { ascending: false })
    ),
  ]);

  const usherIds = new Set(cachedUshers.map((u) => u.id));
  cachedCheckIns = (checkInsRes.data || []).filter((ci) => ci.checked_in_by && usherIds.has(ci.checked_in_by));
  cachedActivityLogs = (logsRes.data || []).filter(
    (l) => (l.usher_id && usherIds.has(l.usher_id)) || Boolean(l.details?.usher_username)
  );
  cachedUsherRegistrants = (walkInsRes.data || []).filter(
    (r) => r.registered_by && usherIds.has(r.registered_by)
  );
}

function getUsherStatsMap() {
  const usherIds = new Set(cachedUshers.map((u) => u.id));
  const stats = new Map();

            cachedUshers.forEach((u) => {
              stats.set(u.id, {
                adults: 0,
                children: 0,
                headcount: 0,
                checkins: 0,
                walkins: 0,
                lastActiveAt: null,
              });
            });

            // Aggregate check-ins per usher (separate adults and children)
            cachedCheckIns.forEach((ci) => {
              if (!ci.checked_in_by || !usherIds.has(ci.checked_in_by)) return;
              const s = stats.get(ci.checked_in_by);
              const a = Math.max(0, Number(ci.adults ?? 0));
              const c = Math.max(0, Number(ci.children ?? 0));
              s.adults += a;
              s.children += c;
              s.headcount += a + c;
              s.checkins += 1;
              if (!s.lastActiveAt || new Date(ci.checked_in_at) > new Date(s.lastActiveAt)) {
                s.lastActiveAt = ci.checked_in_at;
              }
            });

  // Aggregate walk-in registrations per usher
  cachedUsherRegistrants.forEach((r) => {
    if (!r.registered_by || !usherIds.has(r.registered_by)) return;
    const s = stats.get(r.registered_by);
    s.walkins += 1;
  });

            // Also check activity logs for lastActiveAt
            cachedActivityLogs.forEach((log) => {
              if (!log.usher_id || !usherIds.has(log.usher_id)) return;
              const s = stats.get(log.usher_id);
              if (!s.lastActiveAt || new Date(log.created_at) > new Date(s.lastActiveAt)) {
                s.lastActiveAt = log.created_at;
              }
            });

  return stats;
}

function renderEventSummaryCards() {
  const usherIds = new Set(cachedUshers.map((u) => u.id));
  const totalAccounts = cachedUshers.length;
  const activeAccounts = cachedUshers.filter((u) => u.is_active).length;

            let totalAdults = 0;
            let totalChildren = 0;
            let totalEventHeadcount = 0;
            let totalCheckInEntries = 0;

  // Strictly count check-ins recorded by usher accounts from the usher station only
  // (Never include public SMS/link registrations or admin manual registrations)
  const usherOnlyCheckIns = cachedCheckIns.filter((ci) => ci.checked_in_by && usherIds.has(ci.checked_in_by));

  usherOnlyCheckIns.forEach((ci) => {
    const a = Math.max(0, Number(ci.adults ?? 0));
    const c = Math.max(0, Number(ci.children ?? 0));
    totalAdults += a;
    totalChildren += c;
    totalEventHeadcount += a + c;
    totalCheckInEntries += 1;
  });

  // Fallback for historical deleted ushers whose usher_activity_log still carries usher_username
  const usherCheckInLogs = cachedActivityLogs.filter(
    (l) => (l.action === 'check_in' || l.action === 'new_registration') &&
      ((l.usher_id && usherIds.has(l.usher_id)) || l.details?.usher_username)
  );
  if (usherOnlyCheckIns.length === 0 && usherCheckInLogs.length > 0) {
    usherCheckInLogs.forEach((l) => {
      const a = Number(l.details?.adults ?? l.details?.pax ?? 1);
      const c = Number(l.details?.children ?? 0);
      totalAdults += a;
      totalChildren += c;
      totalEventHeadcount += a + c;
      totalCheckInEntries += 1;
    });
  }

  const totalWalkIns = cachedUsherRegistrants.length;

  const elAccounts = document.getElementById('usher-sum-accounts');
  if (elAccounts) elAccounts.textContent = totalAccounts.toLocaleString();

  const elActiveHint = document.getElementById('usher-sum-active-hint');
  if (elActiveHint) elActiveHint.textContent = `${activeAccounts} active · ${totalAccounts - activeAccounts} disabled`;

  const elHeadcount = document.getElementById('usher-sum-headcount');
  if (elHeadcount) elHeadcount.textContent = totalEventHeadcount.toLocaleString();

            const elSplitHint = document.getElementById('usher-sum-split-hint');
            if (elSplitHint) elSplitHint.textContent = `${totalAdults.toLocaleString()} Adults · ${totalChildren.toLocaleString()} Children`;

  const elCheckins = document.getElementById('usher-sum-checkins');
  if (elCheckins) elCheckins.textContent = totalCheckInEntries.toLocaleString();

  const elWalkins = document.getElementById('usher-sum-walkins');
  if (elWalkins) elWalkins.textContent = totalWalkIns.toLocaleString();
}

function renderUshersTable() {
  const tbody = document.getElementById('ushers-tbody');
  if (!tbody) return;

  if (cachedUshers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #64748B; padding: 24px;">No door usher accounts created yet. Use the form above to create one with username and password.</td></tr>';
    return;
  }

  const statsMap = getUsherStatsMap();

  tbody.innerHTML = cachedUshers.map((u) => {
    const s = statsMap.get(u.id) || { adults: 0, children: 0, headcount: 0, checkins: 0, walkins: 0 };
    const savedPass = u.access_passcode || '';
    const maskedPass = savedPass ? '•'.repeat(Math.min(10, savedPass.length)) : '';

    return `
      <tr class="usher-card-row">
        <td class="usher-cell-name" data-label="Usher Account" style="font-weight: 700; color: #0F172A;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
            <span>
              <i class="bi bi-person-badge-fill text-primary me-1"></i> ${escapeHtml(u.username)}
            </span>
            <span style="font-size: 0.74rem; color: #64748B; font-weight: 500;">${formatDate(u.created_at)}</span>
          </div>
        </td>
        <td class="usher-cell-password" data-label="Saved Password">
          ${savedPass ? `
            <div style="display: inline-flex; align-items: center; gap: 6px; background: #F8FAFC; border: 1px solid #CBD5E1; border-radius: 8px; padding: 3px 8px;">
              <code class="usher-saved-pass-code" data-pass="${escapeHtml(savedPass)}" data-masked="${maskedPass}" data-visible="false" style="font-size: 0.84rem; font-weight: 700; color: #0F172A; letter-spacing: 0.04em;">${maskedPass}</code>
              <button type="button" class="btn btn--ghost btn--sm toggle-saved-pass-btn" style="padding: 2px 5px; font-size: 0.82rem; color: #475569;" title="View or hide password">
                <i class="bi bi-eye"></i>
              </button>
              <button type="button" class="btn btn--ghost btn--sm copy-row-creds-btn" data-username="${escapeHtml(u.username)}" data-pass="${escapeHtml(savedPass)}" style="padding: 2px 5px; font-size: 0.82rem; color: #2563EB;" title="Copy username & password">
                <i class="bi bi-clipboard"></i>
              </button>
            </div>
          ` : `
            <span style="font-size: 0.8rem; color: #94A3B8; font-style: italic;">Click New Password to save</span>
          `}
        </td>
        <td class="usher-cell-summary" data-label="Event Records">
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            <span class="badge" style="background: #ECFDF5; color: #047857; font-weight: 800;">
              ${s.headcount} Total (${s.adults}A · ${s.children}C)
            </span>
            <span class="badge" style="background: #EFF6FF; color: #1D4ED8; font-weight: 700;">
              ${s.checkins} check-in${s.checkins === 1 ? '' : 's'}
            </span>
            <span class="badge" style="background: #FFFBEB; color: #B45309; font-weight: 700;">
              ${s.walkins} walk-in${s.walkins === 1 ? '' : 's'}
            </span>
          </div>
        </td>
        <td class="usher-cell-status" data-label="Status">
          <span class="badge ${u.is_active ? 'badge--yes' : 'badge--no'}">
            <i class="bi ${u.is_active ? 'bi-check-circle-fill' : 'bi-x-circle-fill'}"></i>
            ${u.is_active ? 'Active' : 'Disabled'}
          </span>
        </td>
        <td class="usher-cell-actions" data-label="Actions">
          <div class="usher-actions-wrap" style="display: flex; gap: 6px; flex-wrap: wrap;">
            <button type="button" class="btn btn--outline btn--sm" data-view-usher="${u.id}" style="color: #1D4ED8; border-color: #BFDBFE; background: #EFF6FF;" title="View this usher's recorded data">
              <i class="bi bi-bar-chart-line-fill"></i> View Data
            </button>
            <button type="button" class="btn btn--outline btn--sm" data-reset="${u.id}" data-username="${escapeHtml(u.username)}" title="Generate or update password">
              <i class="bi bi-key-fill"></i> New Password
            </button>
            <button type="button" class="btn btn--outline btn--sm" data-toggle="${u.id}" data-active="${u.is_active}" title="Toggle active status">
              ${u.is_active ? '<i class="bi bi-pause-circle"></i> Disable' : '<i class="bi bi-play-circle"></i> Enable'}
            </button>
            <button type="button" class="btn btn--ghost btn--sm text-danger" data-delete="${u.id}" data-username="${escapeHtml(u.username)}" title="Delete usher account" style="color: #EF4444;">
              <i class="bi bi-trash3-fill"></i> Delete
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.toggle-saved-pass-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const codeEl = btn.parentElement?.querySelector('.usher-saved-pass-code');
      const icon = btn.querySelector('i');
      if (!codeEl) return;
      const visible = codeEl.dataset.visible === 'true';
      codeEl.textContent = visible ? codeEl.dataset.masked : codeEl.dataset.pass;
      codeEl.dataset.visible = visible ? 'false' : 'true';
      if (icon) icon.className = visible ? 'bi bi-eye' : 'bi bi-eye-slash-fill';
    });
  });

  tbody.querySelectorAll('.copy-row-creds-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      copyCredentialsText(btn.dataset.username, btn.dataset.pass);
    });
  });

  tbody.querySelectorAll('[data-view-usher]').forEach((btn) => {
    btn.addEventListener('click', () => openUsherRecordsModal(btn.dataset.viewUsher));
  });

  tbody.querySelectorAll('[data-reset]').forEach((btn) => {
    btn.addEventListener('click', () => openPasswordModal(btn.dataset.reset, btn.dataset.username));
  });

  tbody.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => toggleActive(btn.dataset.toggle, btn.dataset.active === 'true'));
  });

  tbody.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.addEventListener('click', () => deleteUsher(btn.dataset.delete, btn.dataset.username));
  });
}

// -------------------------------------------------------------
// Individual Usher Data Modal
// -------------------------------------------------------------

function openUsherRecordsModal(usherId) {
  const u = cachedUshers.find((x) => x.id === usherId);
  if (!u) return;

  activeRecordsUsher = u;
  const modal = document.getElementById('usher-records-modal');
  const titleEl = document.getElementById('usher-records-title');
  const subtitleEl = document.getElementById('usher-records-subtitle');
  const summaryEl = document.getElementById('usher-records-summary');
  const listEl = document.getElementById('usher-records-list');

              const statsMap = getUsherStatsMap();
              const s = statsMap.get(u.id) || { adults: 0, children: 0, headcount: 0, checkins: 0, walkins: 0, lastActiveAt: null };

  if (titleEl) titleEl.textContent = `${u.username} — Attendance Records`;
  if (subtitleEl) {
    const passInfo = u.access_passcode ? `Password: ${u.access_passcode}` : 'Password: Click New Password to set';
    subtitleEl.textContent = `${u.is_active ? 'Active' : 'Disabled'} · ${passInfo}`;
  }

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div style="background: #ECFDF5; border: 1px solid #BBF7D0; border-radius: 10px; padding: 10px 12px; text-align: center;">
        <span style="font-size: 0.72rem; font-weight: 700; color: #166534; text-transform: uppercase; display: block;">Total Admitted</span>
        <strong style="font-size: 1.35rem; font-weight: 800; color: #065F46;">${s.headcount}</strong>
        <span style="font-size: 0.72rem; color: #15803D; display: block;">${s.adults}A · ${s.children}C</span>
      </div>
      <div style="background: #EFF6FF; border: 1px solid #BFDBFE; border-radius: 10px; padding: 10px 12px; text-align: center;">
        <span style="font-size: 0.72rem; font-weight: 700; color: #1E40AF; text-transform: uppercase; display: block;">Door Check-Ins</span>
        <strong style="font-size: 1.35rem; font-weight: 800; color: #1D4ED8;">${s.checkins}</strong>
      </div>
      <div style="background: #FFFBEB; border: 1px solid #FDE68A; border-radius: 10px; padding: 10px 12px; text-align: center;">
        <span style="font-size: 0.72rem; font-weight: 700; color: #92400E; text-transform: uppercase; display: block;">Walk-In Regs</span>
        <strong style="font-size: 1.35rem; font-weight: 800; color: #B45309;">${s.walkins}</strong>
      </div>
    `;
  }

  // Merge check-ins and activity logs belonging strictly to this usher
  const records = [];
  const seenLogKeys = new Set();

              cachedActivityLogs
                .filter((l) => (l.usher_id === u.id || l.details?.usher_username === u.username) && l.action !== 'login')
                .forEach((l) => {
                  const name = l.registrants?.full_name || l.details?.names || l.details?.full_name || 'Door Entry';
                  const adults = Number(l.details?.adults ?? l.details?.pax ?? 1);
                  const children = Number(l.details?.children ?? 0);
                  const pax = Math.max(1, Number(l.details?.pax ?? (adults + children)));
                  const church = l.registrants?.church_affiliation || l.details?.church || l.details?.phone || 'General Fellowship';
                  const time = l.created_at;
                  seenLogKeys.add(`${l.registrant_id || ''}_${name}_${pax}_${(time || '').slice(0, 16)}`);
                  records.push({
                    type: l.action === 'new_registration' ? 'Walk-in Reg' : 'Check-in',
                    isWalkin: l.action === 'new_registration',
                    name,
                    church,
                    adults,
                    children,
                    pax,
                    time,
                  });
                });

                cachedCheckIns
                .filter((ci) => ci.checked_in_by === u.id)
                .forEach((ci) => {
                  const name = ci.registrants?.full_name || 'Door Attendee / Group';
                  const adults = Math.max(0, Number(ci.adults ?? 0));
                  const children = Math.max(0, Number(ci.children ?? 0));
                  const pax = Math.max(1, adults + children);
                  const key = `${ci.registrant_id || ''}_${name}_${pax}_${(ci.checked_in_at || '').slice(0, 16)}`;
                  if (!seenLogKeys.has(key)) {
                    records.push({
                      type: 'Check-in',
                      isWalkin: false,
                      name,
                      church: ci.registrants?.church_affiliation || ci.registrants?.category || 'General',
                      adults,
                      children,
                      pax,
                      time: ci.checked_in_at,
                    });
                  }
                });

  records.sort((a, b) => new Date(b.time) - new Date(a.time));

  if (listEl) {
    if (records.length === 0) {
      listEl.innerHTML = `
        <div style="text-align: center; padding: 28px 16px; color: #64748B; background: #F8FAFC; border: 1px dashed #CBD5E1; border-radius: 12px;">
          <i class="bi bi-inbox" style="font-size: 1.8rem; display: block; margin-bottom: 6px;"></i>
          <p style="margin: 0; font-size: 0.9rem;">No check-ins or walk-in registrations submitted by <strong>${escapeHtml(u.username)}</strong> yet.</p>
        </div>
      `;
    } else {
      listEl.innerHTML = records.map((rec) => `
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 10px; padding: 10px 14px;">
          <div style="min-width: 0; flex: 1;">
            <div style="font-weight: 700; color: #0F172A; font-size: 0.92rem; word-break: break-word;">${escapeHtml(rec.name)}</div>
            <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
              ${escapeHtml(rec.church)} · ${formatDate(rec.time)} at ${formatTime(rec.time)}
            </div>
          </div>
          <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
            <span class="badge" style="background: ${rec.isWalkin ? '#FFFBEB' : '#EFF6FF'}; color: ${rec.isWalkin ? '#B45309' : '#1D4ED8'}; font-weight: 700;">
              ${rec.type}
            </span>
            <span class="badge badge--yes" style="font-weight: 800;">
              ${rec.pax} (${rec.adults}A · ${rec.children}C)
            </span>
          </div>
        </div>
      `).join('');
    }
  }

  modal?.showModal();
}

// -------------------------------------------------------------
// Password Reset / Generate Modal
// -------------------------------------------------------------

function openPasswordModal(usherId, username) {
  activePasswordUsher = { id: usherId, username };
  const modal = document.getElementById('usher-password-modal');
  const nameEl = document.getElementById('usher-pwd-modal-username');
  const inputEl = document.getElementById('usher-pwd-modal-input');

  if (nameEl) nameEl.textContent = username;
  if (inputEl) inputEl.value = generateReadablePassword();
  modal?.showModal();
}

async function handleSaveNewPassword() {
  if (!activePasswordUsher) return;
  const { id, username } = activePasswordUsher;
  const inputEl = document.getElementById('usher-pwd-modal-input');
  const saveBtn = document.getElementById('usher-pwd-save-btn');
  const newPassword = inputEl?.value.trim() || '';

  if (newPassword.length < 6) {
    showToast('Password must be at least 6 characters.', 'error');
    inputEl?.focus();
    return;
  }

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.innerHTML = '<span class="spin-animation"><i class="bi bi-arrow-repeat"></i></span> Updating…';
  }

  let resetSuccess = false;

  try {
    const { data, error } = await supabase.rpc('admin_reset_usher_password', {
      p_user_id: id,
      p_new_password: newPassword,
    });
    if (!error && data?.ok) {
      resetSuccess = true;
    }
  } catch {}

  if (!resetSuccess) {
    try {
      const { data, error } = await supabase.functions.invoke('reset-usher-password', {
        body: { user_id: id, password: newPassword },
      });
      if (!error && (data?.ok || data?.success)) {
        resetSuccess = true;
      }
    } catch {}
  }

  if (!resetSuccess) {
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const adminToken = sessionData?.session?.access_token || '';
      const res = await fetch('/api/create-usher', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify({ action: 'reset-password', user_id: id, password: newPassword, username }),
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (json?.ok || json?.success) resetSuccess = true;
      }
    } catch {}
  }

  if (resetSuccess) {
    if (hasPasscodeColumn) {
      await supabase.from('profiles').update({ access_passcode: newPassword }).eq('id', id).catch(() => {});
    }
    copyCredentialsText(username, newPassword);
    showToast(`New password saved for "${username}" and login details copied!`, 'success');
    document.getElementById('usher-password-modal')?.close();
    await refreshUsersWorkspace();
  } else {
    showToast('Password reset requires SQL migration 016 (or SUPABASE_SERVICE_ROLE_KEY). Run migration 016 in Supabase SQL Editor.', 'error');
  }

  if (saveBtn) {
    saveBtn.disabled = false;
    saveBtn.innerHTML = '<i class="bi bi-check2-circle"></i> Save &amp; Update Password';
  }
}

// -------------------------------------------------------------
// Account Creation (No Email Required)
// -------------------------------------------------------------

async function finalizeUsherProfileAndConfirm(userId, cleanUsername, passcode) {
  if (!userId) return { ok: false, error: 'Missing user ID' };

  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc('admin_finalize_usher_account', {
      p_user_id: userId,
      p_username: cleanUsername,
      p_passcode: passcode,
    });
    if (!rpcError && rpcData?.ok) {
      return { ok: true };
    }
  } catch {}

  const payload = {
    id: userId,
    role: 'usher',
    username: cleanUsername,
    is_active: true,
    created_at: new Date().toISOString(),
  };
  if (hasPasscodeColumn && passcode) {
    payload.access_passcode = passcode;
  }

  const { error: profileError } = await supabase.from('profiles').upsert(payload);
  if (profileError) {
    return { ok: false, error: profileError.message || 'Could not assign usher role in database.' };
  }
  return { ok: true };
}

async function handleCreate(e) {
  e.preventDefault();
  const usernameInput = document.getElementById('usher-username-new');
  const passwordInput = document.getElementById('usher-password-new');
  const submitBtn = e.target.querySelector('button[type="submit"]');

  const rawUsername = usernameInput?.value.trim().toLowerCase() || '';
  const baseUser = rawUsername.includes('@') ? rawUsername.split('@')[0] : rawUsername;
  const password = passwordInput?.value || '';

  if (!baseUser || !password || password.length < 6) {
    showToast('Username and a password with at least 6 characters are required.', 'error');
    return;
  }

  const cleanUsername = baseUser.replace(/[^a-z0-9_.-]/g, '');
  if (!cleanUsername) {
    showToast('Please enter a valid alphanumeric username.', 'error');
    return;
  }

  try {
    const { data: existing } = await supabase
      .from('profiles')
      .select('id, username')
      .eq('username', cleanUsername)
      .maybeSingle();

    if (existing) {
      showToast(`An usher account with username "${cleanUsername}" already exists.`, 'error');
      return;
    }
  } catch {}

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spin-animation"><i class="bi bi-arrow-repeat"></i></span> Creating Usher…';
  }

  try {
  const usherEmail = `${cleanUsername}@usher.conference.com`;
  let createdUserId = null;
  let success = false;
  let alreadyExistsInAuth = false;
  let errorMsg = null;

  try {
    const { data: rpcData, error: rpcErr } = await supabase.rpc('admin_create_usher_account', {
      p_username: cleanUsername,
      p_password: password,
    });
    if (!rpcErr && rpcData) {
      if (rpcData.ok) {
        success = true;
        createdUserId = rpcData.id;
      } else if (rpcData.error && !rpcData.fallback_signup) {
        errorMsg = rpcData.error;
      }
    }
  } catch {}

  const { data: sessionData } = await supabase.auth.getSession();
  const adminToken = sessionData?.session?.access_token || '';

  if (!success && !errorMsg) {
    try {
      const fnRes = await supabase.functions.invoke('create-usher', {
        body: { username: cleanUsername, password },
      });
      if (!fnRes.error && (fnRes.data?.ok || fnRes.data?.success)) {
        success = true;
      }
    } catch {}
  }

  if (!success && !errorMsg) {
    const proxyCandidates = [
      '/api/create-usher',
      '/.netlify/functions/create-usher',
      new URL('api-php/create-usher.php', window.location.href).href,
    ];

    for (const proxyUrl of proxyCandidates) {
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (adminToken) headers.Authorization = `Bearer ${adminToken}`;

        const pRes = await fetch(proxyUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'create', username: cleanUsername, password }),
        });

        if (pRes.status !== 404) {
          const json = await pRes.json().catch(() => null);
          if (json?.user_id) createdUserId = json.user_id;

          if (pRes.ok && json?.ok) {
            if (createdUserId) {
              const fin = await finalizeUsherProfileAndConfirm(createdUserId, cleanUsername, password);
              if (fin.ok) {
                success = true;
                break;
              }
              errorMsg = fin.error;
            } else {
              success = true;
              break;
            }
          } else if (json?.needs_client_finalize && createdUserId) {
            const fin = await finalizeUsherProfileAndConfirm(createdUserId, cleanUsername, password);
            if (fin.ok) {
              success = true;
              break;
            }
            errorMsg = fin.error;
          } else if (json?.already_exists || pRes.status === 409) {
            alreadyExistsInAuth = true;
            errorMsg = json?.error || `User "${cleanUsername}" already exists in authentication.`;
            break;
          } else if (json?.error) {
            errorMsg = json.error;
          }
        }
      } catch {}
    }
  }

  if (!success && !alreadyExistsInAuth && !errorMsg) {
    try {
      const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
      const isolatedClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      const { data: signUpData, error: signUpError } = await isolatedClient.auth.signUp({
        email: usherEmail,
        password,
        options: { data: { role: 'usher', username: cleanUsername } },
      });

      if (signUpError) {
        if (signUpError.message?.toLowerCase().includes('already') || signUpError.status === 422) {
          alreadyExistsInAuth = true;
        } else {
          errorMsg = signUpError.message;
        }
      } else if (Array.isArray(signUpData?.user?.identities) && signUpData.user.identities.length === 0) {
        alreadyExistsInAuth = true;
      } else if (signUpData?.user?.id) {
        createdUserId = signUpData.user.id;
        const fin = await finalizeUsherProfileAndConfirm(createdUserId, cleanUsername, password);
        if (fin.ok) success = true;
        else errorMsg = fin.error;
      }
    } catch (directErr) {
      errorMsg = directErr.message;
    }
  }

  if (!success && alreadyExistsInAuth) {
    try {
      const { data: recData, error: recError } = await supabase.rpc('admin_recover_orphan_usher', {
        p_username: cleanUsername,
        p_new_password: password,
      });
      if (!recError && recData?.ok) {
        success = true;
        errorMsg = null;
      } else {
        errorMsg = 'Username exists in auth without a profile. Run migration 016 in Supabase SQL Editor to auto-recover it.';
      }
    } catch {
      errorMsg = 'Username exists in auth without a profile. Run migration 016 in Supabase SQL Editor to auto-recover it.';
    }
  }

  if (success) {
    const { data: verifiedProfile } = await supabase
      .from('profiles')
      .select('id, username')
      .eq('username', cleanUsername)
      .maybeSingle();

    if (!verifiedProfile) {
      success = false;
      errorMsg = 'Usher profile was not saved to database. Please run migration 016 in Supabase SQL Editor.';
    }
  }

  if (success) {
    showToast(`Door usher "${cleanUsername}" created and ready!`, 'success');
    const banner = document.getElementById('usher-created-banner');
    const userEl = document.getElementById('created-usher-user');
    const passEl = document.getElementById('created-usher-pass');
    if (banner && userEl && passEl) {
      userEl.textContent = cleanUsername;
      passEl.textContent = password;
      banner.style.display = 'block';
    }
    e.target.reset();
    await refreshUsersWorkspace();
  } else {
    showToast(`Could not create usher: ${errorMsg || 'Please run SQL migration 016 in Supabase.'}`, 'error');
  }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i class="bi bi-person-check-fill"></i> <span>Create Usher Account</span>';
    }
  }
}

async function toggleActive(id, isCurrentlyActive) {
  const { error } = await supabase
    .from('profiles')
    .update({ is_active: !isCurrentlyActive })
    .eq('id', id);

  if (error) {
    showToast('Could not update account status.', 'error');
    return;
  }
  showToast(isCurrentlyActive ? 'Usher account disabled.' : 'Usher account enabled.', 'success');
  await refreshUsersWorkspace();
}

async function deleteUsher(id, username) {
  if (!confirm(`Are you sure you want to permanently delete door usher "${username}"?\n\nHistorical attendance totals recorded by this usher will remain preserved in the event summary.`)) {
    return;
  }

  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc('admin_delete_usher_account', {
      p_user_id: id,
    });

    if (rpcError || !rpcData?.ok) {
      const { error: profileError } = await supabase.from('profiles').delete().eq('id', id);
      if (profileError) throw profileError;

      const { data: sessionData } = await supabase.auth.getSession();
      const adminToken = sessionData?.session?.access_token || '';
      await fetch('/api/create-usher', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify({ action: 'delete', user_id: id }),
      }).catch(() => null);
    }

    showToast(`Usher account "${username}" deleted successfully.`, 'success');
    await refreshUsersWorkspace();
  } catch (err) {
    console.error('Failed to delete usher:', err);
    showToast(`Failed to delete usher: ${err.message || 'Check database permissions.'}`, 'error');
  }
}

// -------------------------------------------------------------
// Combined Event Attendance & Audit Log (Filterable by Usher)
// -------------------------------------------------------------

function populateAuditUsherFilter() {
  const select = document.getElementById('audit-filter-usher');
  if (!select) return;
  const current = select.value;

  const options = cachedUshers.map(
    (u) => `<option value="${escapeHtml(u.id)}">${escapeHtml(u.username)}</option>`
  );
  select.innerHTML = '<option value="">All Ushers (Combined Event View)</option>' + options.join('');
  if (current && cachedUshers.some((u) => u.id === current)) {
    select.value = current;
  }
}

function renderUsherActivityLog() {
  const tbody = document.getElementById('usher-activity-tbody');
  const summaryPill = document.getElementById('audit-summary-pill');
  if (!tbody) return;

  const filterUsherId = document.getElementById('audit-filter-usher')?.value || '';
  const filterAction = document.getElementById('audit-filter-action')?.value || '';

  const usherNameById = new Map(cachedUshers.map((u) => [u.id, u.username]));

  const filtered = cachedActivityLogs.filter((log) => {
    if (filterUsherId) {
      const selectedUsername = usherNameById.get(filterUsherId);
      const matchesId = log.usher_id === filterUsherId;
      const matchesUsername = selectedUsername && log.details?.usher_username === selectedUsername;
      if (!matchesId && !matchesUsername) return false;
    }
    if (filterAction && log.action !== filterAction) return false;
    return true;
  });

  let totalPax = 0;
  filtered.forEach((l) => {
    if (l.action !== 'login') {
      totalPax += Math.max(1, Number(l.details?.pax) || Number(l.details?.members) || 1);
    }
  });
  if (summaryPill) {
    summaryPill.textContent = `${filtered.length} ${filtered.length === 1 ? 'entry' : 'entries'} · ${totalPax.toLocaleString()} pax`;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: #94A3B8; padding: 24px;">No door activity records match this filter.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.slice(0, 120).map((log) => {
    const usherName = usherNameById.get(log.usher_id) || log.details?.usher_username || 'Door Usher';

    const actionBadge = log.action === 'check_in'
      ? '<span class="badge badge--yes"><i class="bi bi-door-open-fill"></i> Door Check-in</span>'
      : (log.action === 'new_registration'
          ? '<span class="badge" style="background:#EFF6FF; color:#2563EB;"><i class="bi bi-person-plus-fill"></i> Walk-in Reg</span>'
          : '<span class="badge" style="background:#F1F5F9; color:#475569;"><i class="bi bi-box-arrow-in-right"></i> Login</span>');

                            const name = log.registrants?.full_name || log.details?.names || log.details?.full_name || log.details?.attendee_name || (log.action === 'login' ? `Usher: ${usherName}` : '—');
                            const a = log.details?.adults !== undefined ? Number(log.details.adults) : null;
                            const c = log.details?.children !== undefined ? Number(log.details.children) : null;
                            const totalP = log.details?.pax ?? log.details?.members ?? (a !== null ? a + (c ?? 0) : 1);
                            const headcount = log.action === 'login'
                              ? 'Session'
                              : (a !== null ? `${totalP} (${a}A · ${c ?? 0}C)` : `${totalP} pax`);
                            const details = log.registrants?.church_affiliation || log.details?.church || log.details?.church_affiliation || (log.action === 'login' ? 'Signed in to Door Station' : (log.details?.phone || 'General Fellowship'));

    return `
      <tr class="audit-card-row">
        <td class="audit-cell-usher" data-label="Usher">
          <span class="badge" style="background: #EEF2FF; color: #3730A3; font-weight: 700;">
            <i class="bi bi-person-badge"></i> ${escapeHtml(usherName)}
          </span>
        </td>
        <td class="audit-cell-action" data-label="Action">${actionBadge}</td>
        <td class="audit-cell-attendee" data-label="Attendee / Group" style="font-weight: 600; color: #0F172A;">${escapeHtml(name)}</td>
        <td class="audit-cell-pax" data-label="Headcount"><span class="badge" style="background: #FEF3C7; color: #92400E; font-weight: 700;">${escapeHtml(headcount)}</span></td>
        <td class="audit-cell-details" data-label="Details" style="color: #64748B; font-size: 0.88rem;">${escapeHtml(details)}</td>
        <td class="audit-cell-time" data-label="Logged At" style="color: #64748B; font-size: 0.82rem;">${formatDate(log.created_at)} · ${formatTime(log.created_at)}</td>
      </tr>
    `;
  }).join('');
}
