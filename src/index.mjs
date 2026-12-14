import { propertyName, stringValue } from './ast.mjs';
import { mayEscapeLetter, origin, sameSlot } from './value-origin.mjs';

function prepared(source, input) {
  const call = origin(source, input);
  if (call?.type !== 'CallExpression' || propertyName(call.callee) !== 'prepare') {
    return;
  }
  const sql = stringValue(origin(source, call.arguments[0]));
  if (sql) {
    return { db: origin(source, call.callee.object), sql };
  }
}

// Restrict the proof to one static aggregate, an awaited D1 read, and a
// positional binding to the same column of the same table and database.
const allocation =
  /^\s*SELECT\s+(?:(?:COALESCE|IFNULL)\s*\(\s*MAX\s*\(\s*(\w+)\s*\)\s*,\s*0\s*\)|MAX\s*\(\s*(\w+)\s*\))\s*\+\s*1\s+(?:AS\s+)?(\w+)\s+FROM\s+(\w+)(?:\s+WHERE\s+[^;]+)?\s*;?\s*$/iu;
const insert =
  /^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(\w+)\s*\(([\w,\s]+)\)\s*VALUES\s*\(([^()]*)\)/iu;

function splitAllocation(source, value, target, table, column) {
  let result = origin(source, value);
  if (result?.type === 'LogicalExpression' && result.operator === '??') {
    result = origin(source, result.left);
  }
  const key = result?.type === 'MemberExpression' ? propertyName(result) : undefined;
  const row = key === undefined ? result : origin(source, result.object);
  const first = row?.type === 'AwaitExpression' && origin(source, row.argument);
  if (first?.type !== 'CallExpression' || propertyName(first.callee) !== 'first') {
    return false;
  }
  const query = origin(source, first.callee.object);
  const read = prepared(
    source,
    query.type === 'CallExpression' && propertyName(query.callee) === 'bind'
      ? query.callee.object
      : query,
  );
  if (!read || !sameSlot(source, read.db, target.db)) {
    return false;
  }
  const parts = allocation.exec(read.sql);
  const selected = stringValue(origin(source, first.arguments[0]));
  return (
    parts &&
    parts[4].toLowerCase() === table &&
    (parts[1] ?? parts[2]).toLowerCase() === column &&
    (key === undefined ? selected : !first.arguments.length && key) === parts[3]
  );
}

export const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow reading SELECT MAX(col) + 1 in one SQL query and binding it into a separate INSERT on the same table and column.',
    },
  },
  create({ sourceCode, report }) {
    const { text } = sourceCode;
    if (
      !text.includes('await') ||
      (!mayEscapeLetter(text) &&
        !(text.includes('prepare') && text.includes('first') && /max\s*\(/iu.test(text)))
    ) {
      return {};
    }
    return {
      CallExpression(node) {
        if (propertyName(node.callee) !== 'bind') {
          return;
        }
        const target = prepared(sourceCode, node.callee.object);
        const parts = target && insert.exec(target.sql);
        if (!parts || node.arguments.some((arg) => arg.type === 'SpreadElement')) {
          return;
        }
        const names = parts[2].toLowerCase().split(',');
        const values = parts[3].split(',').map((value) => value.trim());
        // Only anonymous placeholders consume arguments. Skip SQL expressions
        // and compound literals whose parameter positions are uncertain.
        if (
          values.length !== names.length ||
          !values.every((value) => /^(?:\?|null|true|false|-?\d+|'(?:[^']|'')*')$/iu.test(value))
        ) {
          return;
        }
        const columns = names.filter((_, i) => values[i] === '?').map((name) => name.trim());
        if (columns.length !== node.arguments.length) {
          return;
        }
        const table = parts[1].toLowerCase();
        node.arguments.forEach((arg, i) => {
          if (splitAllocation(sourceCode, arg, target, table, columns[i])) {
            report({
              node: arg,
              message:
                'Concurrent writers can allocate the same MAX + 1. Compute it inside the INSERT or use a database-generated key.',
            });
          }
        });
      },
    };
  },
};

export default {
  meta: { name: 'oxlint-no-select-max-then-insert' },
  rules: {
    'no-select-max-then-insert': rule,
  },
};
