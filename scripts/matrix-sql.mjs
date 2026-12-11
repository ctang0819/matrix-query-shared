// Tokenize SQL before checking statements or limits: literals and quoted identifiers
// must not be mistaken for SQL keywords. This is intentionally a restricted grammar.
function fail(message) { const error = new Error(message); error.code = 'INVALID_SQL'; throw error; }
export function sqlTokens(sql) {
  const tokens = []; let i = 0, depth = 0;
  while (i < sql.length) {
    const start = i, c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (sql.startsWith('/*', i)) {
      if (/^\/\*[!+]/.test(sql.slice(i))) fail('Executable comments and optimizer hints are not supported.');
      const end = sql.indexOf('*/', i + 2); if (end < 0) fail('Unclosed SQL comment.'); i = end + 2; continue;
    }
    if (c === '#' || (sql.startsWith('--', i) && /\s/.test(sql[i + 2] || ' '))) {
      while (i < sql.length && !/[\r\n]/.test(sql[i])) i++; continue;
    }
    if (['\'', '"', '`'].includes(c)) {
      i++; let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === c) { if (sql[i + 1] === c) { i += 2; continue; } i++; closed = true; break; }
        i++;
      }
      if (!closed) fail('Unclosed SQL string or identifier.');
      tokens.push({ text: sql.slice(start, i), kind: c === '`' ? 'identifier' : 'literal', start, end: i, depth }); continue;
    }
    if (c === ')') { depth--; if (depth < 0) fail('Unbalanced parentheses.'); }
    if (/[A-Za-z0-9_$]/.test(c)) { while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i++; }
    else i++;
    tokens.push({ text: sql.slice(start, i), kind: 'code', start, end: i, depth });
    if (c === '(') depth++;
  }
  if (depth !== 0) fail('Unbalanced parentheses.');
  return tokens;
}

export function prepareReadOnlySql(input, requestedLimit = 200, maxLimit = 1000) {
  if (typeof input !== 'string') fail('SQL must be a string.');
  let sql = input.trim(); let tokens = sqlTokens(sql);
  if (tokens.at(-1)?.text === ';') {
    sql = sql.slice(0, tokens.at(-1).start).trimEnd(); tokens = sqlTokens(sql);
  }
  if (!tokens.length || tokens.some(t => t.kind === 'code' && t.text === ';')) fail('Only one nonempty SQL statement is allowed.');
  const first = tokens[0].text.toLowerCase();
  if (!['select', 'show', 'explain', 'desc', 'describe'].includes(first)) fail('Only SELECT, SHOW, EXPLAIN, DESC or DESCRIBE is supported.');
  const blocked = new Set('insert update delete replace merge drop truncate alter create rename grant revoke call exec execute load outfile dumpfile lock unlock set into sleep benchmark get_lock release_lock'.split(' '));
  if (tokens.some(t => t.kind === 'code' && blocked.has(t.text.toLowerCase()))) fail('SQL contains a write, locking, or unsupported operation.');
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) fail('limit must be a positive integer.');
  const cap = Math.min(requestedLimit, maxLimit);
  if (first !== 'select') return { sql, requestedLimit, effectiveLimit: null, bounded: false, limitSource: 'not_select' };
  const top = tokens.filter(t => t.depth === 0);
  const limitIndexes = top.flatMap((t, n) => t.kind === 'code' && t.text.toLowerCase() === 'limit' ? [n] : []);
  if (limitIndexes.length > 1) fail('Multiple outer LIMIT clauses are not supported.');
  if (limitIndexes.length) {
    const clause = top.slice(limitIndexes[0] + 1);
    const n = t => t?.kind === 'code' && /^\d+$/.test(t.text) && Number.isSafeInteger(Number(t.text));
    let count;
    if (clause.length === 1 && n(clause[0])) count = clause[0];
    else if (clause.length === 3 && n(clause[0]) && clause[1].text === ',' && n(clause[2])) count = clause[2];
    else if (clause.length === 3 && n(clause[0]) && clause[1].text.toLowerCase() === 'offset' && n(clause[2])) count = clause[0];
    else fail('LIMIT must use count, offset,count or count OFFSET offset.');
    const effectiveLimit = Math.min(Number(count.text), cap);
    sql = sql.slice(0, count.start) + effectiveLimit + sql.slice(count.end);
    return { sql, requestedLimit, effectiveLimit, bounded: true, limitSource: effectiveLimit < Number(count.text) ? 'clamped' : 'sql' };
  }
  // Append before trailing comments, including -- comments without a final newline.
  const end = tokens.at(-1).end;
  sql = sql.slice(0, end) + ` LIMIT ${cap}` + sql.slice(end);
  return { sql, requestedLimit, effectiveLimit: cap, bounded: true, limitSource: 'tool' };
}

export function sqlCoverage(rows, query) {
  const limitReached = query.effectiveLimit != null && rows.length >= query.effectiveLimit;
  return { scope: 'query_result', returned: rows.length, effectiveLimit: query.effectiveLimit,
    limitReached, complete: null, truncated: null,
    reason: limitReached ? 'limit_reached_more_rows_unknown' : 'backend_total_unknown' };
}

export function extractSingleTable(sql) {
  const tokens = sqlTokens(sql), from = tokens.findIndex(t => t.kind === 'code' && t.depth === 0 && t.text.toLowerCase() === 'from');
  if (from < 0) return null;
  // Automatic resolution is only for a simple unqualified table; joins/subqueries need explicit dbCode.
  const after = tokens.slice(from + 1);
  const table = after[0];
  if (!table || !['code','identifier'].includes(table.kind) || table.text === '(' || after[1]?.text === '.') return null;
  if (tokens.some(t => t.kind === 'code' && ['join','union'].includes(t.text.toLowerCase())) || tokens.filter(t=>t.kind==='code' && t.text.toLowerCase()==='from').length !== 1) return null;
  const where = after.findIndex(t => t.depth === 0 && ['where','group','order','limit','having'].includes(t.text.toLowerCase()));
  if (after.slice(0, where < 0 ? undefined : where).some(t=>t.text===',')) return null;
  return table.kind === 'identifier' ? table.text.slice(1,-1).replaceAll('``','`') : table.text;
}
