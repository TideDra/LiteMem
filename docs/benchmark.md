# What changed with memory enabled?

On December 17, 2026, we ran six [MemoryBench](../bench/memorybench/NOTICE.md) suites twice in DSH, once per configuration. **LiteMem passed 35 of 36 tasks, compared with 32 of 36 without memory.** All three extra passes came from the same suite. The sum of per-task agent time rose by 10.1%.

This is a historical result from development, before the alpha release. It does not measure the current build or isolate the effect of the Watcher.

| Suite | Without memory | With LiteMem |
| --- | ---: | ---: |
| toggl-cli | 3/6 | 6/6 |
| react-tooltip | 6/6 | 6/6 |
| downshift | 6/6 | 6/6 |
| react-datepicker | 6/7 | 6/7 |
| react-hook-form | 8/8 | 8/8 |
| yet-another-react-lightbox | 3/3 | 3/3 |
| **All tasks** | **32/36** | **35/36** |

The three additional passes involved billing rules introduced earlier in a sequence. For instance, a weekly billing command needed to round durations up to the next 15 minutes. Both configurations failed the same date parsing check on `react-datepicker/pr-6172`. Across the five frontend suites, both passed 29 of 30 tasks.

## Cost and limitations

| Measurement | Without memory | With LiteMem |
| --- | ---: | ---: |
| Summed agent time | 6,019.9 s | 6,624.9 s |
| Main agent uncached input tokens | 3,459,145 | 3,405,145 |
| Main agent cached input tokens | 38,269,524 | 36,345,326 |
| Main agent output tokens | 575,962 | 574,391 |

- These counts **exclude sidecar calls**. The telemetry proxy captured only part of the sidecar traffic. Total tokens and end-to-end cost could not be established. Three memory search requests also returned HTTP 502.
- Each suite used an isolated workspace and DSH profile. The LiteMem arm started with a fresh database per suite and kept it between tasks in the suite. The runner flagged no structural contamination in 72 task runs. Summed times exclude workspace preparation and verification, and can overlap across parallel suites.
- The recorded model route was `gemini-4-hydrogen` in both arms, with Parallel Shadow and `text-embedding-3-small` for LiteMem. The quickstart uses a different embedding model.
- On 35 tasks with executable checks, the scores were 32/35 and 34/35. The remaining task, `04-billing-doc`, used a local `gpt-6.1-sol` judge and changed from fail to pass. A baseline archive collision required rerunning the toggl-cli suite. Both attempts scored 3/6. We include only the second attempt.
- We have one retained observation per task and configuration. The results do not establish a general improvement across models or workloads.

## Check the figures

The [per-task measurements](benchmark.csv) omit conversation text, session identifiers, and machine paths. Run this from the repository root to recalculate the totals.

```sh
awk -F, 'NR>1 {n[$3]++; p[$3]+=($4=="true"); for(i=5;i<=8;i++) v[$3,i]+=$i}
END {for(a in n) print a, p[a] "/" n[a], v[a,5]/1000 "s", v[a,6], v[a,7], v[a,8]}' docs/benchmark.csv
```

The [runner](../bench/memorybench/run.ts) and [pass criteria](../bench/memorybench/contamination-audit.ts) describe the evaluation protocol. Repeating the full experiment requires external models, test repositories, and language toolchains. The local model routes may be unavailable elsewhere.
