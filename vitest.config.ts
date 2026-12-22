import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

/** The longest files start first, so that none of them is left to run alone at the end. */
const longest = ['dev-scenarios', 'dev-environment', 'runner-cli', 'configured-loop'];
class LongestFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const rank = ({ moduleId }: TestSpecification) => {
      const index = longest.findIndex((name) => moduleId.endsWith(`/${name}.test.ts`));
      return index < 0 ? longest.length : index;
    };
    return (await super.sort(files)).sort((a, b) => rank(a) - rank(b));
  }
}

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Files run at once: each has its own database, ports, and directories. Tests within a file run in order.
    maxWorkers: 4,
    minWorkers: 1,
    // These only stop a test that hangs. A test about time sets its own limits.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    expect: { poll: { timeout: 60_000 } },
    reporters: ['default'],
    sequence: { sequencer: LongestFirst },
  },
});
