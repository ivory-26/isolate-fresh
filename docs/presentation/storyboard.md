# Isolate | From alert to approved pull request

## Editorial direction

A twelve-minute product walkthrough for platform engineers, SREs and engineering leads. The audience should leave able to trace one incident, locate the evidence and say exactly who authorized the write. Use the recorded SigNoz fixture run as the narrative spine. Its deliverable was a report. This makes for a better story than an invented outage fix: the audience can see exactly how far the evidence goes.

Open on the approval. An engineer sees “Push branch” in the Needs you panel. What would they need to know before clicking? Rewind to the signed delivery, follow the agent through its sandbox and return to that same decision. The final slide answers the opening question in the engineer's own vocabulary.

## Design master

| Element | Specification |
|---|---|
| Canvas | Widescreen 13.333 × 7.5 in. Background Midnight Black #02070A. Safe margins 0.65 in horizontally, 0.50 in vertically. Twelve equal columns with 0.16 in gutters. Align title, caption and main graphic to the same grid. |
| Type | Use static Inter and JetBrains Mono where available for PowerPoint portability. Inter SemiBold 58–64 pt on cover, 38–44 pt for slide titles, 24–27 pt for the main assertion, Inter Regular 20–22 pt for body. JetBrains Mono Medium 15–17 pt for event names, paths and short field values. Captions 15–16 pt. Use sentence case, left alignment, about 1.1× line spacing. Put detailed citations in notes. |
| Surfaces | Canvas for open space, #071016 for a second plane, #0A141B for an actual UI surface. Primary text #EAF2F5, secondary #A8BAC3. Reserve #203541 for subtle separators. Give meaningful boundaries a stronger stroke and verify projection contrast. |
| Signal and decision | Electric Blue #0297DE traces the selected evidence or active step. Cantaloupe Orange #FC734D marks the human decision. Use the words “Review required” and a physical break in the line as well as color. Preserve the screenshot's native status colors. |
| Linework | Adapt the landing illustrations' orthographic front and section views, square line ends and measured spacing. Use 1.25–1.5 pt structural strokes and a 2.25 pt active line. Keep text horizontal. Use native grouped shapes for envelope, boundary and fork. |
| Composition | Alternate wide contextual views with tight detail. On a screenshot slide use a 4-column text margin and 8-column image. On a mechanism slide give the drawing 9 columns and a 3-column annotation. On the decision slide let the envelope fill the frame. Place at most two callouts per crop. |
| Motion | The static PDF carries the whole argument. For a live presentation, one optional on-click reveal changes “Approval requested” to the two possible decisions on slide 10. Use a cut between scenes. |

### Four reusable components

- **Delivery receipt.** A left-aligned field strip derived from the Inbox. Show source, disposition and linked task. On the intake slide, a second, quieter receipt ends at “Deduplicated.” This conveys a meaningful non-run outcome.
- **Evidence line.** A thin blue connector joins a named event to its artifact. Reuse its endpoint position on consecutive slides so a viewer can track the same incident. End the line wherever the record ends.
- **Boundary section.** Two outlined compartments share a wall. Label both sides and put the crossing verb on the wall. Keep the credential symbol visibly on the relay side. Use a second, separate drawing for sandbox execution.
- **Approval envelope.** The landing artwork already has an envelope, hash strip, orange latch, reviewer and decision fork. Enlarge the latch on slide 10. This is the deck's signature image. Use the same envelope, closed and smaller, on the cover.

## Storyboard

