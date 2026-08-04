# Architecture

The application layer owns commands and queries. It calls the deterministic
engine and persistence ports. Fastify, CLI, and React do not contain
parliamentary rules. SQLite stores every committed procedural step and remains
the only resume source. Exports only read committed SQLite records.

The engine treats tool calls as actions. It validates every complete batch
before it accepts an action. Provider requests occur outside transactions.
Parallel windows use `Promise.all`, then commit their ordered results as one
observer step.

`run_seed:purpose:step_seq` feeds SHA-256 and xoshiro128** for every
procedural draw. The store retains the seed material and result in the trace.
