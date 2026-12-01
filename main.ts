// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
// One program answers all 10 instances of a set in a single run (node /bot/main.ts,
// Node 22, no network, no installs). Deterministic: budgets are counted in line
// solves, never in wall-clock time, so two executions write identical bytes.
//
// Method: exact line solving by forward/backward DP over each row and column to a
// fixed point, then full probing (every unknown cell tried both ways; a value that
// contradicts is ruled out, cells both trials agree on are kept), then depth-first
// search branching on the first unknown cell of the most constrained line. Work
// budgets are per puzzle by size tier, so a hard puzzle cannot starve the rest.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budget (line solves) per puzzle, by grid area. Small puzzles need only a
// few hundred; mid-size ones can need ~200k of probing; the big 60-70 grids get
// a bounded share so the whole set stays far inside the 60 s wall budget.
function budgetFor(width, height) {
  const area = width * height;
  if (area <= 900) return 40000;
  if (area <= 2600) return 300000;
  return 60000;
}

// Scratch buffers shared across line solves (single-threaded, no re-entrancy).
function makeScratch(maxLen, maxBlocks) {
  return {
    fillPref: new Int32Array(maxLen + 1),
    empPref: new Int32Array(maxLen + 1),
    fwd: new Uint8Array((maxBlocks + 1) * (maxLen + 1)),
    bwd: new Uint8Array((maxBlocks + 1) * (maxLen + 1)),
    canEmpty: new Uint8Array(maxLen),
    fillMark: new Int32Array(maxLen + 1),
  };
}

// Solve one line exactly: every arrangement of `clue` consistent with the known
// cells is weighed; cells every arrangement agrees on are written to `out`.
// Returns false when no arrangement fits (contradiction).
function solveLine(line, clue, out, sc) {
  const L = line.length;
  const k = clue.length;
  const { fillPref, empPref, fwd, bwd, canEmpty, fillMark } = sc;
  for (let i = 0; i < L; i++) {
    fillPref[i + 1] = fillPref[i] + (line[i] === FILLED ? 1 : 0);
    empPref[i + 1] = empPref[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noFill = (a, b) => fillPref[b] - fillPref[a] === 0;
  const noEmp = (a, b) => empPref[b] - empPref[a] === 0;
  const W = L + 1;
  // fwd[j][i]: blocks 0..j-1 fit inside the first i cells.
  for (let i = 0; i <= L; i++) fwd[i] = noFill(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    fwd[base] = 0;
    for (let i = 1; i <= L; i++) {
      let ok = 0;
      if (line[i - 1] !== FILLED && fwd[base + i - 1]) ok = 1;
      const s = i - len;
      if (!ok && s >= 0 && noEmp(s, i)) {
        if (j === 1) {
          if (fwd[s]) ok = 1;
        } else if (s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1]) {
          ok = 1;
        }
      }
      fwd[base + i] = ok;
    }
  }
  if (!fwd[k * W + L]) return false;
  // bwd[j][i]: blocks j..k-1 fit inside cells [i, L).
  for (let i = 0; i <= L; i++) bwd[k * W + i] = noFill(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W;
    const next = (j + 1) * W;
    bwd[base + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let ok = 0;
      if (line[i] !== FILLED && bwd[base + i + 1]) ok = 1;
      const e = i + len;
      if (!ok && e <= L && noEmp(i, e)) {
        if (j === k - 1) {
          if (bwd[k * W + e]) ok = 1;
        } else if (e < L && line[e] !== FILLED && bwd[next + e + 1]) {
          ok = 1;
        }
      }
      bwd[base + i] = ok;
    }
  }
  for (let c = 0; c < L; c++) canEmpty[c] = 0;
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] && bwd[j * W + c + 1]) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  for (let c = 0; c <= L; c++) fillMark[c] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmp(s, s + len)) continue;
      let left = 0;
      if (j === 0) left = fwd[s] ? 1 : 0;
      else if (s >= 1 && line[s - 1] !== FILLED && fwd[j * W + s - 1]) left = 1;
      if (!left) continue;
      const e = s + len;
      let right = 0;
      if (j === k - 1) right = bwd[k * W + e] ? 1 : 0;
      else if (e < L && line[e] !== FILLED && bwd[(j + 1) * W + e + 1]) right = 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

