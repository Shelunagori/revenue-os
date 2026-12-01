# ADR-0013: Testing strategy

- Status: Accepted

- **Tests first** for every behavior.
- **API:** Vitest + `fastify.inject` against a **real Postgres** (docker-compose locally, service container in CI). Global setup creates a fresh test DB, bootstraps `app_user` and runs migrations. RLS is tested by connecting as `app_user` directly. No DB mocks: mocks would hide exactly the bugs RLS is there to catch.
- **Coverage:** API threshold 80% (lines, branches, functions, statements), enforced in CI. Web: no threshold yet.
- **Web:** Vitest + Testing Library + jsdom, with fake timers for the wake-up popup.
- **Later phases:** k6 load tests incl. a concurrent wallet race test (Phase 7).
