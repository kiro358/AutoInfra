/**
 * PR74: server-side workbook recalculation.
 *
 * ExcelJS writes formulas without cached results, so the delivered
 * workbook's formula cells keep whatever stale values the template
 * carried ($18,150 summary on Keele vs $376,858 desired — PR73).
 * fullCalcOnLoad only helps desktop Excel; preview / Google Sheets /
 * LibreOffice-default views show the stale cache.
 *
 * This evaluator computes every formula cell in the populated
 * workbook and stores the result alongside the formula
 * ({ formula, result }), so the cached values a viewer shows are the
 * true totals. The formula itself is preserved — opening in Excel
 * still recalculates live when the estimator edits inputs.
 *
 * Scope: the template formula dialect (census PR74: IF, HLOOKUP,
 * VLOOKUP, SUM, SUMIFS, TRUNC, ROUND, PI, OR, AND, TODAY, NA,
 * arithmetic, comparisons, cross-sheet refs, ranges).
 *
 * PR94 error cascade: a formula that still errors after the
 * spreadsheet layer's input flooring / IFERROR isolation is cached
 * as 0 — never as an Excel error value in the delivered workbook —
 * and named in the returned stats so the caller can flag the job
 * PARTIAL loudly. IFERROR catches are likewise recorded per cell
 * (iferrorCells): isolation must never be silent either.
 */
import ExcelJS from 'exceljs';

export class FormulaError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

type Value = number | string | boolean | null;

export interface RecalcStats {
  evaluated: number;
  errors: number;
  /** PR94: formula cells that evaluated to an Excel error (#N/A etc.).
   *  Their cached result is written as 0 (no error values are delivered);
   *  the caller must surface these cells as a PARTIAL pricing flag. */
  errorCells: string[];
  /** PR94: cells where an IFERROR(...) isolation wrapper caught an error
   *  and substituted its fallback. Recorded so isolation is never silent;
   *  the caller classifies benign blank-row catches vs written-row ones. */
  iferrorCells: string[];
}

const ERROR_CODES = ['#N/A', '#VALUE!', '#REF!', '#DIV/0!', '#NAME?', '#NUM!', '#NULL!'];

