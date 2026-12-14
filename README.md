# oxlint-no-select-max-then-insert

Oxlint plugin that flags reading `SELECT MAX(col) + 1` in one SQL query and binding the result into a separate `INSERT` on the same table and column.

## The Problem

Allocating the next sequence number, revision, or sort position by running `SELECT COALESCE(MAX(seq), 0) + 1` in one query and then passing that value into a subsequent `INSERT` statement is a classic **check-then-act (TOCTOU) race condition**.

When two concurrent requests or workers execute against SQLite / Cloudflare D1:

- **Duplicate sequence numbers**: both readers observe the same `MAX(seq)` (for example, `5`) before either insert commits, so both attempt to insert `6`.
- **Spurious `UNIQUE` constraint failures**: if `(group_id, seq)` has a unique index, one of the concurrent writers crashes with a constraint violation instead of cleanly allocating the next slot.
- **Silent ordering corruption**: without a unique constraint, two distinct records permanently share the same sequence number, breaking cursor pagination, revision histories, and tie-breaking logic.

## Problematic Code

### Reading `COALESCE(MAX(col), 0) + 1` via `.first()` and binding into `INSERT`

```ts
export async function appendRecord(db: D1Database, groupId: string) {
  const row = await db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM records WHERE group_id = ?')
    .bind(groupId)
    .first<{ next_seq: number }>();

  // Two concurrent writers can read the same `next_seq` before either inserts.
  await db
    .prepare('INSERT INTO records (group_id, seq) VALUES (?, ?)')
    .bind(groupId, row?.next_seq ?? 1)
    .run();
}
```

### Reading a scalar column with `.first('col')`

```ts
export async function enqueueTask(db: D1Database) {
  const next = await db
    .prepare('SELECT MAX(sequence) + 1 AS next FROM tasks')
    .first<number>('next');

  await db
    .prepare("INSERT INTO tasks (kind, sequence, status) VALUES ('sync', ?, 0)")
    .bind(next)
    .run();
}
```

The rule recognizes `MAX(col) + 1`, `COALESCE(MAX(col), 0) + 1`, and `IFNULL(MAX(col), 0) + 1` (with or without `AS` and `WHERE`), follows `const` aliases for SQL strings, database handles, and rows, and verifies that the allocated value is bound to the same column of the same table on the same database.

## Safe Alternatives

### Compute `MAX(col) + 1` atomically inside the `INSERT` statement

```ts
export async function appendRecord(db: D1Database, groupId: string) {
  await db
    .prepare(
      'INSERT INTO records (group_id, seq) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM records WHERE group_id = ?))',
    )
    .bind(groupId, groupId)
    .run();
}
```

### Use a database-generated key (`INTEGER PRIMARY KEY`)

```ts
// Schema: CREATE TABLE tasks (sequence INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, status INTEGER NOT NULL);
export async function enqueueTask(db: D1Database) {
  await db
    .prepare("INSERT INTO tasks (kind, status) VALUES ('sync', 0)")
    .run();
}
```

### Use an atomic counter table with `RETURNING`

```ts
export async function nextSequence(db: D1Database, groupId: string) {
  const row = await db
    .prepare(
      'INSERT INTO group_counters (group_id, seq) VALUES (?, 1) ON CONFLICT(group_id) DO UPDATE SET seq = seq + 1 RETURNING seq',
    )
    .bind(groupId)
    .first<{ seq: number }>();

  await db
    .prepare('INSERT INTO records (group_id, seq) VALUES (?, ?)')
    .bind(groupId, row!.seq)
    .run();
}
```

## Usage

Install the plugin alongside Oxlint:

```sh
npm install -D oxlint oxlint-no-select-max-then-insert
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-select-max-then-insert"],
  "rules": {
    "oxlint-no-select-max-then-insert/no-select-max-then-insert": "error"
  }
}
```

### Programmatic usage

```js
import { rule } from 'oxlint-no-select-max-then-insert';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-select-max-then-insert': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
