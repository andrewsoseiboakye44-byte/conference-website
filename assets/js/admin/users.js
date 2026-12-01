// ============================================================
// admin/users.js — Comprehensive Door Usher Account Management:
// - Multi-tier account creation (Edge Function -> Netlify Proxy -> Isolated Auth SignUp)
// - Enable / Disable account status toggle
// - Delete usher account with database cleanup
// - Secure password reset
// - Live door check-in activity audit log
// ============================================================

import { supabase } from '../config.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../config.js';
import { showToast, formatDate, formatTime, escapeHtml } from '../utils.js';

export async function initUsers() {
  await loadUshers();
  await loadUsherActivityLog();

  const form = document.getElementById('add-usher-form');
  if (form && !form.dataset.bound) {
    form.dataset.bound = 'true';
    form.addEventListener('submit', handleCreate);

    // Wire password visibility toggles in the user management form
    form.querySelectorAll('.toggle-visibility').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.target);
        if (input) {
          const isPassword = input.type === 'password';
          input.type = isPassword ? 'text' : 'password';
          const icon = btn.querySelector('i');
          if (icon) {
            icon.className = isPassword ? 'bi bi-eye-slash-fill' : 'bi bi-eye-fill';
          }
        }
      });
    });

    // Wire Generate Password button
    const genPwdBtn = document.getElementById('btn-generate-usher-pwd');
    if (genPwdBtn && !genPwdBtn.dataset.bound) {
      genPwdBtn.dataset.bound = 'true';
      genPwdBtn.addEventListener('click', () => {
        const randomNum = Math.floor(1000 + Math.random() * 9000);
        const generated = `Usher@${randomNum}`;
        const pwdInput = document.getElementById('usher-password-new');
        if (pwdInput) {
          pwdInput.type = 'text';
          pwdInput.value = generated;
          navigator.clipboard?.writeText(generated);
          showToast(`Password generated: ${generated} (copied to clipboard)`, 'info');
        }
      });
    }

    // Wire Copy Usher Credentials button
    const copyCredsBtn = document.getElementById('btn-copy-usher-creds');
    if (copyCredsBtn && !copyCredsBtn.dataset.bound) {
      copyCredsBtn.dataset.bound = 'true';
      copyCredsBtn.addEventListener('click', () => {
        const u = document.getElementById('created-usher-user')?.textContent || '';
        const p = document.getElementById('created-usher-pass')?.textContent || '';
        const loginUrl = new URL('./login.html#usher', window.location.href).href;
        const text = `Door Usher Login Credentials:\nSign In Link: ${loginUrl}\nRole: Door Usher\nUsername: ${u}\nPassword: ${p}`;
        navigator.clipboard?.writeText(text);
        showToast('Usher login details copied to clipboard!', 'success');
      });
    }
  }

  const refreshActivityBtn = document.getElementById('refresh-usher-activity-btn');
  if (refreshActivityBtn && !refreshActivityBtn.dataset.bound) {
    refreshActivityBtn.dataset.bound = 'true';
    refreshActivityBtn.addEventListener('click', async () => {
      refreshActivityBtn.classList.add('btn-spinning');
      try {
        await loadUsherActivityLog();
        showToast('Usher activity log refreshed.', 'info');
      } finally {
        setTimeout(() => refreshActivityBtn.classList.remove('btn-spinning'), 500);
      }
    });
  }
}