function colToNum(col: string): number {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}
function numToCol(n: number): string {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Translate a shared-formula master's relative refs by (dRow, dCol). */
export function translateFormula(formula: string, dRow: number, dCol: number): string {
  if (dRow === 0 && dCol === 0) return formula;
  return formula.replace(
    /(?<![A-Za-z0-9_.])(?:('[^']+'|[A-Za-z_][A-Za-z0-9_.]*)!)?(\$?)([A-Z]{1,3})(\$?)(\d+)(?!\()/g,
    (match, sheet, colAbs, col, rowAbs, row) => {
      // Function names (IF, SUM…) have no digits — the regex requires
      // digits, so only real refs reach here. Guard sheet-less
      // lookalikes like LOG10( — followed by '('.
      const newCol = colAbs === '$' ? col : numToCol(colToNum(col) + dCol);
      const newRow = rowAbs === '$' ? row : String(parseInt(row, 10) + dRow);
      return `${sheet ? `${sheet}!` : ''}${colAbs}${newCol}${rowAbs}${newRow}`;
    },
  );
}

interface Token {
  kind: 'num' | 'str' | 'ref' | 'func' | 'op' | 'lparen' | 'rparen' | 'comma' | 'colon' | 'error' | 'bool';
  text: string;
  sheet?: string;
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n') { i++; continue; }
    if (ch === '"') {
      let j = i + 1; let s = '';
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { s += '"'; j += 2; continue; }
          break;
        }
        s += src[j++];
      }
      tokens.push({ kind: 'str', text: s });
      i = j + 1;
      continue;
    }
    if (ch === '#') {
      const err = ERROR_CODES.find((e) => src.startsWith(e, i));
      if (err) { tokens.push({ kind: 'error', text: err }); i += err.length; continue; }
      throw new FormulaError('#VALUE!');
    }
    // Quoted sheet name: 'MANHOLES (1)'!A1
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) throw new FormulaError('#VALUE!');
      const sheet = src.slice(i + 1, end);
      const rest = src.slice(end + 1);
      const m = /^!\$?([A-Z]{1,3})\$?(\d+)/.exec(rest);
      if (!m) throw new FormulaError('#VALUE!');
      tokens.push({ kind: 'ref', text: `${m[1]}${m[2]}`, sheet });
      i = end + 1 + m[0].length;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^\d*\.?\d+(?:[eE][+-]?\d+)?/.exec(src.slice(i))!;
      tokens.push({ kind: 'num', text: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const rest = src.slice(i);
      // Sheet-qualified ref: SHEET!A1 or 'quoted' handled above.
      let m = /^([A-Za-z_][A-Za-z0-9_.]*)!\$?([A-Z]{1,3})\$?(\d+)/.exec(rest);
      if (m) {
        tokens.push({ kind: 'ref', text: `${m[2]}${m[3]}`, sheet: m[1] });
        i += m[0].length;
        continue;
      }
      // Function call.
      m = /^([A-Za-z][A-Za-z0-9_.]*)\s*\(/.exec(rest);
      if (m) {
        tokens.push({ kind: 'func', text: m[1].toUpperCase() });
        i += m[0].length - 1; // leave '(' for next token
        continue;
      }
      // Bare ref.
      m = /^\$?([A-Z]{1,3})\$?(\d+)(?![0-9(])/.exec(rest);
      if (m) {
        tokens.push({ kind: 'ref', text: `${m[1]}${m[2]}` });
        i += m[0].length;
        continue;
      }
      m = /^(TRUE|FALSE)\b/i.exec(rest);
      if (m) {
        tokens.push({ kind: 'bool', text: m[1].toUpperCase() });
        i += m[0].length;
        continue;
      }
      throw new FormulaError('#NAME?');
    }
    const two = src.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '<>') {
      tokens.push({ kind: 'op', text: two }); i += 2; continue;
    }
    if ('+-*/^&=<>%'.includes(ch)) { tokens.push({ kind: 'op', text: ch }); i++; continue; }
    if (ch === '(') { tokens.push({ kind: 'lparen', text: ch }); i++; continue; }
    if (ch === ')') { tokens.push({ kind: 'rparen', text: ch }); i++; continue; }
    if (ch === ',') { tokens.push({ kind: 'comma', text: ch }); i++; continue; }
    if (ch === ':') { tokens.push({ kind: 'colon', text: ch }); i++; continue; }
    throw new FormulaError('#VALUE!');
  }
  return tokens;
}

type Node =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'error'; code: string }
  | { t: 'ref'; sheet?: string; addr: string }
  | { t: 'range'; sheet?: string; from: string; to: string }
  | { t: 'unary'; op: string; a: Node }
  | { t: 'binary'; op: string; a: Node; b: Node }
  | { t: 'func'; name: string; args: Node[] };