// Whether a complete grid satisfies every clue.
function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const clueOf = (cells) => {
    const out = [];
    let r = 0;
    for (const c of cells) {
      if (c === FILLED) r++;
      else if (r) {
        out.push(r);
        r = 0;
      }
    }
    if (r) out.push(r);
    return out;
  };
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) {
    if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    if (!same(clueOf(Array.from({ length: H }, (_, y) => grid[y * W + x])), cols[x])) {
      return false;
    }
  }
  return true;
}

// Line solving to a fixed point. `dirtyR`/`dirtyC` name the lines to (re)solve;
// with none given every line is solved. `changed` collects the indices of cells
// this call settles, for the prober. Returns 'solved' | 'stuck' | 'contradiction'.
function propagate(puzzle, grid, bud, ctx, dirtyR, dirtyC, changed) {
  const { width: W, height: H, rows, cols } = puzzle;
  const { sc, rowBuf, rowOut, colBuf, colOut } = ctx;
  const rowDirty = dirtyR || new Uint8Array(H).fill(1);
  const colDirty = dirtyC || new Uint8Array(W).fill(1);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unk++;
      }
      if (!unk) continue;
      if (++bud.used > bud.limit) return 'stuck';
      if (!solveLine(rowBuf, rows[y], rowOut, sc)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
          if (changed) changed.push(y * W + x);
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unk++;
      }
      if (!unk) continue;
      if (++bud.used > bud.limit) return 'stuck';
      if (!solveLine(colBuf, cols[x], colOut, sc)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
          if (changed) changed.push(y * W + x);
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === UNKNOWN) return 'stuck';
  }
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

function dirtyFromCell(puzzle, cell) {
  const dr = new Uint8Array(puzzle.height);
  const dc = new Uint8Array(puzzle.width);
  dr[(cell / puzzle.width) | 0] = 1;
  dc[cell % puzzle.width] = 1;
  return [dr, dc];
}

// One probing sweep over the unknown cells, most constrained first: each cell
// is tried filled and empty (cheap trials, only its row and column re-solved).
// A value that contradicts is ruled out; cells both trials agree on are kept.
// After any progress the sweep restarts with fresh candidates. The grid is
// left at a fixed point. Returns 'solved' | 'stuck' | 'contradiction'.
function probePass(puzzle, grid, bud, ctx) {
  const { width: W, height: H } = puzzle;
  for (let pass = 0; pass < 400; pass++) {
    const rowUnk = new Int32Array(H);
    const colUnk = new Int32Array(W);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          rowUnk[y]++;
          colUnk[x]++;
        }
      }
    }
    const cands = [];
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN) cands.push(i);
    }
    cands.sort((a, b) => {
      const sa = Math.min(rowUnk[(a / W) | 0], colUnk[a % W]);
      const sb = Math.min(rowUnk[(b / W) | 0], colUnk[b % W]);
      return sa - sb || a - b;
    });
    let restart = false;
    for (const cell of cands) {
      if (grid[cell] !== UNKNOWN) continue;
      if (bud.used > bud.limit) return 'stuck';
      let solvedGrid = null;
      const trials = [];
      for (const v of [FILLED, EMPTY]) {
        const g = grid.slice();
        g[cell] = v;
        const [dr, dc] = dirtyFromCell(puzzle, cell);
        const ch = [];
        const st = propagate(puzzle, g, bud, ctx, dr, dc, ch);
        if (st === 'solved') {
          solvedGrid = g;
          break;
        }
        trials.push({ v, st, g, ch });
        if (bud.used > bud.limit) return 'stuck';
      }
      if (solvedGrid) {
        grid.set(solvedGrid);
        return 'solved';
      }
      if (trials.length === 2) {
        const [a, b] = trials;
        if (a.st === 'contradiction' && b.st === 'contradiction') {
          return 'contradiction';
        }
        if (a.st === 'contradiction' || b.st === 'contradiction') {
          const good = a.st === 'contradiction' ? b : a;
          const dr = new Uint8Array(H);
          const dc = new Uint8Array(W);
          grid[cell] = good.v;
          dr[(cell / W) | 0] = 1;
          dc[cell % W] = 1;
          for (const i of good.ch) {
            grid[i] = good.g[i];
            dr[(i / W) | 0] = 1;
            dc[i % W] = 1;
          }
          const st = propagate(puzzle, grid, bud, ctx, dr, dc, null);
          if (st !== 'stuck') return st;
          restart = true;
          break;
        }
        // Keep the cells both trials agree on (they are forced either way).
        const seen = new Set();
        let changed2 = false;
        const dr = new Uint8Array(H);
        const dc = new Uint8Array(W);
        for (const t of [a, b]) {
          for (const i of t.ch) {
            if (seen.has(i)) continue;
            seen.add(i);
            if (grid[i] === UNKNOWN && a.g[i] !== UNKNOWN && a.g[i] === b.g[i]) {
              grid[i] = a.g[i];
              dr[(i / W) | 0] = 1;
              dc[i % W] = 1;
              changed2 = true;
            }
          }
        }
        if (changed2) {
          const st = propagate(puzzle, grid, bud, ctx, dr, dc, null);
          if (st !== 'stuck') return st;
          restart = true;
          break;
        }
      }
    }
    if (!restart) break;
  }
  return 'stuck';
}