async function loadUshers() {
  const tbody = document.getElementById('ushers-tbody');
  if (!tbody) return;

  const { data, error } = await supabase
    .from('profiles')
    .select('id, username, is_active, created_at')
    .eq('role', 'usher')
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Error loading ushers:', error);
    tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: #EF4444; padding: 24px;">Failed to load usher accounts. Please check database permissions.</td></tr>';
    return;
  }

  if (!data || data.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: #64748B; padding: 24px;">No door usher accounts created yet. Use the form above to create one.</td></tr>';
    return;
  }

  tbody.innerHTML = data.map((u) => `
    <tr class="usher-card-row">
      <td class="usher-cell-name" data-label="Usher Account" style="font-weight: 700; color: #0F172A;">
        <i class="bi bi-person-badge text-primary me-1"></i> ${escapeHtml(u.username)}
      </td>
      <td class="usher-cell-status" data-label="Status">
        <span class="badge ${u.is_active ? 'badge--yes' : 'badge--no'}">
          <i class="bi ${u.is_active ? 'bi-check-circle-fill' : 'bi-x-circle-fill'}"></i>
          ${u.is_active ? 'Active' : 'Disabled'}
        </span>
      </td>
      <td class="usher-cell-created" data-label="Created On" style="color: #64748B; font-size: 0.85rem;">${formatDate(u.created_at)}</td>
      <td class="usher-cell-actions" data-label="Actions">
        <div class="usher-actions-wrap" style="display: flex; gap: 8px; flex-wrap: wrap;">
          <button class="btn btn--outline btn--sm" data-toggle="${u.id}" data-active="${u.is_active}" title="Toggle active status">
            ${u.is_active ? '<i class="bi bi-pause-circle"></i> Disable' : '<i class="bi bi-play-circle"></i> Enable'}
          </button>
          <button class="btn btn--ghost btn--sm" data-reset="${u.id}" data-username="${escapeHtml(u.username)}" title="Reset password">
            <i class="bi bi-key"></i> Reset
          </button>
          <button class="btn btn--ghost btn--sm text-danger" data-delete="${u.id}" data-username="${escapeHtml(u.username)}" title="Delete usher account" style="color: #EF4444;">
            <i class="bi bi-trash3-fill"></i> Delete
          </button>
        </div>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => toggleActive(btn.dataset.toggle, btn.dataset.active === 'true'));
  });
  tbody.querySelectorAll('[data-reset]').forEach((btn) => {
    btn.addEventListener('click', () => resetPassword(btn.dataset.reset, btn.dataset.username));
  });
  tbody.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.addEventListener('click', () => deleteUsher(btn.dataset.delete, btn.dataset.username));
  });
}

async function finalizeUsherProfileAndConfirm(userId, cleanUsername) {
  if (!userId) return { ok: false, error: 'Missing user ID' };

  // 1. Prefer security-definer RPC (upserts profile AND confirms auth email immediately)
  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc('admin_finalize_usher_account', {
      p_user_id: userId,
      p_username: cleanUsername,
    });
    if (!rpcError && rpcData?.ok) {
      return { ok: true, confirmedViaRpc: true };
    }
  } catch {
    // RPC may not be installed yet if migration 016 hasn't been executed
  }

  // 2. Fallback: direct upsert into public.profiles using current Admin session
  const { error: profileError } = await supabase.from('profiles').upsert({
    id: userId,
    role: 'usher',
    username: cleanUsername,
    is_active: true,
    created_at: new Date().toISOString(),
  });

  if (profileError) {
    return { ok: false, error: profileError.message || 'Could not assign usher role in profiles table.' };
  }
  return { ok: true, confirmedViaRpc: false };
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

  // Sanitize username: only lowercase letters, numbers, dots, hyphens, and underscores
  const cleanUsername = baseUser.replace(/[^a-z0-9_.-]/g, '');
  if (!cleanUsername) {
    showToast('Please enter a valid alphanumeric username.', 'error');
    return;
  }

  // Pre-check if username is already active in profiles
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
  } catch (checkErr) {
    console.warn('Could not pre-check username:', checkErr);
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spin-animation"><i class="bi bi-arrow-repeat"></i></span> Creating Account…';
  }

  const usherEmail = `${cleanUsername}@usher.conference.com`;
  let createdUserId = null;
  let success = false;
  let alreadyExistsInAuth = false;
  let errorMsg = null;

  const { data: sessionData } = await supabase.auth.getSession();
  const adminToken = sessionData?.session?.access_token || '';

  // -------------------------------------------------------------
  // Tier 1: Try Supabase Edge Function create-usher (if deployed)
  // -------------------------------------------------------------
  try {
    const fnRes = await supabase.functions.invoke('create-usher', {
      body: { username: cleanUsername, password },
    });
    if (!fnRes.error && (fnRes.data?.ok || fnRes.data?.success)) {
      success = true;
    } else if (fnRes.error && !fnRes.error.message?.includes('not found') && !fnRes.error.message?.includes('404')) {
      errorMsg = fnRes.error.message;
    }
  } catch (fnErr) {
    console.warn('Edge Function create-usher unavailable, trying API proxy:', fnErr);
  }

  // -------------------------------------------------------------
  // Tier 2: Try Vercel Serverless / Netlify Function / Local PHP proxy
  // -------------------------------------------------------------
  if (!success) {
    const proxyCandidates = [
      '/api/create-usher',
      '/.netlify/functions/create-usher',
      new URL('api-php/create-usher.php', window.location.href).href,
      '/conference-website/api-php/create-usher.php',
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
            // Always verify/finalize profile + confirmation via RPC when available
            if (createdUserId) {
              const fin = await finalizeUsherProfileAndConfirm(createdUserId, cleanUsername);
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
            const fin = await finalizeUsherProfileAndConfirm(createdUserId, cleanUsername);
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
      } catch (pErr) {
        console.warn('Proxy candidate note:', pErr);
      }
    }
  }

  // -------------------------------------------------------------
  // Tier 3: Direct Isolated Supabase Auth Client Fallback
  // -------------------------------------------------------------
  if (!success && !alreadyExistsInAuth) {
    try {
      const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');

      const isolatedClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });

      const { data: signUpData, error: signUpError } = await isolatedClient.auth.signUp({
        email: usherEmail,
        password: password,
        options: {
          data: { role: 'usher', username: cleanUsername },
        },
      });

      if (signUpError) {
        if (signUpError.message?.toLowerCase().includes('already') || signUpError.status === 422) {
          alreadyExistsInAuth = true;
          errorMsg = `User "${cleanUsername}" already exists in authentication.`;
        } else {
          errorMsg = signUpError.message;
        }
      } else if (Array.isArray(signUpData?.user?.identities) && signUpData.user.identities.length === 0) {
        // Supabase returns fake 200 with empty identities if email already exists
        alreadyExistsInAuth = true;
        errorMsg = `User "${cleanUsername}" already exists in authentication.`;
      } else if (signUpData?.user?.id) {
        createdUserId = signUpData.user.id;
        const fin = await finalizeUsherProfileAndConfirm(createdUserId, cleanUsername);
        if (fin.ok) {
          success = true;
        } else {
          errorMsg = fin.error;
        }
      }
    } catch (directErr) {
      console.error('Direct isolated signup failed:', directErr);
      errorMsg = errorMsg || directErr.message;
    }
  }

  // -------------------------------------------------------------
  // Tier 4: Recover orphan auth user (exists in auth.users without profile)
  // -------------------------------------------------------------
  if (!success && alreadyExistsInAuth) {
    try {
      const { data: recData, error: recError } = await supabase.rpc('admin_recover_orphan_usher', {
        p_username: cleanUsername,
        p_new_password: password,
      });
      if (!recError && recData?.ok) {
        success = true;
        errorMsg = null;
      } else if (recError) {
        errorMsg = 'This username already exists in authentication without a profile. Run SQL migration 016 in Supabase to auto-recover & enable password resets.';
      }
    } catch {
      // RPC not installed yet
    }
  }

  // Final database verification: confirm the usher row truly exists in profiles!
  if (success) {
    const { data: verifiedProfile } = await supabase
      .from('profiles')
      .select('id, username, role, is_active')
      .eq('username', cleanUsername)
      .maybeSingle();

    if (!verifiedProfile) {
      success = false;
      errorMsg = 'Account profile could not be verified in the database. Please run migration 016 in Supabase SQL Editor.';
    }
  }

  if (success) {
    showToast(`Door usher account "${cleanUsername}" created and verified!`, 'success');
    const banner = document.getElementById('usher-created-banner');
    const userEl = document.getElementById('created-usher-user');
    const passEl = document.getElementById('created-usher-pass');
    if (banner && userEl && passEl) {
      userEl.textContent = cleanUsername;
      passEl.textContent = password;
      banner.style.display = 'block';
    }
    e.target.reset();
    await loadUshers();
  } else {
    showToast(`Could not create usher: ${errorMsg || 'Please verify database permissions.'}`, 'error');
  }

  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<i class="bi bi-person-check-fill"></i> <span>Create Usher Account</span>';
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
  await loadUshers();
}

async function deleteUsher(id, username) {
  if (!confirm(`Are you sure you want to permanently delete door usher "${username}"?`)) {
    return;
  }

  try {
    // 1. Prefer RPC which cleanly removes both profile AND auth.users record
    const { data: rpcData, error: rpcError } = await supabase.rpc('admin_delete_usher_account', {
      p_user_id: id,
    });

    if (rpcError || !rpcData?.ok) {
      // 2. Fallback: direct profile deletion + serverless cleanup
      const { error: profileError } = await supabase
        .from('profiles')
        .delete()
        .eq('id', id);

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
    await loadUshers();
  } catch (err) {
    console.error('Failed to delete usher:', err);
    showToast(`Failed to delete usher account: ${err.message || 'Check database permissions.'}`, 'error');
  }
}

async function resetPassword(id, username) {
  const newPassword = prompt(`Enter new password for usher "${username}" (minimum 6 characters):`);
  if (!newPassword || newPassword.length < 6) {
    if (newPassword !== null) {
      showToast('Password must be at least 6 characters.', 'error');
    }
    return;
  }

  let resetSuccess = false;

  // 1. Try Database Admin RPC (migration 016)
  try {
    const { data, error } = await supabase.rpc('admin_reset_usher_password', {
      p_user_id: id,
      p_new_password: newPassword,
    });
    if (!error && data?.ok) {
      resetSuccess = true;
    }
  } catch {}

  // 2. Try Supabase Edge Function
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

  // 3. Try Vercel Serverless Function / Netlify / PHP proxy
  if (!resetSuccess) {
    const { data: sessionData } = await supabase.auth.getSession();
    const adminToken = sessionData?.session?.access_token || '';
    const candidates = [
      '/api/create-usher',
      '/.netlify/functions/reset-usher-password',
      new URL('api/reset-usher-password.php', window.location.href).href,
    ];

    for (const url of candidates) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
          },
          body: JSON.stringify({ action: 'reset-password', user_id: id, password: newPassword, username }),
        });
        if (res.status !== 404) {
          const json = await res.json().catch(() => null);
          if (res.ok && (json?.ok || json?.success)) {
            resetSuccess = true;
            break;
          }
        }
      } catch {}
    }
  }

  if (resetSuccess) {
    showToast(`Password for "${username}" updated successfully!`, 'success');
  } else {
    showToast('Password reset requires SQL migration 016 or SUPABASE_SERVICE_ROLE_KEY. You can also delete & re-create the usher.', 'error');
  }
}

async function loadUsherActivityLog() {
  const tbody = document.getElementById('usher-activity-tbody');
  if (!tbody) return;

  try {
    const { data, error } = await supabase
      .from('usher_activity_log')
      .select('id, action, registrant_id, details, created_at, registrants(full_name, church_affiliation)')
      .order('created_at', { ascending: false })
      .limit(60);

    if (error || !data || data.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #94A3B8; padding: 24px;">No door activity recorded yet. Entries will appear as ushers take attendance or register walk-ins.</td></tr>';
      return;
    }

    tbody.innerHTML = data.map((log) => {
      const actionBadge = log.action === 'check_in'
        ? '<span class="badge badge--yes"><i class="bi bi-door-open-fill"></i> Door Check-in</span>'
        : (log.action === 'new_registration'
            ? '<span class="badge" style="background:#EFF6FF; color:#2563EB;"><i class="bi bi-person-plus-fill"></i> Walk-in Reg</span>'
            : '<span class="badge" style="background:#F1F5F9; color:#475569;"><i class="bi bi-box-arrow-in-right"></i> Login</span>');

      const name = log.registrants?.full_name || log.details?.names || log.details?.full_name || log.details?.attendee_name || (log.action === 'login' ? `Usher: ${log.details?.username || 'Door Usher'}` : '—');
      const headcount = log.action === 'login'
        ? 'Session'
        : (log.details?.pax ? `${log.details.pax} pax` : (log.details?.members ? `${log.details.members} pax` : '1 pax'));
      const details = log.registrants?.church_affiliation || log.details?.church || log.details?.church_affiliation || (log.action === 'login' ? 'Signed in to Door Station' : (log.details?.phone || 'General Fellowship'));

      return `
        <tr>
          <td>${actionBadge}</td>
          <td style="font-weight: 600; color: #0F172A;">${escapeHtml(name)}</td>
          <td><span class="badge" style="background: #FEF3C7; color: #92400E; font-weight: 700;">${escapeHtml(headcount)}</span></td>
          <td style="color: #64748B; font-size: 0.88rem;">${escapeHtml(details)}</td>
          <td style="color: #64748B; font-size: 0.82rem;">${formatTime(log.created_at)}</td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    console.warn('Error loading usher activity log:', err);
    tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #EF4444; padding: 16px;">Failed to load activity log.</td></tr>';
  }
}
