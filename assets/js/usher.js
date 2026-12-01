// ============================================================
// usher.js — 2-Task Door Attendance & Check-In Workflow (usher.html)
// Task 1: Already registered? Ask name(s) & church, count headcount, submit attendance.
// Task 2: Not registered? Register walk-in with standard form & tap instant attendance at bottom.
// Works seamlessly on iPhone/iPad (iOS Safari), Android, and all browsers.
// ============================================================

import { supabase } from './config.js';
import { requireRole, signOut } from './auth.js?v=3.8';
import { formatPhoneNumber, showToast, debounce, escapeHtml, formatDate, formatTime } from './utils.js';
import { sendRegistrationConfirmationSms } from './sms.js?v=3.8';

let currentProfile = null;
let currentConferenceSettings = null;
let selectedSessionDate = new Date().toISOString().split('T')[0];
let pendingCategory = 'person';
let isSubmitting = false;

function getTodayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getIsoSessionTimestamp(sessionDate) {
  if (sessionDate === getTodayStr()) {
    return new Date().toISOString();
  }
  return new Date(`${sessionDate}T12:00:00`).toISOString();
}

function getDayBoundsIso(sessionDate) {
  const start = new Date(`${sessionDate}T00:00:00`).toISOString();
  const end = new Date(`${sessionDate}T23:59:59.999`).toISOString();
  return { start, end };
}

init();

async function init() {
  currentProfile = await requireRole('usher');
  if (!currentProfile) return;

  // Show logged-in usher badge
  const identityPill = document.getElementById('usher-identity-pill');
  const usernameText = document.getElementById('usher-username-text');
  if (identityPill && usernameText) {
    usernameText.textContent = currentProfile.username || 'Usher';
    identityPill.style.display = 'inline-flex';
  }

  // Record usher login activity once per browser session
  if (!sessionStorage.getItem('usher_login_logged')) {
    sessionStorage.setItem('usher_login_logged', 'true');
    supabase.from('usher_activity_log').insert({
      usher_id: currentProfile.id,
      action: 'login',
      details: { username: currentProfile.username || 'usher', station: 'door_web' },
    }).then(() => {}).catch(() => {});
  }

  // Logout button
  document.getElementById('logout-btn')?.addEventListener('click', signOut);

  // Manual refresh counter & recent log
  const refreshAll = async (notify = false) => {
    await Promise.allSettled([refreshTodayCount(), loadRecentDoorEntries()]);
    if (notify) showToast('Attendance count and log refreshed.', 'info');
  };
  document.getElementById('refresh-counter-btn')?.addEventListener('click', () => refreshAll(true));
  document.getElementById('btn-refresh-door-log')?.addEventListener('click', () => refreshAll(true));

  // Load conference dates into session date selector
  await loadConferenceDates();

  // Load initial attendance count and recent entries
  await refreshAll(false);

  // Listen for realtime attendance inserts/deletes
  subscribeToCheckIns();

  // Setup the two tasks
  setupDoorSwitcher();
  setupTask1FastAttendance();
  setupTask2WalkInRegistration();
}

// -------------------------------------------------------------
// Conference Date & Session Management
// -------------------------------------------------------------

