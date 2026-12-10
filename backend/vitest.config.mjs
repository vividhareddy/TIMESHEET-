// Vitest runs the TypeScript unit tests. The *.test.mjs files use Node's built-in runner
// (node:test + mock.module) against the compiled dist/ output — run those with `npm run test:node`.
export default {
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // List every file in the table, including those at 100% (the text reporter hides them by default).
      reporter: [['text', { skipFull: false }], 'html'],
    },
  },
};