class Parser {
  private pos = 0;
  constructor(private tokens: Token[]) {}
  private peek(): Token | undefined { return this.tokens[this.pos]; }
  private next(): Token {
    const t = this.tokens[this.pos++];
    if (!t) throw new FormulaError('#VALUE!');
    return t;
  }
  parse(): Node {
    const n = this.comparison();
    if (this.pos < this.tokens.length) throw new FormulaError('#VALUE!');
    return n;
  }
  private comparison(): Node {
    let a = this.concat();
    for (;;) {
      const t = this.peek();
      if (t?.kind === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(t.text)) {
        this.next();
        a = { t: 'binary', op: t.text, a, b: this.concat() };
      } else return a;
    }
  }
  private concat(): Node {
    let a = this.addSub();
    while (this.peek()?.kind === 'op' && this.peek()?.text === '&') {
      this.next();
      a = { t: 'binary', op: '&', a, b: this.addSub() };
    }
    return a;
  }
  private addSub(): Node {
    let a = this.mulDiv();
    for (;;) {
      const t = this.peek();
      if (t?.kind === 'op' && (t.text === '+' || t.text === '-')) {
        this.next();
        a = { t: 'binary', op: t.text, a, b: this.mulDiv() };
      } else return a;
    }
  }
  private mulDiv(): Node {
    let a = this.power();
    for (;;) {
      const t = this.peek();
      if (t?.kind === 'op' && (t.text === '*' || t.text === '/')) {
        this.next();
        a = { t: 'binary', op: t.text, a, b: this.power() };
      } else return a;
    }
  }
  private power(): Node {
    let a = this.unary();
    while (this.peek()?.kind === 'op' && this.peek()?.text === '^') {
      this.next();
      a = { t: 'binary', op: '^', a, b: this.unary() };
    }
    return a;
  }
  private unary(): Node {
    const t = this.peek();
    if (t?.kind === 'op' && (t.text === '-' || t.text === '+')) {
      this.next();
      return { t: 'unary', op: t.text, a: this.unary() };
    }
    let a = this.atom();
    while (this.peek()?.kind === 'op' && this.peek()?.text === '%') {
      this.next();
      a = { t: 'unary', op: '%', a };
    }
    return a;
  }
  private atom(): Node {
    const t = this.next();
    switch (t.kind) {
      case 'num': return { t: 'num', v: parseFloat(t.text) };
      case 'str': return { t: 'str', v: t.text };
      case 'bool': return { t: 'bool', v: t.text === 'TRUE' };
      case 'error': return { t: 'error', code: t.text };
      case 'ref': {
        if (this.peek()?.kind === 'colon') {
          this.next();
          const end = this.next();
          if (end.kind !== 'ref') throw new FormulaError('#VALUE!');
          return { t: 'range', sheet: t.sheet ?? end.sheet, from: t.text, to: end.text };
        }
        return { t: 'ref', sheet: t.sheet, addr: t.text };
      }
      case 'func': {
        const open = this.next();
        if (open.kind !== 'lparen') throw new FormulaError('#VALUE!');
        const args: Node[] = [];
        if (this.peek()?.kind !== 'rparen') {
          for (;;) {
            // Empty argument (e.g. IF(a,,b)) reads as 0 in Excel.
            if (this.peek()?.kind === 'comma' || this.peek()?.kind === 'rparen') {
              args.push({ t: 'num', v: 0 });
            } else {
              args.push(this.comparison());
            }
            if (this.peek()?.kind === 'comma') { this.next(); continue; }
            break;
          }
        }
        if (this.next().kind !== 'rparen') throw new FormulaError('#VALUE!');
        return { t: 'func', name: t.text, args };
      }
      case 'lparen': {
        const n = this.comparison();
        if (this.next().kind !== 'rparen') throw new FormulaError('#VALUE!');
        return n;
      }
      default:
        throw new FormulaError('#VALUE!');
    }
  }
}

function toNumber(v: Value): number {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  if (v.trim() === '' || Number.isNaN(n)) throw new FormulaError('#VALUE!');
  return n;
}
function toBool(v: Value): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (v == null) return false;
  if (/^TRUE$/i.test(v)) return true;
  if (/^FALSE$/i.test(v)) return false;
  throw new FormulaError('#VALUE!');
}
function toText(v: Value): string {
  if (v == null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v);
}

export class WorkbookEvaluator {
  private memo = new Map<string, Value>();
  private visiting = new Set<string>();
  /** PR94: cell currently being evaluated (for IFERROR catch attribution). */
  private currentCell: string | null = null;
  readonly iferrorCells = new Set<string>();
  private sheetByName = new Map<string, ExcelJS.Worksheet>();

  constructor(private workbook: ExcelJS.Workbook) {
    workbook.eachSheet((ws) => this.sheetByName.set(ws.name.toUpperCase(), ws));
  }

  /** Formula text for a cell, resolving shared-formula clones. */
  private formulaOf(ws: ExcelJS.Worksheet, cell: ExcelJS.Cell): string | null {
    const v = cell.value as unknown as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') return null;
    if (typeof v.formula === 'string') return v.formula;
    if (typeof v.sharedFormula === 'string') {
      const masterAddr = v.sharedFormula;
      const master = ws.getCell(masterAddr);
      const mv = master.value as unknown as Record<string, unknown> | null;
      if (!mv || typeof mv.formula !== 'string') return null;
      const m = /^([A-Z]+)(\d+)$/.exec(masterAddr);
      if (!m) return null;
      const dRow = Number(cell.row) - parseInt(m[2], 10);
      const cellCol = /^([A-Z]+)\d+$/.exec(cell.address)?.[1] ?? m[1];
      const dCol = colToNum(cellCol) - colToNum(m[1]);
      return translateFormula(mv.formula, dRow, dCol);
    }
    return null;
  }

