# Notifications

The desktop monitors readable sessions while it runs. Configure each rule as
**Off**, **Feed**, or **Feed + OS**. Severity describes the finding. Delivery
follows the rule setting. Subagent OS notifications have a separate global
setting. **Send test notification** checks the current OS delivery path.

| Setting | Trigger |
|---|---|
| Context pressure | The prompt crosses a configured share of its recorded window. |
| Prompt spike | Prompt tokens increase by the configured amount. |
| Context dominance | A context item reaches the token or share threshold for the first time in a session. |
| Tool-error streak | The same tool and target fail repeatedly. |
| Compaction | The agent reports a compaction. |
| Secret exposure | A potential credential enters model context. |
| Format drift | The parser encounters an unsupported record shape. |
| Context waste | Repeated content or a highly compressible item crosses the threshold. |
| Hidden-context change | The unlogged remainder changes between turns. |
| Instruction drift | A recorded instruction artifact's signature changes. |
| Cost budget | Recorded or projected usage costs cross the budget. |

Instruction alerts use recorded labels and lengths for base instructions,
repository memory and skills. Use the [instruction-file comparison](guide.md#comparing-recorded-instruction-files)
for bodies. New profiles deliver instruction alerts to the feed by default.
Secret findings carry no matched value or text offset.

## Delivery and navigation

The feed shows whether OS delivery was requested, accepted by the OS or
failed. OS acceptance cannot confirm a visible banner. Windows checks for a
registered app identity before submitting a toast. Linux requires a desktop
notification service, and macOS requires a bundled app identity.

Select a finding to open its session. Findings with a line or turn open and
highlight the corresponding Conversation record. Findings without a location
open the session overview. New Windows toasts can restore or launch the
installed app and follow the same route. The Windows installer registers the
protocol. Portable and development builds do not register it. Expired
findings open the feed with an explanation. Use the in-app feed for navigation
on Linux and macOS.

## History and catch-up

History lives in `notifications/state.json` under the archive root. Changes
to rules affect future findings. When the app reopens, eligible findings from
saved activity are marked as catch-up. Follow live refreshes sessions even
when alert rules are off.
