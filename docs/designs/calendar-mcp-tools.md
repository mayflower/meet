# ADR: Calendar and Previous-Meeting Context MCP Tools

- **Status:** Implemented (2026-12-01)
- **Scope:** [mcp_server.py](../../services/meeting/src/wortlaut/mcp_server.py), [mcp_tools.py](../../services/meeting/src/wortlaut/mcp_tools.py), [domain.py](../../services/meeting/src/wortlaut/domain.py), [calendar_oauth.py](../../services/meeting/src/wortlaut/calendar_oauth.py)

## Decision

Expose three calendar-aware tools on `/mcp` backed directly by the existing OAuth 2.0 calendar tables (`CalendarConnection`, `CalendarSyncedEvent`, `CalendarSeriesRule`, `Recording`) without adding new tables, sync loops, or scopes:

- `list_calendar_events` (`mcp:read`): lists the authenticated user's synced Google Calendar / Microsoft 365 events in a bounded time window (`since`, `until`), including auto-record/skip status, recurring series ID, and linked `recording_id`.
- `toggle_calendar_event_recording` (`mcp:write`): enables or disables automatic bot participation for a single synced event or recurring series (`scope="single" | "series"`), reusing `toggle_synced_event()` reconciliation and capacity checks.
- `get_previous_meeting_context` (`mcp:read`): returns the summary, decisions, and action items from the latest completed accessible occurrence of the same recurring series (`get_previous_series_context()`).

## Security & Isolation Invariants

- **Strict per-user ownership:** Calendar tools always scope queries to the authenticated user (never cross-tenant, even for OIDC admins). Prior recordings returned by `get_previous_meeting_context` additionally enforce `can_access_recording()`.
- **Least agency:** `toggle_calendar_event_recording` requires `mcp:write`, passes through `_MCP_WRITE_RATE_LIMITER`, and logs a newline-sanitized `mcp.tool.write` audit record.
- **Prompt-injection framing:** All untrusted calendar titles, descriptions, summaries, and action items are wrapped in `<untrusted_meeting_data>` envelopes.
- **No external provider mutation:** Tools never create, modify, or delete events in Google Calendar or Microsoft 365; linking/disconnecting calendars remains in the Web-UI.
