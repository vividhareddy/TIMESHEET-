// Running `vitest` from this root directory (instead of `backend/`) has no config here to scope it,
// so it falls back to its own default include glob — which also matches *.test.mjs and *.test.cjs,
// picking up backend's Node-test-runner files (backend/tests/*.test.mjs, run via `npm run test:node`
// from backend/) and the unrelated lms/ sub-project's own tests (lms/frontend/tests/*.test.cjs, run
// via `npm test` from lms/). This mirrors backend/vitest.config.mjs's scoping so that invoking vitest
// from the repo root is just as safe as invoking it from backend/.
export default {
  test: {
    include: ['backend/tests/**/*.test.ts'],
  },
};
