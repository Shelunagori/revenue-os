# ADR-0011: Render free-tier cold starts, handled in the UX

- Status: Accepted (fixed decision)

## Context

The Render free tier sleeps after about 15 minutes idle. The first request then takes 30-60 s. Reviewers will hit a sleeping API.

## Decision

- API exposes `GET /health` (DB check, version, uptime; 503 when the DB is down).
- Web mounts `WakeUpPopup` in the root layout (every page). It calls `/api/health`. If there is no healthy answer within 2 s (or the check fails, or any API call returns 502/503 or a network error, signalled via an `api:unavailable` window event), it shows "Server is waking up, few seconds..." and polls every 2 s. It closes automatically once healthy.
- README documents the behavior and an optional free UptimeRobot 5-min ping to keep it warm during review windows.

## Consequences

An honest UX instead of a hung spinner. The keep-alive ping uses Render free hours, which is fine for one service.
