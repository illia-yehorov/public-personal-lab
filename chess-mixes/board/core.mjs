/** Pure puzzle/session logic; UI and storage are deliberately separate. */
export const RESULTS = Object.freeze({
  solved: 'solved', solvedWithErrors: 'solved_with_errors',
  failed: 'failed', skipped: 'skipped'
});

export function uciMove(chess, uci) {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
    throw new Error(`Invalid UCI move: ${uci}`);
  }
  return chess.move({from: uci.slice(0, 2), to: uci.slice(2, 4),
    ...(uci.length === 5 ? {promotion: uci[4]} : {})});
}

export function createSession(apiData, Chess, now = Date.now()) {
  const p = apiData?.puzzle;
  if (!p || !/^[A-Za-z0-9]{5,8}$/.test(p.id) || typeof p.fen !== 'string'
      || !Array.isArray(p.solution) || !p.solution.length || !Number.isFinite(p.rating)) {
    throw new Error('Incomplete Lichess puzzle data');
  }
  // Reject broken or stale puzzles before the user sees them.
  const check = new Chess(p.fen);
  for (const move of p.solution) {
    if (!uciMove(check, move)) throw new Error(`Invalid puzzle solution: ${move}`);
  }
  const game = new Chess(p.fen);
  const lastMove = /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(p.lastMove || '') ? p.lastMove : null;
  return {
    puzzleId: p.id, fen: p.fen, solution: [...p.solution], lastMove,
    frames: [{fen: p.fen, uci: lastMove, san: null, color: null, number: null}],
    hintSteps: [],
    rating: p.rating, themes: Array.isArray(p.themes) ? [...p.themes] : [],
    playerColor: game.turn(), game, nextIndex: 0,
    errors: [], attempted: false, startedAt: now, result: null
  };
}

/** CSV FEN precedes the setup move; Lichess API need not provide puzzle.fen.
 * Use the snapshot position and the already validated live solution/rating.
 */
export function createMixSession(apiData, details, Chess) {
  if (typeof details?.fen !== 'string' || !Array.isArray(details.moves)
      || details.moves.length < 2 || !Array.isArray(apiData?.puzzle?.solution)
      || details.moves.slice(1).join(' ') !== apiData.puzzle.solution.join(' ')) {
    throw new Error('Incomplete or inconsistent mix position');
  }
  const position = new Chess(details.fen);
  const lastMove = details.moves[0];
  if (!uciMove(position, lastMove)) throw new Error('Invalid puzzle setup move');
  return createSession({...apiData, puzzle: {...apiData.puzzle,
    fen: position.fen(), lastMove}}, Chess);
}

/** Initial opponent move before the puzzle, or the most recent validated UCI move. */
export function lastMoveOf(session) {
  if (!session) return null;
  return session.nextIndex ? session.solution[session.nextIndex - 1] : session.lastMove;
}

/** The next solver piece, without revealing its destination. */
export function hintSquare(session) {
  if (!session || session.result || session.nextIndex % 2 !== 0
      || session.nextIndex >= session.solution.length) return null;
  return session.solution[session.nextIndex].slice(0, 2);
}

export function useHint(session) {
  const square = hintSquare(session);
  if (square && !session.hintSteps.includes(session.nextIndex)) {
    session.hintSteps.push(session.nextIndex);
  }
  return square;
}

function recordFrame(session, uci, move, color, number) {
  session.frames.push({
    fen: session.game.fen(), uci, san: move.san || uci, color, number
  });
}

/** Display numbered chess notation, including a black starting move. */
export function frameLabel(frame, index) {
  if (index === 0) return 'Начало';
  return `${frame.number}${frame.color === 'b' ? '...' : '.'} ${frame.san || frame.uci}`;
}

/** Entire official line for post-result review; does not alter the player's game. */
export function solutionFrames(session, Chess) {
  const game = new Chess(session.fen);
  const frames = [{...session.frames[0]}];
  for (const uci of session.solution) {
    const color = game.turn();
    const number = Number(game.fen().split(' ')[5]) || 1;
    const move = uciMove(game, uci);
    if (!move) throw new Error('Invalid official puzzle line');
    frames.push({fen: game.fen(), uci, san: move.san || uci, color, number});
  }
  return frames;
}

