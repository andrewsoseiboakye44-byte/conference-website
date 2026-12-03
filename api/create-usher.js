// ============================================================
// Vercel Serverless Function: api/create-usher.js
// Enables secure admin-only usher account creation, password
// reset, and auth cleanup without corrupting the Admin session.
// ============================================================

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://rhdqrocagrkogbztwpmg.supabase.co').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || 'sb_publishable_rmQ97GXrUaGcsGIIFrdUeg_zj_5gfeI').trim();

const ALLOWED_ACTIONS = new Set(['create', 'reset-password', 'delete']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isAllowedOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return null;

  const extraAllowed = (process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extraAllowed.includes(origin)) return origin;

  try {
    const originUrl = new URL(origin);
    const reqHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').toLowerCase();
    if (reqHost && originUrl.host.toLowerCase() === reqHost) {
      return origin;
    }
    if (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1') {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function setSecurityCorsHeaders(req, res) {
  const allowedOrigin = isAllowedOrigin(req);
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
}

async function verifyAdminCaller(authHeader) {
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return null;
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt || jwt === SUPABASE_ANON_KEY) return null;

  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${jwt}`,
      },
    });
    if (!userRes.ok) return null;
    const user = await userRes.json();
    if (!user?.id) return null;

    const profileUrl = `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=role,is_active`;
    let profs = null;

    if (SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const srRes = await fetch(profileUrl, {
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          },
        });
        if (srRes.ok) profs = await srRes.json();
      } catch {}
    }

    if (!Array.isArray(profs) || profs.length === 0) {
      const jwtRes = await fetch(profileUrl, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${jwt}`,
        },
      });
      if (jwtRes.ok) profs = await jwtRes.json();
    }

    if (Array.isArray(profs) && profs[0]?.role === 'admin' && profs[0]?.is_active === true) {
      return { user, jwt };
    }
  } catch {
    return null;
  }
  return null;
}

async function upsertProfile(userId, cleanUsername, callerJwt) {
  const key = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
  const bearer = SUPABASE_SERVICE_ROLE_KEY || callerJwt;
  if (!bearer) return { ok: false, error: 'Missing admin authorization for profile creation.' };

  const res = await fetch(`${SUPABASE_URL}/rest/v1/profiles`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: key,
      Authorization: `Bearer ${bearer}`,
      Prefer: 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify({
      id: userId,
      role: 'usher',
      username: cleanUsername,
      is_active: true,
    }),
  });

  if (!res.ok) {
    const errJson = await res.json().catch(() => null);
    return {
      ok: false,
      error: errJson?.message || errJson?.hint || `Profile insert failed (HTTP ${res.status})`,
    };
  }
  return { ok: true };
}

