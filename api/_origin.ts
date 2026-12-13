// Shared origin checks and deployment addresses for server-generated links.
export const PRODUCTION_SITE_ORIGIN = "https://www.gatehousehomecleaning.com";

function configuredSmsPilotOrigin(): string | undefined {
  const pilot = "https://sms-pilot.gatehousehomecleaning.com";
  if (process.env.VERCEL_ENV === "preview" && process.env.QUO_SMS_MODE === "pilot" &&
      process.env.QUO_PILOT_SITE_ORIGIN === pilot) return pilot;
}

export function isPreviewOrigin(origin: unknown): boolean {
  if (typeof origin !== "string") return false;
  return /^https:\/\/gatehouse-site-[A-Za-z0-9-]+\.vercel\.app$/.test(origin);
}

export function configuredPreviewOrigins(): string[] {
  const origins = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL]
    .map((host) => `https://${host ?? ""}`)
    .filter(isPreviewOrigin);
  const pilot = configuredSmsPilotOrigin();
  if (pilot) origins.push(pilot);
  return origins;
}

export function gatehouseSiteOrigin(): string {
  if (process.env.VERCEL_ENV !== "preview") return PRODUCTION_SITE_ORIGIN;
  const origins = configuredPreviewOrigins();
  // Prefer the branded pilot, then the stable branch alias.
  const origin = origins[origins.length - 1];
  if (!origin) throw new Error("preview_site_origin_unavailable");
  return origin;
}

export function isAllowedOrigin(origin: unknown, allowed: readonly string[]): boolean {
  if (typeof origin === "string" && allowed.includes(origin)) return true;
  return isPreviewOrigin(origin) || (typeof origin === "string" && origin === configuredSmsPilotOrigin());
}
