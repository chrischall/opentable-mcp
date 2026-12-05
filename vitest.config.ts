import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// defineFleetConfig keeps vitest's default excludes plus `.claude/**` (Claude
// Code agent worktrees, full copies of the repo), `node_modules` and `dist`.
export default defineFleetConfig({
  test: {
    coverage: { provider: 'v8', reporter: ['text', 'html'] },
  },
});