| # / time | Slide title | Composition and presenter beat |
|---|---|---|
| 1 / 0:30 | **Would you approve this push?** | Put the Isolate wordmark and question on the left. On the right, crop the real “Push branch” row from dashboard-approvals.png and attach the small envelope. Subtitle “From a signed incident to a reviewed repository change.” Tell the audience this is a product preview. Return to the question on slide 10. |
| 2 / 0:45 | **What does the on-call engineer need to know?** | Use the Home screenshot as a wide, slightly inset surface. Magnify “Running now” and “Needs you” into two readable crops. Use the actual dashboard wording. Explain that one area tracks the worker and the other asks a person to act. The preview workspace and the historical case are separate. |
| 3 / 0:55 | **Connect the repository and its signal source** | Lay out the four real onboarding steps along a single baseline: install the GitHub App and select a repository, register a relay, pair a source, set trigger and autonomy rules. Distinguish the GitHub installation from the locally held vendor credential. Mention the manual Delegate entry point in notes. |
| 4 / 1:00 | **Which deliveries become tasks?** | Feed a signed delivery into verification, normalization and subscription policy. Draw one branch to an Inbox receipt and one to a durable task. Show deduplication as a concrete reason a second delivery can stop. Introduce the historical SigNoz alert-rule case. Use a conceptual flow, without invented timestamps or record IDs. |
| 5 / 1:00 | **The credential stays with the relay** | Use the device-boundary section view. On the customer side put the relay, local encrypted store and vendor read. On the control-plane side put the queued typed call and bounded result. Label outbound polling direction separately from result direction. In notes explain how a failed or limited read can appear on the timeline. |
| 6 / 1:05 | **Who does the work after the browser returns?** | Three horizontal lanes: browser and web service, Neon and worker, execution providers. Label arrows “submit”, “claim and heartbeat”, “invoke tools” and “record events”. Place the customer relay to one side. Explain that the queue survives a web request and that provider selection belongs to the worker. |
| 7 / 1:00 | **Inside one disposable workspace** | Use sandbox-boundary.tsx as the drawing reference. Follow the repository workspace through policy-gated reads, edits and an artifact. Show scope, time and output limits along the perimeter. In notes cover bounded attempts, usage records and cleanup on exit. Keep the runtime adapter and the sandbox distinct. |
| 8 / 0:55 | **Follow the run down to one tool call** | Crop dashboard-active-runs.png to a readable row, then expand into an editable execution-map diagram labeled “Conceptual view”. Arrange task → attempt → agent turn → tool call or artifact. Put retry lineage in a separate branch only if supported by the cited example. Explain how an engineer moves from status to evidence. |
| 9 / 0:55 | **What did validation actually check?** | Use two horizontal checks: changed files against allowed ownership, then the configured repository command. Highlight the historical report-only case: its prose diff produced a recorded “skipped” command outcome. Distinguish that outcome from a passing test suite. |
| 10 / 1:15 | **Approve this exact action** | Make the envelope, hash strip and orange latch the focus. Use a nearby crop of “Writes to a remote branch”. Show requested action, target and payload binding as editable labels. Separate push authorization from pull-request creation. Walk through what changes for the reviewer if the proposed payload changes. |
| 11 / 1:00 | **What reached GitHub?** | One evidence plate for the recorded SigNoz fixture run. Lead with “PR #8” and the subtitle “A report backed by an alert-rule read.” Supporting details: one alert_rule item and a recorded documentation-only validation skip. Use a short secondary line about the later Datadog single monitor read and Honeycomb query-permission limit. Label each observation with its source/date in notes. |
| 12 / 0:55 | **The stack behind the run** | Set three big verbs down the left: “Coordinate”, “Execute”, “Connect”. Align each to its owner and technology. Coordinate: TanStack Start/Router/Query, React, Neon PostgreSQL and auth. Execute: Bun/TypeScript worker, Mastra/tool contracts, sandbox adapter and Modal. Connect: GitHub App, integrations package and outbound device daemon. Put Zod, Biome, Bun test and the provider modes in notes or appendix. |
| 13 / 0:45 | **Now review the push** | Return to the cover composition, this time with three aligned pieces of evidence beside the latch: “Alert-rule evidence”, “Report diff”, “Validation outcome”. End with the question “Does this evidence justify this change?” Close on the person's decision. Use the real PR outcome only on slide 11. |

### Two backup slides for technical questions

1. **Repository and runtime map.** Group apps/web, apps/worker and apps/device-daemon by deployment boundary. Beneath them, map packages/shared to contracts, db to storage/queue, workflow-schema to pinned workflow compilation, mastra to runtimes and tools, sandbox to isolated command/workspace policy, and integrations to GitHub and bridge adapters. Explain that the branch supports none, meta, baseten, openai, codex and custom inference selections. Distinguish the OpenAI Responses/Chat Completions transport from the T3 Code-style Codex app-server adapter. The custom adapter is operator-registered.
2. **How much has been verified?** Three rows with columns for scope, observed result and limit. Use dated offline acceptance from wave 28 (7/7), the SigNoz fixture PR, and the Datadog single monitor read. Explain that vendor access varies by permission. In notes list the ten catalog connectors and identify Uptime Kuma separately as an operator bridge for eligible DOWN transitions. Keep skipped live checks visible if quoting suite totals.

## Source and asset map

| Decision or slide | Repository source |
|---|---|
| Target user, engineering workflow, package boundaries | PRODUCT.md, README.md, ARCHITECTURE.md, project/TASKS.md |
| Actual theme and visual vocabulary | apps/web/src/styles.css, project/design.md, apps/web/src/features/landing/components/illustrations/ |
| Cover, workspace and approval crops | apps/web/public/images/dashboard-overview.png, dashboard-active-runs.png and dashboard-approvals.png in the same directory |
| Onboarding, triggers and operational limits | docs/USER-SETUP.md, docs/connector-onboarding.md, docs/KNOWN-LIMITS.md |
| Worker, inference selection and execution | apps/worker/src/runtime-composition.ts, apps/worker/src/runtime-factory.ts, packages/mastra/src/agents/, docs/byo-inference.md |
| Historical case and acceptance claims | docs/connectors/live-verification.md and the dated entries in project/STATUS.md |
| Trigger-only extension | packages/integrations/src/uptime-kuma/bridge.ts and docs/connectors/uptime-kuma.md |

Baseline inspected: 8fd803a1ccf55f623a6cb54619d5f90668660ddd. The landing page's illustrative timings and the preview screenshots are design references. Use the dated verification records for measured claims.
