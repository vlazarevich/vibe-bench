import { z } from 'zod';
import { WORK_PROTOCOL } from './work.ts';

/** Sent by the runner with every request, so that a mismatch is found before anything else is read. */
export const PROTOCOL_HEADER = 'x-vibe-protocol';
export const UpgradeInstructions = z.object({ error: z.string().regex(/^[\x20-\x7e]{1,1000}$/) });
const guide = 'https://github.com/vlazarevich/vibe-bench/blob/main/docs/deployment.md#upgrade';

/** Tells the operator which side to replace. `runner` is null when the runner's protocol is unreadable. */
export function protocolMismatch(runner: number | null, dashboardVersion?: string) {
  const dashboard = dashboardVersion ? `dashboard version ${dashboardVersion}` : 'this dashboard';
  const versions = `The runner uses worker protocol ${runner ?? 'unknown'}, and ${dashboard} uses protocol ${WORK_PROTOCOL}.`;
  const action =
    runner !== null && runner > WORK_PROTOCOL
      ? "Update the dashboard to the runner's release"
      : "Update vibe-runner to the dashboard's release";
  return `${action}, then start the runner again. ${versions} See ${guide}`;
}
