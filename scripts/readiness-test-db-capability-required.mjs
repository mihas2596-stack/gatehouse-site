// TEMPORARY environment capability presence check. Never merge.
// No network, database access, schema changes or secret values in output.
globalThis.fetch = async () => { throw new Error("network_forbidden"); };
const print = console.log.bind(console);
console.log = console.error = console.warn = console.info = console.debug = () => {};
const project = "prsrymygmmpqwvzdmeuz";
const preview = process.env.VERCEL_ENV === "preview";
const exactTestProject = process.env.SUPABASE_URL === `https://${project}.supabase.co`;
if (!preview || !exactTestProject) {
  print("READINESS_DB_CAPABILITY " + JSON.stringify({ preview, exact_test_project: exactTestProject, inspected_connection_capabilities: false }));
  process.exitCode = 1;
} else {
  const dsnKeys = ["DATABASE_URL", "DIRECT_URL", "POSTGRES_URL", "POSTGRES_URL_NON_POOLING", "POSTGRES_PRISMA_URL", "SUPABASE_DB_URL", "SUPABASE_DATABASE_URL", "SUPABASE_DB_CONNECTION_STRING"];
  let dsnPresent = false, exactProjectDsn = false;
  for (const key of dsnKeys) {
    const value = process.env[key];
    if (!value) continue;
    dsnPresent = true;
    try {
      const parsed = new URL(value);
      if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.password) continue;
      const user = decodeURIComponent(parsed.username);
      const exactDirect = parsed.hostname === `db.${project}.supabase.co`;
      const exactPooler = parsed.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${project}`;
      if (exactDirect || exactPooler) exactProjectDsn = true;
    } catch { /* Presence is reported without disclosing malformed contents. */ }
  }
  const passwordPresent = Boolean(process.env.SUPABASE_DB_PASSWORD);
  const managementPresent = ["SUPABASE_ACCESS_TOKEN", "SUPABASE_MANAGEMENT_API_TOKEN", "SUPABASE_MANAGEMENT_TOKEN"].some(key => Boolean(process.env[key]));
  print("READINESS_DB_CAPABILITY " + JSON.stringify({
    preview: true,
    exact_test_project: true,
    inspected_connection_capabilities: true,
    recognized_postgres_dsn_present: dsnPresent,
    dsn_identifies_exact_test_project: exactProjectDsn,
    test_database_password_present: passwordPresent,
    management_token_present: managementPresent,
    network_used: false,
    credentials_verified: false,
    schema_changed: false,
    secret_values_disclosed: false,
  }));
  // The deployment status is itself the non-secret result when private logs
  // cannot be opened. This checks presence and exact project identification,
  // not whether the credential is accepted by PostgreSQL or Management API.
  if (!exactProjectDsn && !passwordPresent && !managementPresent) process.exitCode = 1;
}
