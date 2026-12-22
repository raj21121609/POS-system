// Supabase service-role client & config loader for Edge Functions.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

let _client: SupabaseClient | null = null;

export function getAdminClient(): SupabaseClient {
  if (_client) return _client;
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  _client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return _client;
}

export function getEnvConfig() {
  const env = Deno.env.get('NODE_ENV') ?? 'production';
  const pepper = Deno.env.get('CREDENTIAL_PEPPER') ?? (env === 'production' ? '' : 'dev-credential-pepper');
  const gateway = Deno.env.get('PAYMENT_GATEWAY') ?? (env === 'production' ? 'disabled' : 'mock');
  const publicUrl = Deno.env.get('PUBLIC_URL') ?? 'http://localhost:3000';
  if (env === 'production' && (!pepper || pepper.startsWith('dev-'))) {
    throw new Error('CREDENTIAL_PEPPER must be configured in production');
  }
  return { env, pepper, gateway, publicUrl };
}
