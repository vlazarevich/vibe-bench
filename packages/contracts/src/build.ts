import { z } from 'zod';

/** `MAJOR.MINOR.PATCH`, with an optional prerelease suffix. */
export const ReleaseVersion = z
  .string()
  .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/);
/** What a running dashboard was built from. `-modified` marks a build with uncommitted changes. */
export const BuildInfo = z
  .object({
    version: ReleaseVersion,
    commit: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})(?:-modified)?$/)
      .nullable(),
  })
  .strict();
export type BuildInfo = z.infer<typeof BuildInfo>;
