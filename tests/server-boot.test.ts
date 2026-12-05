import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// Boots the built bundle (the npm bin AND the .mcpb entry) over stdio from a
// directory with no node_modules and lists its tools. CI builds before it
// tests; locally the suite skips until `npm run build` has run.
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 15,
  mustInclude: ['opentable_healthcheck', 'opentable_list_reservations'],
  bin: 'dist/bundle.js',
  bundle: 'dist/bundle.js',
  build: 'skip-if-missing',
});