export function playUserMove(session, from, to, promotion = undefined) {
  if (session.result || session.nextIndex >= session.solution.length
      || session.nextIndex % 2 !== 0) return {kind: 'blocked'};
  const attempt = `${from}${to}${promotion || ''}`;
  const color = session.game.turn();
  const number = Number(session.game.fen().split(' ')[5]) || 1;
  let move;
  try { move = uciMove(session.game, attempt); }
  catch (_error) { return {kind: 'illegal'}; }
  if (!move) return {kind: 'illegal'};
  session.attempted = true;
  if (attempt !== session.solution[session.nextIndex]) {
    session.game.undo();
    session.errors.push({step: Math.floor(session.nextIndex / 2) + 1, move: attempt});
    return {kind: 'wrong', errors: session.errors.length};
  }
  session.nextIndex++;
  recordFrame(session, attempt, move, color, number);
  return {kind: session.nextIndex === session.solution.length ? 'complete' : 'correct'};
}

export function playOpponentMove(session) {
  if (session.result || session.nextIndex >= session.solution.length
      || session.nextIndex % 2 !== 1) return false;
  const uci = session.solution[session.nextIndex];
  const color = session.game.turn();
  const number = Number(session.game.fen().split(' ')[5]) || 1;
  const move = uciMove(session.game, uci);
  if (!move) throw new Error('Invalid expected opponent move');
  session.nextIndex++;
  recordFrame(session, uci, move, color, number);
  return true;
}

export function finishSession(session, requestedResult, userId, id, now = Date.now()) {
  if (session.result) return null;
  let result = requestedResult;
  if (requestedResult === RESULTS.solved) {
    if (session.nextIndex !== session.solution.length) throw new Error('Puzzle not finished');
    result = session.errors.length ? RESULTS.solvedWithErrors : RESULTS.solved;
  } else if (requestedResult === RESULTS.skipped && session.attempted) {
    // An unfinished attempt is not a harmless skip.
    result = RESULTS.failed;
  }
  if (!Object.values(RESULTS).includes(result)) throw new Error('Unknown result');
  session.result = result;
  return {
    schemaVersion: 1, attemptId: id, userId: session.userId ?? userId,
    mixId: session.mixId ?? null,
    puzzleId: session.puzzleId, selectedTheme: session.selectedTheme ?? null,
    moveCount: session.moveCount ?? Math.ceil(session.solution.length / 2),
    allThemes: [...session.themes], rating: session.rating,
    result, errorCount: session.errors.length, hintCount: session.hintSteps.length,
    errorMoves: session.errors.map(item => ({...item})),
    durationMs: Math.max(0, now - session.startedAt),
    finishedAt: new Date(now).toISOString(), syncStatus: 'pending'
  };
}

/** The selected theme is the quota assignment, not a guess from API tags. */
export function attachTrainingContext(session, {userId, mixId, selectedTheme, moveCount}) {
  Object.assign(session, {userId, mixId, selectedTheme, moveCount});
  return session;
}

// Separate from legacy HTML usedPuzzles:* keys and terminal attempt records.
export function selectionStorageKey(userId, mixId) {
  return 'chessboard:selection:v1:' + encodeURIComponent(userId) + ':' + encodeURIComponent(mixId);
}
export function readSelectionState(storage, userId, mixId) {
  try {
    const value = JSON.parse(storage.getItem(selectionStorageKey(userId, mixId)) || 'null');
    return value?.schemaVersion === 1 && Array.isArray(value.usedIds) ? value : null;
  } catch (_error) { return null; }
}
export function saveSelectionState(storage, userId, mixId, state) {
  storage.setItem(selectionStorageKey(userId, mixId), JSON.stringify(state));
}

/** A segment per actual queued task, never per rejected candidate. */
export function batchProgress(queue, currentIndex) {
  const counts = {solved: 0, solved_with_errors: 0, failed: 0, skipped: 0, pending: 0};
  const segments = queue.map((entry, index) => {
    const result = entry.session?.result;
    const status = result && Object.values(RESULTS).includes(result) ? result : 'pending';
    counts[status]++;
    return {status, current: index === currentIndex && status === 'pending'};
  });
  return {segments, counts, completed: queue.length - counts.pending, total: queue.length};
}

/** All previous records remain valid; absent metadata stays unknown. */
export const STORAGE_KEY = 'chessboard:attempts:v1';
export function saveAttempt(storage, attempt) {
  const entries = readAttempts(storage);
  if (entries.some(entry => entry.attemptId === attempt.attemptId)) return false;
  entries.push(attempt);
  storage.setItem(STORAGE_KEY, JSON.stringify(entries));
  return true;
}
export function readAttempts(storage) {
  try {
    const records = JSON.parse(storage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(records) ? records : [];
  } catch (_error) { return []; }
}
