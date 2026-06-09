/**
 * Shared environment helpers for the AWS atomic demos.
 *
 * Every demo reads its AWS region and a resource-name prefix from the same
 * place so you can point all of them at the same account/region with one
 * set of env vars. Credentials themselves are resolved by the AWS SDK's
 * default provider chain (env vars, shared config file, SSO, etc.) — we
 * never read or print them here.
 */

/** AWS region for every demo. Falls back to us-east-1 if unset. */
export const REGION =
  process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";

/**
 * Prefix applied to every resource name the demos create, so runs are
 * isolated and easy to find/clean up in the console. Override with
 * DEMO_PREFIX to avoid collisions on shared accounts.
 */
export const PREFIX = process.env.DEMO_PREFIX ?? "atomic-demo";

/** Build a globally-unique-ish name from the prefix + a suffix. */
export function resourceName(suffix: string): string {
  return `${PREFIX}-${suffix}`;
}

/** Small helper so demos can print section headers consistently. */
export function step(title: string): void {
  console.log(`\n=== ${title} ===`);
}