  cellValue(sheetName: string, addr: string): Value {
    const ws = this.sheetByName.get(sheetName.toUpperCase());
    if (!ws) throw new FormulaError('#REF!');
    const key = `${ws.name}!${addr}`;
    if (this.memo.has(key)) return this.memo.get(key)!;
    if (this.visiting.has(key)) throw new FormulaError('#VALUE!'); // circular
    const cell = ws.getCell(addr);
    const formula = this.formulaOf(ws, cell);
    let result: Value;
    if (formula != null) {
      this.visiting.add(key);
      const prevCell = this.currentCell;
      this.currentCell = key;
      try {
        result = this.evalNode(new Parser(tokenize(formula.replace(/^=/, ''))).parse(), ws.name);
      } finally {
        this.visiting.delete(key);
        this.currentCell = prevCell;
      }
    } else {
      result = this.rawValue(cell);
    }
    this.memo.set(key, result);
    return result;
  }

  private rawValue(cell: ExcelJS.Cell): Value {
    const v = cell.value as unknown;
    if (v == null) return null;
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
    if (v instanceof Date) return (v.getTime() - Date.UTC(1899, 11, 30)) / 86400000;
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.error === 'string') throw new FormulaError(o.error);
      if (typeof o.result === 'number' || typeof o.result === 'string' || typeof o.result === 'boolean') {
        return o.result;
      }
      if (o.result && typeof o.result === 'object' && typeof (o.result as Record<string, unknown>).error === 'string') {
        throw new FormulaError((o.result as Record<string, unknown>).error as string);
      }
      if (Array.isArray(o.richText)) {
        return (o.richText as { text?: string }[]).map((r) => r.text ?? '').join('');
      }
      if (typeof o.text === 'string') return o.text;
    }
    return null;
  }

  private rangeValues(sheet: string | undefined, from: string, to: string, currentSheet: string): Value[][] {
    const sheetName = sheet ?? currentSheet;
    const a = /^([A-Z]+)(\d+)$/.exec(from)!;
    const b = /^([A-Z]+)(\d+)$/.exec(to)!;
    const c1 = Math.min(colToNum(a[1]), colToNum(b[1]));
    const c2 = Math.max(colToNum(a[1]), colToNum(b[1]));
    const r1 = Math.min(parseInt(a[2], 10), parseInt(b[2], 10));
    const r2 = Math.max(parseInt(a[2], 10), parseInt(b[2], 10));
    const rows: Value[][] = [];
    for (let r = r1; r <= r2; r++) {
      const row: Value[] = [];
      for (let c = c1; c <= c2; c++) {
        try {
          row.push(this.cellValue(sheetName, `${numToCol(c)}${r}`));
        } catch (e) {
          if (e instanceof FormulaError) row.push(e.code as unknown as Value);
          else throw e;
        }
      }
      rows.push(row);
    }
    return rows;
  }

  private evalNode(node: Node, sheet: string): Value {
    switch (node.t) {
      case 'num': return node.v;
      case 'str': return node.v;
      case 'bool': return node.v;
      case 'error': throw new FormulaError(node.code);
      case 'ref': return this.cellValue(node.sheet ?? sheet, node.addr);
      case 'range': {
        const rows = this.rangeValues(node.sheet, node.from, node.to, sheet);
        return rows[0]?.[0] ?? null;
      }
      case 'unary': {
        const a = toNumber(this.evalNode(node.a, sheet));
        if (node.op === '-') return -a;
        if (node.op === '%') return a / 100;
        return a;
      }
      case 'binary': return this.evalBinary(node, sheet);
      case 'func': return this.evalFunc(node, sheet);
    }
  }

  private evalBinary(node: Extract<Node, { t: 'binary' }>, sheet: string): Value {
    const { op } = node;
    if (op === '&') {
      return toText(this.evalNode(node.a, sheet)) + toText(this.evalNode(node.b, sheet));
    }
    const a = this.evalNode(node.a, sheet);
    const b = this.evalNode(node.b, sheet);
    if (['=', '<>', '<', '>', '<=', '>='].includes(op)) {
      // Excel: blank compares as 0 against numbers, "" against text.
      const cmp = (x: Value, y: Value): number => {
        if (typeof x === 'string' && typeof y === 'string') {
          return x.toUpperCase() < y.toUpperCase() ? -1 : x.toUpperCase() > y.toUpperCase() ? 1 : 0;
        }
        const nx = toNumber(x); const ny = toNumber(y);
        return nx < ny ? -1 : nx > ny ? 1 : 0;
      };
      const c = cmp(a, b);
      switch (op) {
        case '=': return c === 0;
        case '<>': return c !== 0;
        case '<': return c < 0;
        case '>': return c > 0;
        case '<=': return c <= 0;
        default: return c >= 0;
      }
    }
    const x = toNumber(a); const y = toNumber(b);
    switch (op) {
      case '+': return x + y;
      case '-': return x - y;
      case '*': return x * y;
      case '/':
        if (y === 0) throw new FormulaError('#DIV/0!');
        return x / y;
      case '^': return Math.pow(x, y);
      default: throw new FormulaError('#VALUE!');
    }
  }

  private flattenArg(node: Node, sheet: string): Value[] {
    if (node.t === 'range') {
      return this.rangeValues(node.sheet, node.from, node.to, sheet).flat();
    }
    return [this.evalNode(node, sheet)];
  }

  private evalFunc(node: Extract<Node, { t: 'func' }>, sheet: string): Value {
    const { name, args } = node;
    const ev = (i: number) => this.evalNode(args[i], sheet);
    switch (name) {
      case 'IF': {
        if (args.length < 2) throw new FormulaError('#VALUE!');
        return toBool(ev(0)) ? ev(1) : args.length > 2 ? ev(2) : false;
      }
      case 'IFERROR': {
        try { return ev(0); } catch (e) {
          if (e instanceof FormulaError) {
            // PR94: record the catch against the cell being evaluated so
            // the spreadsheet layer can flag written rows loudly instead
            // of the isolation silently zeroing them.
            if (this.currentCell) this.iferrorCells.add(`${this.currentCell} (${e.code})`);
            return ev(1);
          }
          throw e;
        }
      }
      case 'AND': return args.every((a) => toBool(this.evalNode(a, sheet)));
      case 'OR': return args.some((a) => toBool(this.evalNode(a, sheet)));
      case 'NOT': return !toBool(ev(0));
      case 'PI': return Math.PI;
      case 'TODAY': return Math.floor((Date.now() - Date.UTC(1899, 11, 30)) / 86400000);
      case 'NA': throw new FormulaError('#N/A');
      case 'ABS': return Math.abs(toNumber(ev(0)));
      case 'TRUNC': {
        const digits = args.length > 1 ? toNumber(ev(1)) : 0;
        const f = Math.pow(10, digits);
        return Math.trunc(toNumber(ev(0)) * f) / f;
      }
      case 'ROUND': {
        const digits = args.length > 1 ? toNumber(ev(1)) : 0;
        const f = Math.pow(10, digits);
        const x = toNumber(ev(0)) * f;
        return (x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5)) / f;
      }
      case 'SUM': {
        let total = 0;
        for (const a of args) {
          for (const v of this.flattenArg(a, sheet)) {
            if (typeof v === 'string' && ERROR_CODES.includes(v)) throw new FormulaError(v);
            if (typeof v === 'number') total += v;
            else if (a.t !== 'range' && v != null) total += toNumber(v);
          }
        }
        return total;
      }
      case 'COUNT': {
        let n = 0;
        for (const a of args) for (const v of this.flattenArg(a, sheet)) if (typeof v === 'number') n++;
        return n;
      }
      case 'MIN': case 'MAX': {
        const nums: number[] = [];
        for (const a of args) for (const v of this.flattenArg(a, sheet)) if (typeof v === 'number') nums.push(v);
        if (nums.length === 0) return 0;
        return name === 'MIN' ? Math.min(...nums) : Math.max(...nums);
      }
      case 'SUMIFS': {
        // SUMIFS(sum_range, criteria_range1, criteria1, …)
        const sumRange = args[0];
        if (sumRange.t !== 'range') throw new FormulaError('#VALUE!');
        const sums = this.rangeValues(sumRange.sheet, sumRange.from, sumRange.to, sheet).flat();
        const criteria: { values: Value[]; test: Value }[] = [];
        for (let i = 1; i + 1 < args.length; i += 2) {
          const r = args[i];
          if (r.t !== 'range') throw new FormulaError('#VALUE!');
          criteria.push({
            values: this.rangeValues(r.sheet, r.from, r.to, sheet).flat(),
            test: this.evalNode(args[i + 1], sheet),
          });
        }
        let total = 0;
        sums.forEach((v, idx) => {
          if (typeof v !== 'number') return;
          const ok = criteria.every(({ values, test }) => {
            const cell = values[idx];
            if (typeof test === 'string' && /^[<>=]/.test(test)) {
              const m = /^(<=|>=|<>|<|>|=)(.*)$/.exec(test)!;
              const rhs = Number(m[2]);
              const lhs = typeof cell === 'number' ? cell : NaN;
              switch (m[1]) {
                case '<': return lhs < rhs;
                case '>': return lhs > rhs;
                case '<=': return lhs <= rhs;
                case '>=': return lhs >= rhs;
                case '<>': return lhs !== rhs;
                default: return lhs === rhs;
              }
            }
            return cell === test || (cell == null && test === 0);
          });
          if (ok) total += v;
        });
        return total;
      }
      case 'VLOOKUP': case 'HLOOKUP': {
        const lookup = ev(0);
        const range = args[1];
        if (range.t !== 'range') throw new FormulaError('#VALUE!');
        const index = Math.trunc(toNumber(ev(2)));
        const exact = args.length > 3 ? !toBool(ev(3)) : false;
        const grid = this.rangeValues(range.sheet, range.from, range.to, sheet);
        // Normalize to key/value lines: VLOOKUP keys are first column,
        // HLOOKUP keys are first row.
        const lines: Value[][] = name === 'VLOOKUP'
          ? grid
          : grid[0].map((_, c) => grid.map((row) => row[c]));
        const keyEq = (k: Value) =>
          k === lookup ||
          (typeof k === 'string' && typeof lookup === 'string' && k.toUpperCase() === lookup.toUpperCase());
        let hit: Value[] | undefined;
        if (exact) {
          hit = lines.find((l) => keyEq(l[0]));
        } else {
          // Approximate match: largest key <= lookup (template tables
          // are sorted ascending; linear scan = Excel result there).
          const target = toNumber(lookup);
          for (const l of lines) {
            if (typeof l[0] === 'number' && l[0] <= target) hit = l;
            else if (typeof l[0] === 'number' && l[0] > target && hit) break;
          }
        }
        if (!hit) throw new FormulaError('#N/A');
        const result = hit[index - 1];
        if (typeof result === 'string' && ERROR_CODES.includes(result)) throw new FormulaError(result);
        return result ?? 0;
      }
      default:
        throw new FormulaError('#NAME?');
    }
  }

  /** Evaluate every formula cell and store its cached result. */
  recalculate(): RecalcStats {
    const stats: RecalcStats = { evaluated: 0, errors: 0, errorCells: [], iferrorCells: [] };
    this.workbook.eachSheet((ws) => {
      ws.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell({ includeEmpty: false }, (cell) => {
          const formula = this.formulaOf(ws, cell);
          if (formula == null) return;
          stats.evaluated++;
          try {
            const result = this.cellValue(ws.name, cell.address);
            cell.value = {
              formula,
              result: result == null ? 0 : result,
            } as ExcelJS.CellFormulaValue;
          } catch (e) {
            const code = e instanceof FormulaError ? e.code : '#VALUE!';
            stats.errors++;
            if (stats.errorCells.length < 500) stats.errorCells.push(`${ws.name}!${cell.address} (${code})`);
            // PR94: never deliver an error cached value. The formula is
            // preserved (Excel still shows the error live on edit, which
            // is the estimator's cue), the cached result is 0 so totals
            // and previews sum the priced rows, and errorCells above
            // makes the caller flag the job PARTIAL — not silent.
            cell.value = {
              formula,
              result: 0,
            } as unknown as ExcelJS.CellFormulaValue;
          }
        });
      });
    });
    stats.iferrorCells = [...this.iferrorCells];
    return stats;
  }
}

export function recalculateWorkbook(workbook: ExcelJS.Workbook): RecalcStats {
  return new WorkbookEvaluator(workbook).recalculate();
}