// The unknown cell to branch on: the first unknown cell of the line (row or
// column) with the fewest unknown cells.
function branchCell(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  let best = -1;
  let bestN = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestN) {
      bestN = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestN) {
      bestN = n;
      best = first;
    }
  }
  return best;
}

// Depth-first search for one puzzle's solution within a line-solve budget.
// Returns the solved grid, or null when the budget runs out or no solution
// was found in it.
function solvePuzzle(puzzle, limit) {
  const bud = { used: 0, limit };
  let maxLen = Math.max(puzzle.width, puzzle.height);
  let maxBlocks = 0;
  for (const c of [...puzzle.rows, ...puzzle.cols]) {
    if (c.length > maxBlocks) maxBlocks = c.length;
  }
  const ctx = {
    sc: makeScratch(maxLen, maxBlocks),
    rowBuf: new Int8Array(puzzle.width),
    rowOut: new Int8Array(puzzle.width),
    colBuf: new Int8Array(puzzle.height),
    colOut: new Int8Array(puzzle.height),
  };
  const grid = new Int8Array(puzzle.width * puzzle.height);
  const dfs = (g, depth) => {
    if (bud.used > bud.limit) return null;
    const st = propagate(puzzle, g, bud, ctx);
    if (st === 'solved') return g;
    if (st === 'contradiction' || bud.used > bud.limit) return null;
    if (depth <= 99) {
      const ps = probePass(puzzle, g, bud, ctx);
      if (ps === 'solved') return g;
      if (ps === 'contradiction' || bud.used > bud.limit) return null;
    }
    const cell = branchCell(puzzle, g);
    if (cell < 0) return null;
    for (const v of [FILLED, EMPTY]) {
      const g2 = g.slice();
      g2[cell] = v;
      const r = dfs(g2, depth + 1);
      if (r) return r;
      if (bud.used > bud.limit) return null;
    }
    return null;
  };
  return dfs(grid, 0);
}

// puzzle.txt: "<width> <height>", then one line of block lengths per row, top
// to bottom, then one per column, left to right; an empty line's clue is "0".
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

function gridText(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const rows = [];
  for (let y = 0; y < H; y++) {
    let line = '';
    for (let x = 0; x < W; x++) {
      line += grid[y * W + x] === FILLED ? '#' : '.';
    }
    rows.push(line);
  }
  return rows.join('\n') + '\n';
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const puzzle = readPuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const solution = solvePuzzle(puzzle, budgetFor(puzzle.width, puzzle.height));
  // Unsolved within budget: answer with the partial grid (unknowns empty), a
  // validly formatted answer worth 0 for this instance but keeping the set
  // fully answered.
  const grid = solution ?? new Int8Array(puzzle.width * puzzle.height);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(puzzle, grid));
}
