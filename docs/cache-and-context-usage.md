# Cache and context usage

Context size includes fresh input, cache reads and cache writes. A cache read
reduces the applicable API token price; it still occupies model context.
Overview shows the session peak, and Context shows the selected turn's used
tokens, recorded window and percentage. A missing window stays unknown; a
published maximum for a model is not proof of a session's configured limit.

Spend shows recorded fresh input, cache reads, cache writes and cache read share
independently of whether prices are available. Unknown buckets are shown as
not reported. The share is reads / (fresh input + reads + writes), calculated
only for turns with complete input splits; coverage is shown alongside it.
These are token shares, not cache lookup hit/miss counts. Fresh input can be
new or uncacheable content, and a write does not identify a cache lookup miss.

Codex reports total input. ContextTrace subtracts recorded
`cached_input_tokens` and `cache_write_input_tokens` to derive fresh input
while preserving the total. A missing write count stays unreported in the
cache display. For spend and read share, absent Codex writes contribute zero
under the legacy contract. Absent reads or inconsistent splits leave the turn
unpriced and outside the read-share calculation.

Claude reports fresh input, cache reads and cache creation separately. For
multi-iteration messages, reconstruction retains the largest request's input
to describe its context. Those samples are labelled and excluded from spend:
they cannot establish billable input across every call. All-zero placeholders
do not establish measured context or a cache-read share.

## Automatic pricing and forecasts

ContextTrace matches recorded model IDs to LiteLLM's public price catalog.
Timed requests use the catalog revision recorded at or before the request.
Untimed requests use current rates with a warning. Forecasts price average
recorded usage at current rates for the requested number of additional turns.
Results retain the pricing source and revision. Revision timestamps describe
catalog history and can differ from vendor effective dates.

Catalog snapshots are cached in `pricing/` under the archive root. Cached
revisions work offline. Missing history, prices or required usage leave
turns unpriced and disable the forecast. Input and output scenario caps do
not fill missing usage. Price lookups fetch public catalog data without
uploading session content or model names. Estimates cover standard text-token
API list prices. Subscription charges, negotiated rates, and tool and media fees
are outside their scope.

For Claude, ContextTrace uses the [reported cache durations](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
when the five-minute and one-hour counts add up to the total writes.
If the split is incomplete or inconsistent, the estimate uses the default rate
and warns that it may understate the cost. A known one-hour write with no
matching catalog rate leaves the turn unpriced. Explicit flat-rate contracts
still apply to all writes unless they specify `cache_write_1h_per_million`.

## Local contract rates

Run `ct cost <session-id> --pricing pricing.json --forecast-turns 20` to price
matching model prefixes from a local contract. Unmatched models still use
automatic pricing. Rates are integer microdollars per million tokens.

```json
{
  "version": "example-contract",
  "source": "local provider agreement",
  "rates": [
    {
      "model_prefix": "claude-sonnet-4",
      "rate": {
        "input_per_million": 3000000,
        "cache_read_per_million": 300000,
        "cache_write_per_million": 3750000,
        "output_per_million": 15000000
      }
    }
  ]
}
```