async function processRequest(body, authHeader) {
  const action = String(body?.action || 'create').toLowerCase().trim();
  if (!ALLOWED_ACTIONS.has(action)) {
    return { status: 400, data: { error: 'Invalid action requested.' } };
  }

  // Every action on this endpoint strictly requires a verified active Admin JWT.
  const caller = await verifyAdminCaller(authHeader);
  if (!caller) {
    return { status: 401, data: { error: 'Admin authorization required.' } };
  }

  if (action === 'reset-password') {
    const userId = String(body?.user_id || '').trim();
    const password = String(body?.password || '');
    if (!UUID_RE.test(userId) || password.length < 6 || password.length > 128) {
      return { status: 400, data: { error: 'Valid user_id and password (6-128 characters) are required.' } };
    }
    if (!SUPABASE_SERVICE_ROLE_KEY) {
      return { status: 501, data: { error: 'Service role key not configured on server.' } };
    }

    const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
      body: JSON.stringify({ password, email_confirm: true }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return { status: res.status || 400, data: { error: json?.msg || json?.message || 'Failed to update password.' } };
    }
    return { status: 200, data: { ok: true } };
  }

  if (action === 'delete') {
    const userId = String(body?.user_id || '').trim();
    if (!UUID_RE.test(userId)) {
      return { status: 400, data: { error: 'Valid user_id is required.' } };
    }
    if (!SUPABASE_SERVICE_ROLE_KEY) {
      return { status: 501, data: { error: 'Service role key not configured on server.' } };
    }
    if (userId === caller.user.id) {
      return { status: 400, data: { error: 'Cannot delete your own active admin account.' } };
    }

    const delRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    if (!delRes.ok && delRes.status !== 404) {
      const delJson = await delRes.json().catch(() => null);
      return { status: delRes.status || 400, data: { error: delJson?.msg || delJson?.message || 'Failed to delete user.' } };
    }
    return { status: 200, data: { ok: true } };
  }

  // Default action: create usher
  const username = String(body?.username || '').trim().toLowerCase();
  const password = String(body?.password || '');

  if (!username || password.length < 6 || password.length > 128) {
    return {
      status: 400,
      data: { error: 'Username and password (6-128 characters) are required.' },
    };
  }

  const cleanUsername = username.replace(/[^a-z0-9_.-]/g, '').slice(0, 64);
  if (!cleanUsername) {
    return { status: 400, data: { error: 'Valid alphanumeric username is required.' } };
  }
  const email = `${cleanUsername}@usher.conference.com`;

  // 1. If service role key is configured, use admin API (auto-confirms email immediately)
  if (SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          user_metadata: { role: 'usher', username: cleanUsername },
        }),
      });

      const json = await res.json().catch(() => null);
      if (res.ok && json?.id) {
        const profResult = await upsertProfile(json.id, cleanUsername, caller.jwt);
        if (!profResult.ok) {
          return { status: 500, data: { error: profResult.error } };
        }
        return { status: 200, data: { ok: true, user_id: json.id, confirmed: true } };
      }
      if (json?.msg?.toLowerCase().includes('already') || json?.message?.toLowerCase().includes('already')) {
        return { status: 409, data: { error: `Usher "${cleanUsername}" already exists in authentication.`, already_exists: true } };
      }
    } catch (adminErr) {
      console.warn('Admin create user error, falling back to signup:', adminErr);
    }
  }

  // 2. Fallback: standard signup using anon key + verified Admin JWT for profile creation
  try {
    const signupRes = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({
        email,
        password,
        data: { role: 'usher', username: cleanUsername },
      }),
    });

    const signupJson = await signupRes.json().catch(() => null);
    if (!signupRes.ok) {
      const msg = signupJson?.msg || signupJson?.error_description || signupJson?.message || 'Failed to create user';
      const isAlready = msg.toLowerCase().includes('already');
      return {
        status: signupRes.status || 400,
        data: { error: msg, already_exists: isAlready },
      };
    }

    const userObj = signupJson?.user || signupJson;
    const userId = userObj?.id;

    if (Array.isArray(userObj?.identities) && userObj.identities.length === 0) {
      return {
        status: 409,
        data: { error: `Usher "${cleanUsername}" already exists in authentication.`, already_exists: true },
      };
    }

    if (!userId) {
      return { status: 500, data: { error: 'Auth signup did not return a valid user ID.' } };
    }

    const profResult = await upsertProfile(userId, cleanUsername, caller.jwt);
    if (!profResult.ok) {
      return {
        status: 200,
        data: {
          ok: false,
          user_id: userId,
          needs_client_finalize: true,
          confirmed: Boolean(userObj?.email_confirmed_at),
          error: profResult.error,
        },
      };
    }

    return {
      status: 200,
      data: {
        ok: true,
        user_id: userId,
        confirmed: Boolean(userObj?.email_confirmed_at || signupJson?.session),
      },
    };
  } catch (err) {
    return { status: 500, data: { error: err.message || 'Server error creating usher' } };
  }
}

module.exports = async function handler(req, res) {
  setSecurityCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    if (req.headers?.origin && !isAllowedOrigin(req)) {
      return res.status(403).end();
    }
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  if (req.headers?.origin && !isAllowedOrigin(req)) {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body || '{}');
    } catch {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
  }

  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  const result = await processRequest(body, authHeader);
  return res.status(result.status).json(result.data);
};