async function loadConferenceDates() {
  const dateSelect = document.getElementById('usher-session-date');
  const dayBadge = document.getElementById('session-day-badge');
  const confNameEl = document.getElementById('usher-conf-name');
  if (!dateSelect) return;

  const todayStr = getTodayStr();

  try {
    const { data, error } = await supabase
      .from('conference_settings')
      .select('conference_name, start_date, end_date, schedule, daily_time, venue')
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    currentConferenceSettings = data;

    if (confNameEl && data?.conference_name) {
      confNameEl.textContent = data.conference_name;
    }

    const options = [];
    const seenDates = new Set();

    // Check if multi-day schedule JSON exists in schedule or daily_time fallback
    let scheduleDays = [];
    if (Array.isArray(data?.schedule) && data.schedule.length > 0) {
      scheduleDays = data.schedule;
    } else if (typeof data?.daily_time === 'string' && data.daily_time.startsWith('{')) {
      try {
        const parsed = JSON.parse(data.daily_time);
        if (Array.isArray(parsed.schedule)) scheduleDays = parsed.schedule;
      } catch {}
    }

    if (scheduleDays.length > 0) {
      scheduleDays.forEach((day, idx) => {
        const dayLabel = day.day_title ? `${day.day_title}${day.theme ? ' — ' + day.theme : ''}` : `Day ${idx + 1}`;
        const dayDate = day.date || todayStr;
        if (!seenDates.has(dayDate)) {
          seenDates.add(dayDate);
          options.push({
            date: dayDate,
            label: `${dayLabel} (${formatDate(dayDate)})`,
          });
        }
      });
    } else if (data?.start_date && data?.end_date) {
      let cur = new Date(`${data.start_date}T12:00:00Z`);
      const end = new Date(`${data.end_date}T12:00:00Z`);
      let dayNum = 1;
      while (cur <= end && dayNum <= 14) {
        const dStr = cur.toISOString().split('T')[0];
        if (!seenDates.has(dStr)) {
          seenDates.add(dStr);
          options.push({
            date: dStr,
            label: `Day ${dayNum} (${formatDate(dStr)})`,
          });
        }
        cur.setUTCDate(cur.getUTCDate() + 1);
        dayNum++;
      }
    }

    // Always include Today if not already present so ad-hoc check-ins work anytime
    if (!seenDates.has(todayStr)) {
      options.unshift({
        date: todayStr,
        label: `Today (${formatDate(todayStr)})`,
      });
    }

    dateSelect.innerHTML = options.map((opt) => `
      <option value="${opt.date}">${escapeHtml(opt.label)}</option>
    `).join('');

    const matchingToday = options.find((o) => o.date === todayStr);
    selectedSessionDate = matchingToday ? todayStr : options[0].date;
    dateSelect.value = selectedSessionDate;

    if (dayBadge) {
      dayBadge.textContent = `${formatDate(selectedSessionDate)}`;
    }

    dateSelect.addEventListener('change', async (e) => {
      selectedSessionDate = e.target.value;
      if (dayBadge) {
        dayBadge.textContent = `${formatDate(selectedSessionDate)}`;
      }
      await Promise.allSettled([refreshTodayCount(), loadRecentDoorEntries()]);
    });
  } catch (err) {
    console.warn('Could not load conference session dates:', err);
    dateSelect.innerHTML = `<option value="${todayStr}">Today (${formatDate(todayStr)})</option>`;
    selectedSessionDate = todayStr;
  }
}

// -------------------------------------------------------------
// Live Headcount Attendance Counter & Station Activity Feed
// -------------------------------------------------------------

async function refreshTodayCount() {
  const counterEl = document.getElementById('checked-in-count');
  const breakdownEl = document.getElementById('checked-in-breakdown');
  if (!counterEl || !currentProfile?.id) return;

  try {
    const { start, end } = getDayBoundsIso(selectedSessionDate);

    // Strictly count only attendance recorded by THIS usher from the usher station
    const { data, error } = await supabase
      .from('check_ins')
      .select('adults, children')
      .eq('checked_in_by', currentProfile.id)
      .gte('checked_in_at', start)
      .lte('checked_in_at', end);

    if (error) {
      const { count } = await supabase
        .from('check_ins')
        .select('id', { count: 'exact', head: true })
        .eq('checked_in_by', currentProfile.id)
        .gte('checked_in_at', start)
        .lte('checked_in_at', end);
      counterEl.textContent = count ?? 0;
      if (breakdownEl) breakdownEl.textContent = '';
      return;
    }

    let totalAdults = 0;
    let totalChildren = 0;
    (data || []).forEach((row) => {
      totalAdults += Math.max(0, Number(row.adults ?? 0));
      totalChildren += Math.max(0, Number(row.children ?? 0));
    });

    const totalHeadcount = totalAdults + totalChildren;
    counterEl.textContent = totalHeadcount.toLocaleString();
    if (breakdownEl) {
      breakdownEl.textContent = `${totalAdults.toLocaleString()} Adult${totalAdults === 1 ? '' : 's'} · ${totalChildren.toLocaleString()} Child${totalChildren === 1 ? '' : 'ren'}`;
    }
  } catch (err) {
    console.warn('Error refreshing today headcount:', err);
  }
}

