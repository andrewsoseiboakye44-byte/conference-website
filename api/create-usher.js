// ============================================================
// Serverless Function: api/create-usher.js
// Compatible with Vercel Serverless Functions and Netlify
// Enables secure server-side usher account creation, password
// reset, and cleanup without corrupting the Admin session.
// ============================================================

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://rhdqrocagrkogbztwpmg.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_rmQ97GXrUaGcsGIIFrdUeg_zj_5gfeI';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

async function verifyAdminCaller(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const jwt = authHeader.slice(7).trim();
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

    const profRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=role,is_active`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${jwt}`,
      },
    });
    if (!profRes.ok) return null;
    const profs = await profRes.json();
    if (Array.isArray(profs) && profs[0]?.role === 'admin' && profs[0]?.is_active) {
      return { user, jwt };
    }
  } catch {
    return null;
  }
  return null;
}

async function upsertProfile(userId, cleanUsername, authToken) {
  const key = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
  const bearer = SUPABASE_SERVICE_ROLE_KEY || authToken;
  if (!bearer) return { ok: false, error: 'Missing admin authorization for profile creation' };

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
  const action = String(body?.action || 'create').toLowerCase();

  // Optional actions for password reset and user deletion when service role key is present
  if (action === 'reset-password') {
    const caller = await verifyAdminCaller(authHeader);
    if (!caller && !SUPABASE_SERVICE_ROLE_KEY) {
      return { status: 401, data: { error: 'Admin authorization required.' } };
    }
    const userId = body?.user_id;
    const password = String(body?.password || '');
    if (!userId || password.length < 6) {
      return { status: 400, data: { error: 'user_id and minimum 6-character password required.' } };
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
    const caller = await verifyAdminCaller(authHeader);
    if (!caller && !SUPABASE_SERVICE_ROLE_KEY) {
      return { status: 401, data: { error: 'Admin authorization required.' } };
    }
    const userId = body?.user_id;
    if (!userId) return { status: 400, data: { error: 'user_id required.' } };
    if (!SUPABASE_SERVICE_ROLE_KEY) {
      return { status: 501, data: { error: 'Service role key not configured on server.' } };
    }
    await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    return { status: 200, data: { ok: true } };
  }

  // Default action: create usher
  const username = String(body?.username || '').trim().toLowerCase();
  const password = String(body?.password || '');

  if (!username || !password || password.length < 6) {
    return {
      status: 400,
      data: { error: 'Username and minimum 6-character password are required.' },
    };
  }

  const cleanUsername = username.replace(/[^a-z0-9_.-]/g, '');
  if (!cleanUsername) {
    return { status: 400, data: { error: 'Valid alphanumeric username is required.' } };
  }
  const email = `${cleanUsername}@usher.conference.com`;

  const caller = await verifyAdminCaller(authHeader);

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
        const profResult = await upsertProfile(json.id, cleanUsername, caller?.jwt);
        if (!profResult.ok) {
          return { status: 500, data: { error: profResult.error } };
        }
        return { status: 200, data: { ok: true, user: json, user_id: json.id, confirmed: true } };
      }
      if (json?.msg?.toLowerCase().includes('already') || json?.message?.toLowerCase().includes('already')) {
        return { status: 409, data: { error: `Usher "${cleanUsername}" already exists in authentication.`, already_exists: true } };
      }
    } catch (adminErr) {
      console.warn('Admin create user error, falling back to signup:', adminErr);
    }
  }

  // 2. Fallback: standard signup using anon key + Admin JWT for profile creation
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

    // Detect Supabase obfuscated fake-200 response when email already exists & confirmation is enabled
    if (Array.isArray(userObj?.identities) && userObj.identities.length === 0) {
      return {
        status: 409,
        data: { error: `Usher "${cleanUsername}" already exists in authentication.`, already_exists: true },
      };
    }

    if (!userId) {
      return { status: 500, data: { error: 'Auth signup did not return a valid user ID.' } };
    }

    // Never return ok:true unless profile row was actually saved!
    const profResult = await upsertProfile(userId, cleanUsername, caller?.jwt);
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
        user: userObj,
        user_id: userId,
        confirmed: Boolean(userObj?.email_confirmed_at || signupJson?.session),
      },
    };
  } catch (err) {
    return { status: 500, data: { error: err.message || 'Server error creating usher' } };
  }
}

// Vercel Serverless Function entry point
module.exports = async function handler(req, res) {
  if (req && req.httpMethod && typeof res !== 'object' && !res?.status) {
    return netlifyHandler(req);
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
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

// Netlify Functions compatibility
async function netlifyHandler(event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: 'OK' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }
  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid JSON payload' }) };
  }
  const authHeader = event.headers?.authorization || event.headers?.Authorization || '';
  const result = await processRequest(body, authHeader);
  return {
    statusCode: result.status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify(result.data),
  };
}

module.exports.handler = netlifyHandler;
