// ============================================================
// create-usher — admin-only. Creates a real Supabase Auth user
// under an internal "username@usher.local" email, plus a
// matching profiles row with role='usher'.
// ============================================================

import { corsHeaders } from '../_shared/cors.ts';
import { requireAdmin } from '../_shared/supabase-admin.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const { admin } = await requireAdmin(req);
    const { username, password } = await req.json();

    if (!username || !password || password.length < 6) {
      return new Response(JSON.stringify({ error: 'Username and a 6+ character password are required' }), { status: 400, headers: corsHeaders });
    }

    const cleanUsername = username.trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    const email = `${cleanUsername}@usher.conference.com`;

    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { role: 'usher', username: cleanUsername },
    });
    if (createError) throw createError;

    const { error: profileError } = await admin.from('profiles').upsert({
      id: created.user.id,
      role: 'usher',
      username: cleanUsername,
      is_active: true,
    });
    if (profileError) throw profileError;

    return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: corsHeaders });
  }
});