async function loadRecentDoorEntries() {
  const listEl = document.getElementById('recent-door-entries-list');
  if (!listEl || !currentProfile?.id) return;

  try {
    const { start, end } = getDayBoundsIso(selectedSessionDate);

    // Strictly fetch door attendance recorded by this usher on the usher page
    const [{ data: checkIns, error }, { data: actLogs }] = await Promise.all([
      supabase
        .from('check_ins')
        .select('id, registrant_id, adults, children, sex, checked_in_at, registrants(full_name, church_affiliation, category)')
        .eq('checked_in_by', currentProfile.id)
        .gte('checked_in_at', start)
        .lte('checked_in_at', end)
        .order('checked_in_at', { ascending: false })
        .limit(15),
      supabase
        .from('usher_activity_log')
        .select('registrant_id, action, details, created_at')
        .eq('usher_id', currentProfile.id)
        .in('action', ['check_in', 'new_registration'])
        .order('created_at', { ascending: false })
        .limit(30),
    ]);

    if (error) throw error;

    if (!checkIns || checkIns.length === 0) {
      listEl.innerHTML = '<p style="margin: 0; color: #94A3B8; font-size: 0.88rem; text-align: center; padding: 14px;">No door check-ins recorded by this usher station for this date yet.</p>';
      return;
    }

    const logByRegId = new Map();
    const unlinkedLogs = [];
    (actLogs || []).forEach((l) => {
      if (l.registrant_id && !logByRegId.has(l.registrant_id)) {
        logByRegId.set(l.registrant_id, l);
      } else if (!l.registrant_id && l.details) {
        unlinkedLogs.push(l);
      }
    });

    let unlinkedIdx = 0;
    listEl.innerHTML = checkIns.map((ci) => {
      let matchedLog = ci.registrant_id ? logByRegId.get(ci.registrant_id) : null;
      if (!matchedLog && !ci.registrant_id && unlinkedIdx < unlinkedLogs.length) {
        matchedLog = unlinkedLogs[unlinkedIdx++];
      }
      const adults = Math.max(0, Number(ci.adults ?? 0));
      const children = Math.max(0, Number(ci.children ?? 0));
      const pax = Math.max(1, adults + children);
      const name = ci.registrants?.full_name || matchedLog?.details?.names || 'Door Attendee / Group';
      const church = ci.registrants?.church_affiliation || matchedLog?.details?.church || ci.registrants?.category || 'General';
      const splitTag = `${adults}A · ${children}C`;

      return `
        <div class="door-entry-item">
          <div class="door-entry-item__info">
            <div class="door-entry-item__name">${escapeHtml(name)}</div>
            <div class="door-entry-item__meta">
              ${escapeHtml(church)} · ${escapeHtml(formatTime(ci.checked_in_at))}
            </div>
          </div>
          <div class="door-entry-item__actions">
            <span class="badge" style="background: #DBEAFE; color: #1E40AF; font-weight: 800;" title="${adults} Adults, ${children} Children">
              ${pax} (${splitTag})
            </span>
            <button type="button" class="btn btn--ghost btn--sm undo-checkin-btn" data-checkin-id="${ci.id}" data-reg-id="${ci.registrant_id || ''}" data-name="${escapeHtml(name)}" style="color: #DC2626; padding: 4px 8px; font-size: 0.78rem;" title="Undo this check-in entry">
              <i class="bi bi-arrow-counterclockwise"></i> Undo
            </button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.undo-checkin-btn').forEach((btn) => {
      btn.addEventListener('click', () => handleUndoDoorEntry(btn.dataset.checkinId, btn.dataset.regId, btn.dataset.name));
    });
  } catch (err) {
    console.warn('Could not load recent door entries:', err);
  }
}

async function handleUndoDoorEntry(checkInId, registrantId, name) {
  if (!confirm(`Undo check-in entry for "${name}"?`)) return;

  try {
    const { error } = await supabase.from('check_ins').delete().eq('id', checkInId);
    if (error) throw error;

    if (registrantId) {
      // Check if any other check-in remains for this registrant
      const { count } = await supabase
        .from('check_ins')
        .select('id', { count: 'exact', head: true })
        .eq('registrant_id', registrantId);

      if ((count ?? 0) === 0) {
        await supabase
          .from('registrants')
          .update({ is_checked_in: false, checked_in_at: null })
          .eq('id', registrantId);
      }
    }

    showToast(`Undid check-in for "${name}".`, 'info');
    await Promise.allSettled([refreshTodayCount(), loadRecentDoorEntries()]);
  } catch (err) {
    console.error('Failed to undo check-in:', err);
    showToast('Could not undo check-in. Please run DB migration 016.', 'error');
  }
}

function subscribeToCheckIns() {
  supabase
    .channel('check-ins-door-station')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'check_ins' }, () => {
      refreshTodayCount();
      loadRecentDoorEntries();
    })
    .subscribe();
}

// -------------------------------------------------------------
// The Door Question Switcher (YES vs NO)
// -------------------------------------------------------------

function setupDoorSwitcher() {
  const btnYes = document.getElementById('btn-switch-registered');
  const btnNo = document.getElementById('btn-switch-unregistered');
  const task1Card = document.getElementById('task1-card');
  const task2Card = document.getElementById('task2-card');
  const btnCancelToTask1 = document.getElementById('btn-cancel-to-task1');
  const btnWalkinCancel = document.getElementById('btn-walkin-cancel');

  const showTask1 = () => {
    task1Card.hidden = false;
    task2Card.hidden = true;
    btnYes.className = 'btn btn--primary btn--lg';
    btnNo.className = 'btn btn--outline btn--lg';
    document.getElementById('att-names')?.focus();
  };

  const showTask2 = () => {
    task1Card.hidden = true;
    task2Card.hidden = false;
    btnYes.className = 'btn btn--outline btn--lg';
    btnNo.className = 'btn btn--primary btn--lg';
    const firstInput = task2Card.querySelector('input[name="full_name"]');
    if (firstInput) firstInput.focus();
  };

  btnYes?.addEventListener('click', showTask1);
  btnNo?.addEventListener('click', showTask2);
  btnCancelToTask1?.addEventListener('click', showTask1);
  btnWalkinCancel?.addEventListener('click', showTask1);
}

// -------------------------------------------------------------
// TASK 1: Fast Door Attendance for Registered Attendees
// -------------------------------------------------------------

function setupTask1FastAttendance() {
  const searchInput = document.getElementById('registered-search-input');
  const namesInput = document.getElementById('att-names');
  const churchInput = document.getElementById('att-church');
  const adultsInput = document.getElementById('att-adults-count');
  const childrenInput = document.getElementById('att-children-count');
  const totalBadge = document.getElementById('att-total-badge');
  const form = document.getElementById('fast-attendance-form');

  const updateTask1Badge = () => {
    const adults = Math.max(0, parseInt(adultsInput?.value, 10) || 0);
    const children = Math.max(0, parseInt(childrenInput?.value, 10) || 0);
    const total = adults + children;
    if (totalBadge) {
      totalBadge.textContent = `Total: ${total} (${adults} Adult${adults === 1 ? '' : 's'} · ${children} Child${children === 1 ? '' : 'ren'})`;
    }
  };

  document.getElementById('btn-adults-minus')?.addEventListener('click', () => {
    adultsInput.value = String(Math.max(0, (parseInt(adultsInput.value, 10) || 0) - 1));
    updateTask1Badge();
  });
  document.getElementById('btn-adults-plus')?.addEventListener('click', () => {
    adultsInput.value = String((parseInt(adultsInput.value, 10) || 0) + 1);
    updateTask1Badge();
  });
  document.getElementById('btn-children-minus')?.addEventListener('click', () => {
    childrenInput.value = String(Math.max(0, (parseInt(childrenInput.value, 10) || 0) - 1));
    updateTask1Badge();
  });
  document.getElementById('btn-children-plus')?.addEventListener('click', () => {
    childrenInput.value = String((parseInt(childrenInput.value, 10) || 0) + 1);
    updateTask1Badge();
  });

  adultsInput?.addEventListener('input', updateTask1Badge);
  childrenInput?.addEventListener('input', updateTask1Badge);

  document.querySelectorAll('.adults-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      adultsInput.value = String(parseInt(btn.dataset.val, 10) || 0);
      updateTask1Badge();
    });
  });

  document.querySelectorAll('.children-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      childrenInput.value = String(parseInt(btn.dataset.val, 10) || 0);
      updateTask1Badge();
    });
  });

  updateTask1Badge();

  // Live Auto-complete from registrants database
  if (searchInput) {
    searchInput.addEventListener('input', debounce(async () => {
      const q = searchInput.value.trim();
      const resultsEl = document.getElementById('registered-search-results');
      if (!resultsEl) return;

      if (!q || q.length < 2) {
        resultsEl.innerHTML = '';
        return;
      }

      const sanitized = q.replace(/[,()]/g, '').trim();
      if (!sanitized) return;
      const hasDigits = /\d/.test(sanitized);
      const phoneQuery = hasDigits ? formatPhoneNumber(sanitized) : null;
      const orFilter = phoneQuery
        ? `full_name.ilike.%${sanitized}%,contact_phone.ilike.%${phoneQuery}%,church_affiliation.ilike.%${sanitized}%`
        : `full_name.ilike.%${sanitized}%,church_affiliation.ilike.%${sanitized}%`;

      const { data, error } = await supabase
        .from('registrants')
        .select('id, full_name, category, church_affiliation, contact_phone, is_checked_in, number_of_members')
        .or(orFilter)
        .limit(6);

      if (error || !data || data.length === 0) {
        resultsEl.innerHTML = `
          <div style="padding: 10px 14px; font-size: 0.84rem; color: #64748B; background: #F8FAFC; border-radius: 8px;">
            No registered match found. Enter names manually below or click <strong>NO, NOT YET</strong> to register them.
          </div>
        `;
        return;
      }

      resultsEl.innerHTML = data.map((r) => `
        <button type="button" class="search-result" data-id="${r.id}" style="width: 100%; text-align: left; display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; margin-bottom: 6px; border: 1px solid #E2E8F0; border-radius: 10px; background: #FFFFFF; cursor: pointer;">
          <div>
            <strong style="color: #0F172A; font-size: 0.92rem; display: block;">${escapeHtml(r.full_name)}</strong>
            <span style="font-size: 0.78rem; color: #64748B;">
              ${escapeHtml(r.church_affiliation || r.category || 'Attendee')} · ${escapeHtml(r.contact_phone || '')}
            </span>
          </div>
          ${r.is_checked_in ? '<span class="badge badge--yes" style="font-size: 0.72rem;">Already checked in</span>' : '<span class="badge" style="background: #EFF6FF; color: #2563EB; font-size: 0.72rem;">Select</span>'}
        </button>
      `).join('');

      resultsEl.querySelectorAll('.search-result').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = data.find((x) => x.id === btn.dataset.id);
          if (item) {
            namesInput.value = item.full_name;
            churchInput.value = item.church_affiliation || (item.category === 'church' ? item.full_name : 'General Fellowship');
            namesInput.dataset.registrantId = item.id;
            if (item.number_of_members && item.number_of_members > 1) {
              adultsInput.value = String(item.number_of_members);
              childrenInput.value = '0';
              updateTask1Badge();
            }
            const matchedBanner = document.getElementById('usher-matched-banner');
            const matchedName = document.getElementById('usher-matched-name');
            if (matchedBanner && matchedName) {
              matchedName.textContent = `${item.full_name} (${item.contact_phone || item.category})`;
              matchedBanner.hidden = false;
            }
            resultsEl.innerHTML = '';
            searchInput.value = '';
            adultsInput.focus();
          }
        });
      });
    }, 300));
  }

  document.getElementById('btn-clear-matched')?.addEventListener('click', () => {
    delete namesInput.dataset.registrantId;
    namesInput.value = '';
    churchInput.value = '';
    const matchedBanner = document.getElementById('usher-matched-banner');
    if (matchedBanner) matchedBanner.hidden = true;
    namesInput.focus();
  });

  // Fast Attendance Form Submission
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmitting) return;

    const names = namesInput?.value.trim();
    const church = churchInput?.value.trim();
    const adultsCount = Math.max(0, parseInt(adultsInput?.value, 10) || 0);
    const childrenCount = Math.max(0, parseInt(childrenInput?.value, 10) || 0);
    const paxCount = adultsCount + childrenCount;
    const existingRegistrantId = namesInput?.dataset.registrantId || null;

    if (!names) {
      showToast('Please enter the attendee name(s) or group leader.', 'error');
      namesInput?.focus();
      return;
    }

    if (!church) {
      showToast('Please enter their home church or ministry affiliation.', 'error');
      churchInput?.focus();
      return;
    }

    if (paxCount < 1) {
      showToast('Please count at least 1 Adult or 1 Child.', 'error');
      adultsInput?.focus();
      return;
    }

    const submitBtn = document.getElementById('btn-submit-attendance');
    isSubmitting = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="spin-animation"><i class="bi bi-arrow-repeat"></i></span> Recording Attendance…';
    }

    try {
      const { data: userRes } = await supabase.auth.getUser();
      const usherUserId = userRes?.user?.id || null;

      // 1. Update existing registrant if matched via quick search
      let regId = existingRegistrantId;
      if (regId) {
        await supabase
          .from('registrants')
          .update({ is_checked_in: true, checked_in_at: new Date().toISOString() })
          .eq('id', regId);
      }

      // 2. Insert check-in attendance row with separate adults and children counts
      const { error: checkInError } = await supabase
        .from('check_ins')
        .insert({
          registrant_id: regId,
          sex: paxCount > 1 ? 'group' : 'male',
          adults: adultsCount,
          children: childrenCount,
          checked_in_by: usherUserId,
          checked_in_at: getIsoSessionTimestamp(selectedSessionDate),
        });

      if (checkInError) throw checkInError;

      // 3. Log usher activity
      await supabase.from('usher_activity_log').insert({
        usher_id: usherUserId,
        action: 'check_in',
        registrant_id: regId,
        details: {
          names,
          church,
          adults: adultsCount,
          children: childrenCount,
          pax: paxCount,
          session_date: selectedSessionDate,
          usher_username: currentProfile?.username || 'usher',
        },
      });

      showToast(`Admitted ${paxCount} (${adultsCount} Adult, ${childrenCount} Child) — ${names}!`, 'success');

      // Reset fields for the next person in line
      namesInput.value = '';
      churchInput.value = '';
      adultsInput.value = '1';
      childrenInput.value = '0';
      updateTask1Badge();
      delete namesInput.dataset.registrantId;
      const matchedBanner = document.getElementById('usher-matched-banner');
      if (matchedBanner) matchedBanner.hidden = true;

      await Promise.allSettled([refreshTodayCount(), loadRecentDoorEntries()]);
      namesInput.focus();
    } catch (err) {
      console.error('Failed to submit attendance:', err);
      showToast('Could not record attendance. Please check network connection.', 'error');
    } finally {
      isSubmitting = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i class="bi bi-check2-circle"></i> <span>Record Daily Attendance &amp; Admit</span>';
      }
    }
  });
}

// -------------------------------------------------------------
// TASK 2: Walk-In Registration with Instant Daily Attendance
// -------------------------------------------------------------

function setupTask2WalkInRegistration() {
  const form = document.getElementById('walkin-register-form');
  const card = document.getElementById('task2-card');
  if (!form || !card) return;

  const walkinAdultsInput = document.getElementById('walkin-adults');
  const walkinChildrenInput = document.getElementById('walkin-children');
  const walkinTotalBadge = document.getElementById('walkin-total-badge');

  const updateWalkinTotalBadge = () => {
    const a = Math.max(0, parseInt(walkinAdultsInput?.value, 10) || 0);
    const c = Math.max(0, parseInt(walkinChildrenInput?.value, 10) || 0);
    if (walkinTotalBadge) {
      walkinTotalBadge.textContent = `Total: ${a + c} (${a} Adult${a === 1 ? '' : 's'} · ${c} Child${c === 1 ? '' : 'ren'})`;
    }
  };

  walkinAdultsInput?.addEventListener('input', updateWalkinTotalBadge);
  walkinChildrenInput?.addEventListener('input', updateWalkinTotalBadge);
  updateWalkinTotalBadge();

  // Category Tab Switching
  card.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      card.querySelectorAll('.tab').forEach((t) => {
        t.classList.remove('tab--active');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('tab--active');
      tab.setAttribute('aria-selected', 'true');
      pendingCategory = tab.dataset.category;
      document.getElementById('walkin-category').value = pendingCategory;

      card.querySelectorAll('.reg-form__group').forEach((group) => {
        group.hidden = group.dataset.group !== pendingCategory;
      });

      if (walkinAdultsInput && (pendingCategory === 'institution' || pendingCategory === 'church')) {
        const groupMembersInput = form.querySelector(`.reg-form__group[data-group="${pendingCategory}"] [name="number_of_members"]`);
        walkinAdultsInput.value = groupMembersInput?.value || '5';
      } else if (walkinAdultsInput) {
        walkinAdultsInput.value = '1';
      }
      updateWalkinTotalBadge();
    });
  });

  // Sync delegation size input with adults headcount automatically
  form.querySelectorAll('[name="number_of_members"]').forEach((input) => {
    input.addEventListener('input', () => {
      const val = parseInt(input.value, 10);
      if (walkinAdultsInput && val >= 0) {
        walkinAdultsInput.value = String(val);
        updateWalkinTotalBadge();
      }
    });
  });

  // Instant Attendance Submit Button
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmitting) return;

    const activeGroup = form.querySelector(`.reg-form__group[data-group="${pendingCategory}"]`);
    const getVal = (name) => activeGroup.querySelector(`[name="${name}"]`)?.value.trim() || '';

    const fullName = getVal('full_name');
    const rawPhone = getVal('contact_phone');
    const church = getVal('church_affiliation') || getVal('full_name');
    const location = getVal('location');
    const invitedBy = getVal('invited_by');
    const adultsCount = Math.max(0, parseInt(walkinAdultsInput?.value, 10) || 0);
    const childrenCount = Math.max(0, parseInt(walkinChildrenInput?.value, 10) || 0);
    const paxCount = adultsCount + childrenCount;

    if (!fullName) {
      showToast('Please enter the attendee or organization name.', 'error');
      activeGroup.querySelector('[name="full_name"]')?.focus();
      return;
    }

    if (!rawPhone) {
      showToast('Contact phone number is required so they receive conference SMS messages.', 'error');
      activeGroup.querySelector('[name="contact_phone"]')?.focus();
      return;
    }

    if (paxCount < 1) {
      showToast('Please count at least 1 Adult or 1 Child.', 'error');
      walkinAdultsInput?.focus();
      return;
    }

    const formattedPhone = formatPhoneNumber(rawPhone);
    if (!formattedPhone || formattedPhone.replace(/\D/g, '').length < 9) {
      showToast('Please enter a valid phone number (e.g. 0244123456 or +233...).', 'error');
      activeGroup.querySelector('[name="contact_phone"]')?.focus();
      return;
    }

    const submitBtn = document.getElementById('btn-walkin-instant-attendance');
    isSubmitting = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="spin-animation"><i class="bi bi-arrow-repeat"></i></span> Registering &amp; Counting Attendance…';
    }

    try {
      const { data: userRes } = await supabase.auth.getUser();
      const usherUserId = userRes?.user?.id || null;

      // 1. Insert Registrant row
      const registrantPayload = {
        category: pendingCategory,
        full_name: fullName,
        location: location || null,
        contact_phone: formattedPhone,
        invited_by: invitedBy || null,
        is_checked_in: true,
        checked_in_at: new Date().toISOString(),
        registered_via: 'usher',
        registered_by: usherUserId,
      };

      if (pendingCategory === 'person') {
        registrantPayload.church_affiliation = church || null;
        registrantPayload.is_first_time = document.getElementById('walkin-first-time')?.checked ?? false;
      } else {
        registrantPayload.number_of_members = paxCount;
      }

      const { data: newReg, error: regError } = await supabase
        .from('registrants')
        .insert(registrantPayload)
        .select('id')
        .single();

      if (regError) throw regError;

      // 2. Insert into invitations table as well so SMS campaigns & invitations directory track this number
      try {
        await supabase.from('invitations').insert({
          contact_name: fullName,
          contact_phone: formattedPhone,
          batch_label: `Door Walk-in (${formatDate(selectedSessionDate)})`,
          converted: true,
          registrant_id: newReg.id,
          sms_sent: false,
          uploaded_by: usherUserId,
        });
      } catch (invErr) {
        console.warn('Could not mirror contact to invitations:', invErr);
      }

      // 3. Immediately log attendance in check_ins for the selected date (Adults & Children split)
      const { error: checkInError } = await supabase
        .from('check_ins')
        .insert({
          registrant_id: newReg.id,
          sex: paxCount > 1 ? 'group' : 'male',
          adults: adultsCount,
          children: childrenCount,
          checked_in_by: usherUserId,
          checked_in_at: getIsoSessionTimestamp(selectedSessionDate),
        });

      if (checkInError) throw checkInError;

      // 4. Log usher audit trail
      await supabase.from('usher_activity_log').insert({
        usher_id: usherUserId,
        action: 'new_registration',
        registrant_id: newReg.id,
        details: {
          full_name: fullName,
          church,
          phone: formattedPhone,
          adults: adultsCount,
          children: childrenCount,
          pax: paxCount,
          session_date: selectedSessionDate,
          usher_username: currentProfile?.username || 'usher',
        },
      });

      // 5. Dispatch confirmation SMS in background
      sendRegistrationConfirmationSms({
        fullName,
        phone: formattedPhone,
        registrantId: newReg.id,
      }).catch(() => {});

      showToast(`Success! ${fullName} registered (${adultsCount} Adult, ${childrenCount} Child admitted).`, 'success');

      // Reset form
      form.reset();
      if (walkinAdultsInput) walkinAdultsInput.value = '1';
      if (walkinChildrenInput) walkinChildrenInput.value = '0';
      updateWalkinTotalBadge();

      await Promise.allSettled([refreshTodayCount(), loadRecentDoorEntries()]);

      // Return to Task 1 ready for the next person
      document.getElementById('btn-switch-registered')?.click();
    } catch (err) {
      console.error('Walk-in registration error:', err);
      showToast('Failed to complete walk-in registration. Please try again.', 'error');
    } finally {
      isSubmitting = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i class="bi bi-person-check-fill"></i> <span>Save Registration &amp; Count Daily Attendance</span>';
      }
    }
  });
}

