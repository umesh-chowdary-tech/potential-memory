# Benchmark: throughput, latency and where it stops scaling

`npm run bench` (about 75 s) runs five scenarios, each on its own throwaway database in the OS temp folder, so `data/` is never touched. It isn't part of `npm test`, because the numbers depend on the machine, the disk and whatever else is running. Run it on your own machine before quoting numbers. `npm run bench -- reads` runs one scenario.

Recorded on 2026-12-20 on Linux with 4 vCPUs, Node 22.23.5 and SQLite 3.54.1 (WAL, `synchronous=FULL`). The load generator shares those 4 vCPUs. This sandbox's disk is mounted without write barriers, so each commit's flush is cheap, and a laptop SSD will give lower write numbers. What carries over is the shape: where adding load stops helping.

## Summary
| Question | Measured answer |
|---|---|
| How fast is one server process? | About 2,900 writes a second, each under 1 ms at p99. |
| What does a call cost over MCP? | Over stdio, about 0.5 ms for a read and 1.1 ms for a create or an approval (p50, end to end). A model takes seconds to produce each tool call, so the server is never the slow part of an agent loop. |
| Do more processes write faster? | No. From 1 to 16 processes, the total stays around 1,200 to 2,400 approvals a second, because SQLite has one write lock for the whole file. Giving each process its own fund doesn't help either. |
| Where does it break? | Waiting time, not correctness. SQLite's lock isn't a queue: a blocked writer sleeps and retries, so an unlucky call can wait until the 5 s `busy_timeout`. With 8 processes the slowest approval took about 4 s. With 16, 9 of 16,000 approvals ran out of time and returned `BUSY`, which means nothing changed and the call is safe to retry. The fund totals matched the approved requests after every run. |
| How far does HTTP mode go? | One Node process handles about 450 to 700 calls a second, then it is CPU-bound at one full core. Beyond that, more clients only add waiting: p50 is about 2 ms with 1 client and 72 to 83 ms with 50. Building a fresh MCP server for each request (stateless mode) accounts for about 0.3 ms of each call. |
| Does it slow down with a lot of data? | It did, before two indexes. At 100,000 requests, `list_requests` sorted every request on each call (71 ms) and the funding summary visited every pending row (11 ms). With an index on (nonprofit, created_at) and a covering index on (fund, status, amount), they take 0.3 ms and 4.5 ms. |

## What this means
- **At the brief's scale it's not a concern.** Staff act at human speed, so even a busy team makes a few writes a minute, and one process handles thousands a second.
- **The real limit is where the data lives, not speed.** A SQLite file sits on one machine. Stdio servers on different staff laptops can't share it, and neither can HTTP instances on different machines.
- **The path to production scale** (see SPEC section 9): one hosted HTTP service behind OAuth, using Postgres. Keep the same guarded `UPDATE`; Postgres locks only the fund's row, so approvals on different funds run in parallel. Add a connection pool, and run several stateless instances behind a load balancer.
- **Results that reach the model need limits too.** `list_requests` returns at most 200 rows and has no cursor, so older requests can't be paged to. 200 rows are about 78 KB of JSON, roughly 20,000 tokens. *Next:* a cursor, and slimmer rows (ids, status and amounts).

## Recorded run
```text
Node v22.23.5 on linux/x64. Latencies are per call.

writes: one process, 2000 requests each created, approved and paid (every write is its own transaction)
  all writes (3 per request)                       2,906/s   p50   0.28 ms   p99   0.97 ms   max     34 ms
  create                                           2,824/s   p50   0.25 ms   p99   0.98 ms   max     34 ms
  approve                                          2,879/s   p50   0.29 ms   p99   0.96 ms   max     30 ms
  pay                                              3,036/s   p50   0.28 ms   p99   0.97 ms   max   4.51 ms

contention: N processes approve 1000 requests each, all released at the same moment
  1 process, one shared fund                       1,651/s   p50   0.51 ms   p99   1.21 ms   max     49 ms
  2 processes, one shared fund                     2,409/s   p50   0.33 ms   p99   1.17 ms   max    432 ms
  4 processes, one shared fund                     1,851/s   p50   0.41 ms   p99   1.23 ms   max   1734 ms
  8 processes, one shared fund                     1,775/s   p50   0.42 ms   p99   1.40 ms   max   3936 ms
  16 processes, one shared fund                    1,229/s   p50   0.71 ms   p99   1.91 ms   max   4937 ms   errors {"BUSY":9}
  8 processes, own fund each                       1,297/s   p50   0.64 ms   p99   1.76 ms   max   5012 ms

mcp: one stdio client, 500 sequential calls per tool (includes JSON-RPC, schema validation, the pipe)
  get_funding_summary                              1,769/s   p50   0.52 ms   p99   1.10 ms   max   4.91 ms
  create_assistance_request                          825/s   p50   1.11 ms   p99   2.51 ms   max   8.26 ms
  approve_request                                    862/s   p50   1.13 ms   p99   2.46 ms   max   8.72 ms

http: concurrent clients for 4 s per row; the server is one Node process (stateless, one MCP server per request)
  read (get_funding_summary), 1 client               490/s   p50   1.68 ms   p99   6.67 ms   max     14 ms   server CPU 97%
  read (get_funding_summary), 10 clients             665/s   p50     13 ms   p99     35 ms   max     57 ms   server CPU 124%
  read (get_funding_summary), 50 clients             697/s   p50     72 ms   p99    151 ms   max    617 ms   server CPU 121%
  write (create_assistance_request), 1 client        445/s   p50   2.08 ms   p99   6.89 ms   max     12 ms   server CPU 90%
  write (create_assistance_request), 10 clients      568/s   p50     14 ms   p99     37 ms   max     47 ms   server CPU 112%
  write (create_assistance_request), 50 clients      572/s   p50     83 ms   p99    184 ms   max    734 ms   server CPU 109%

reads: one nonprofit with 100,000 requests (half Pending), 200 calls each
  get_request (by id)                             12,810/s   p50   0.07 ms   p99   0.19 ms   max   0.44 ms
  get_funding_summary                                228/s   p50   4.54 ms   p99   5.28 ms   max   5.37 ms
  list_requests (newest 50)                        2,555/s   p50   0.34 ms   p99   0.70 ms   max   9.49 ms   result 19 KB
  list_requests (Pending, newest 50)               2,737/s   p50   0.33 ms   p99   2.39 ms   max   3.82 ms
  list_requests (newest 200)                         924/s   p50   1.02 ms   p99   3.52 ms   max   5.30 ms   result 78 KB
```

For comparison, the same `reads` scenario before the two indexes were added:
```text
  get_request (by id)                             21,468/s   p50   0.04 ms   p99   0.18 ms   max   0.30 ms
  get_funding_summary                                 94/s   p50     11 ms   p99     12 ms   max     12 ms
  list_requests (newest 50)                           14/s   p50     71 ms   p99    100 ms   max    101 ms   result 19 KB
  list_requests (Pending, newest 50)                  26/s   p50     37 ms   p99     49 ms   max     49 ms
  list_requests (newest 200)                           9/s   p50    106 ms   p99    180 ms   max    188 ms   result 78 KB
```
Before the `BUSY` error code was added, the 16-process row ended with `errors {"ERR_SQLITE_ERROR":31}`, which callers saw as `INTERNAL`. Contention numbers vary from run to run. Across three runs, total throughput stayed flat each time, and the slowest wait grew with the number of processes, up to the 5 s limit.
