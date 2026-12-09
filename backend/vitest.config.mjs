// Vitest runs the TypeScript unit tests. The *.test.mjs files use Node's built-in runner
// (node:test + mock.module) against the compiled dist/ output — run those with `npm run test:node`.
export default {
  test: {
    include: ['tests/**/*.test.ts'],
  },
};
