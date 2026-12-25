import { setTimeout as wait } from 'node:timers/promises';

// The fixture needs two distinct accepted steps for enrollment and sign-in.
// Keep time for the previous step to reach the server even under parallel load.
export async function enrollmentCode(totp) {
  const period = 30_000;
  for (;;) {
    const now = Date.now();
    const remaining = period - (now % period);
    if (remaining > 3000) return totp.generate({ timestamp: now - period });
    await wait(remaining + 10);
  }
}
