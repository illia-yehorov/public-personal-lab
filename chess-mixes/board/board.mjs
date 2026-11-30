import {createMixSession, playUserMove, playOpponentMove,
  finishSession, saveAttempt, readAttempts, lastMoveOf, hintSquare, useHint,
  solutionFrames, frameLabel, RESULTS, attachTrainingContext, readSelectionState,
  saveSelectionState, batchProgress} from './core.mjs';
import {highlightLastMove, highlightSelection, clearSelection, highlightHint} from './highlights.mjs';

// The build copies shared modules into the standalone board directory.
import {createMixTraining} from './shared/mix-training.mjs';

const el = id => document.getElementById(id);
const message = (text, kind = '') => {
  el('message').textContent = text;
  el('message').dataset.kind = kind;
};
let Chess, Chessboard, COLOR, INPUT_EVENT_TYPE, MARKER_TYPE, board, session;
let generation = 0, busy = false, showingSolution = false, navigating = false;
let timeline = [], viewIndex = 0, hintedAt = null;
const isReviewing = () => Boolean(session && viewIndex < timeline.length - 1);
const currentFrame = () => timeline[viewIndex] || null;
let queue = [], queueIndex = -1, queueTarget = 0, queueNotice = '';
let catalog = [], ready = false, selectedMixId = '';
const trainings = new Map();
let activeUserId = 'papa';
const mixDataUrl = name => new URL('../data/' + encodeURIComponent(name), import.meta.url);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const formatTime = ms => `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

function controls() {
  const active = Boolean(session && !session.result && !busy && !navigating && !isReviewing());
  el('resign').disabled = !active;
  el('hint').disabled = !active || showingSolution;
  el('solution').disabled = !session || busy || showingSolution || navigating;
  el('skip').disabled = !active;
  el('next').disabled = !ready || busy || navigating || showingSolution || queueIndex + 1 >= queue.length;
  el('new-batch').disabled = !ready || busy || navigating || showingSolution || !selectedMixId;
  el('mix').disabled = !ready || busy || navigating || showingSolution;
  el('user').disabled = busy || navigating || showingSolution;
  renderBatchProgress();
  el('mix-notice').textContent = queueNotice;
  el('link').hidden = !session;
  if (session) el('link').href = `https://lichess.org/training/${encodeURIComponent(session.puzzleId)}`;
  const locked = !session || busy || showingSolution || navigating;
  el('prev-move').disabled = locked || viewIndex === 0;
  el('next-move').disabled = locked || viewIndex >= timeline.length - 1;
  el('live-move').disabled = locked || !isReviewing();
  el('move-list').querySelectorAll('button').forEach(button => { button.disabled = locked; });
}

const progressLabels = {solved: 'Решено', solved_with_errors: 'С ошибками',
  failed: 'Не решено', skipped: 'Пропущено', pending: 'Ожидает'};
function renderBatchProgress() {
  const progress = batchProgress(queue, queueIndex);
  const {counts, total, completed} = progress;
  el('mix-progress').textContent = total
    ? `Задача ${Math.max(1, queueIndex + 1)} из ${total} · завершено ${completed}`
      + (total < queueTarget ? ` (из ${queueTarget} запрошенных)` : '')
    : 'Подборка ещё не сформирована.';
  const bar = el('batch-bar');
  bar.hidden = !total;
  bar.replaceChildren();
  bar.setAttribute('aria-label', `Завершено ${completed} из ${total}`);
  for (const [index, segment] of progress.segments.entries()) {
    const cell = document.createElement('span');
    cell.className = 'batch-segment ' + segment.status + (segment.current ? ' current' : '');
    cell.title = `Задача ${index + 1}: ${progressLabels[segment.status]}`;
    cell.setAttribute('aria-label', cell.title);
    bar.appendChild(cell);
  }
  el('batch-legend').textContent = total
    ? Object.entries(counts).map(([status, count]) => progressLabels[status] + ': ' + count).join(' · ')
    : '';
}

function renderMoves() {
  const list = el('move-list');
  list.replaceChildren();
  timeline.forEach((frame, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.index = String(index);
    button.className = 'move-chip' + (viewIndex === index ? ' selected-move' : '');
    button.textContent = frameLabel(frame, index);
    button.title = index === 0 ? 'Позиция в начале задачи' : `Посмотреть ход ${button.textContent}`;
    button.setAttribute('aria-current', viewIndex === index ? 'step' : 'false');
    list.appendChild(button);
  });
  el('moves-caption').textContent = isReviewing()
    ? 'Просмотр истории. Вернись к последнему ходу, чтобы продолжить решение.'
    : 'Нажми на ход, чтобы посмотреть позицию. Это не отменяет сделанные ходы.';
  controls();
}

async function navigateTo(index) {
  if (!session || busy || showingSolution || navigating || !Number.isInteger(index)
      || index < 0 || index >= timeline.length) return;
  navigating = true;
  board.disableMoveInput();
  clearSelection(board, MARKER_TYPE);
  highlightHint(board, MARKER_TYPE, null);
  el('promotion').hidden = true;
  viewIndex = index;
  controls();
  try {
    const frame = currentFrame();
    await board.setPosition(frame.fen, false);
    highlightLastMove(board, MARKER_TYPE, frame.uci);
    renderMoves();
    renderStatus();
    if (!isReviewing() && !session.result) {
      board.enableMoveInput(onMove, session.playerColor === 'w' ? COLOR.white : COLOR.black);
      if (hintedAt === session.nextIndex) highlightHint(board, MARKER_TYPE, hintSquare(session));
    }
  } catch (error) {
    message(`Не удалось показать ход: ${error.message}`, 'error');
  } finally {
    navigating = false;
    controls();
  }
}

function showHint() {
  if (!session || session.result || busy || navigating || showingSolution || isReviewing()) return;
  const square = useHint(session);
  if (!square) return;
  hintedAt = session.nextIndex;
  clearSelection(board, MARKER_TYPE);
  highlightHint(board, MARKER_TYPE, square);
  message('Подсказка: отмечена фигура, которой нужно ходить. Направление хода пока скрыто.', 'info');
}
function renderStatus() {
  el('mistakes').textContent = String(session?.errors.length || 0);
  el('position').textContent = session
    ? isReviewing() ? `Просмотр ${viewIndex}/${timeline.length - 1}` : `Ход ${Math.floor(session.nextIndex / 2) + 1}`
    : '—';
  const color = session?.playerColor === 'w' ? 'белых' : 'чёрных';
  el('side-label').textContent = session ? `Ты играешь за ${color}` : 'Нет активной задачи';
  el('side-disc').dataset.color = session?.playerColor || 'none';
  const moving = session ? (session.game.turn() === 'w' ? 'белых' : 'чёрных') : null;
  el('turn').textContent = !session ? '—' : isReviewing() ? 'Просмотр ходов — вернись к текущей позиции'
    : session.result ? 'Задача завершена'
    : session.nextIndex % 2 === 0 ? `Ход ${moving} — найди лучший ход`
      : `Ход ${moving} — соперник отвечает`;
  el('task').textContent = session ? `#${session.puzzleId} · рейтинг ${session.rating}` : 'Нет активной задачи';
  el('timer').textContent = session ? formatTime((session.resultAt ?? Date.now()) - session.startedAt) : '00:00';
  controls();
}
function renderHistory() {
  const history = readAttempts(localStorage).filter(item => item?.userId === activeUserId);
  const items = history.slice(-8).reverse();
  el('history').replaceChildren();
  const labels = {solved: 'Решил', solved_with_errors: 'Решил с ошибками', failed: 'Не решил', skipped: 'Пропустил'};
  for (const item of items) {
    const li = document.createElement('li');
    const mix = catalog.find(entry => entry.mixId === item.mixId);
    const theme = item.selectedTheme;
    const context = item.mixId
      ? ` · ${mix?.name || item.mixId}${theme ? ' / ' + theme : ''}` : '';
    li.textContent = `#${item.puzzleId}${context} · ${labels[item.result] || item.result} · ${item.errorCount} ошибок · ${formatTime(item.durationMs)}`;
    el('history').append(li);
  }
  el('history-empty').hidden = Boolean(items.length);
}
function finish(result) {
  if (!session || session.result) return;
  const now = Date.now();
  const record = finishSession(session, result, activeUserId, crypto.randomUUID(), now);
  session.resultAt = now;
  board.disableMoveInput();
  clearSelection(board, MARKER_TYPE);
  highlightHint(board, MARKER_TYPE, null);
  hintedAt = null;
  let saved = true;
  try {
    saveAttempt(localStorage, record);
  } catch (_error) {
    saved = false;
  }
  renderHistory();
  const labels = {solved: record.hintCount ? 'Решено с подсказкой.' : 'Решено с первой попытки!',
    solved_with_errors: 'Решено с ошибками.', failed: 'Задача не решена.', skipped: 'Задача пропущена.'};
  message(`${labels[record.result]} Ошибок: ${record.errorCount}, подсказок: ${record.hintCount}. Время: ${formatTime(record.durationMs)}.`
    + (saved ? '' : ' Результат не сохранён в браузере.'), saved ? (record.result === 'solved' ? 'success' : 'info') : 'error');
  renderStatus();
}
async function updatePosition(animated = true) {
  timeline = session.frames;
  viewIndex = timeline.length - 1;
  await board.setPosition(session.game.fen(), animated);
  highlightLastMove(board, MARKER_TYPE, lastMoveOf(session));
  renderMoves();
  renderStatus();
}
async function userMove(from, to, promotion) {
  if (!session || session.result || busy) return;
  const myGeneration = generation;
  const result = playUserMove(session, from, to, promotion);
  if (result.kind === 'illegal') { message('Недопустимый ход.', 'error'); return; }
  if (result.kind === 'wrong') {
    message(`Неверный ход. Ошибок: ${result.errors}. Попробуй ещё раз.`, 'error');
    renderStatus();
    return;
  }
  if (result.kind === 'blocked') return;
  hintedAt = null;
  highlightHint(board, MARKER_TYPE, null);
  busy = true;
  controls();
  try {
    await updatePosition();
    if (myGeneration !== generation) return;
    if (result.kind === 'complete') {
      finish(RESULTS.solved);
    } else {
      message('Верно! Соперник отвечает…', 'success');
      await pause(350);
      if (myGeneration !== generation) return;
      playOpponentMove(session);
      await updatePosition();
      if (session.nextIndex === session.solution.length) finish(RESULTS.solved);
      else message('Твой ход.');
    }
  } catch (error) {
    message(`Ошибка воспроизведения: ${error.message}`, 'error');
  } finally {
    if (myGeneration === generation) {
      busy = false;
      if (!session.result && !isReviewing()) board.enableMoveInput(onMove, session.playerColor === 'w' ? COLOR.white : COLOR.black);
      controls();
    }
  }
}
function choosePromotion(from, to) {
  const valid = session.game.moves({square: from, verbose: true}).filter(move => move.to === to && move.promotion);
  if (!valid.length) return false;
  el('promotion').hidden = false;
  el('promotion').querySelectorAll('button[data-piece]').forEach(button => {
    button.disabled = !valid.some(move => move.promotion === button.dataset.piece);
  });
  el('promotion').querySelector('button:not([disabled])')?.focus();
  el('promotion').dataset.from = from;
  el('promotion').dataset.to = to;
  return true;
}
function onMove(event) {
  if (event.type === INPUT_EVENT_TYPE.moveInputStarted) {
    const active = session && !session.result && !busy && !showingSolution && !navigating && !isReviewing();
    const moves = active ? session.game.moves({square: event.squareFrom, verbose: true}) : [];
    const selected = highlightSelection(board, MARKER_TYPE, event.squareFrom, moves);
    if (selected && el('message').textContent === 'Недопустимый ход.') {
      message('Фигура выбрана — выбери клетку для хода.');
    }
    return selected;
  }
  if (event.type === INPUT_EVENT_TYPE.validateMoveInput) {
    const {squareFrom: from, squareTo: to} = event;
    clearSelection(board, MARKER_TYPE);
    // Let the board revert the attempted drag; update it from chess.js instead.
    event.chessboard.state.moveInputProcess.then(() => {
      if (!session || session.result || busy || showingSolution || navigating || isReviewing()) return;
      if (!choosePromotion(from, to)) void userMove(from, to);
    });
    return false;
  }
  if (event.type === INPUT_EVENT_TYPE.moveInputFinished) {
    clearSelection(board, MARKER_TYPE);
  }
}
async function showSolution() {
  if (!session || showingSolution || busy) return;
  if (!session.result) finish(RESULTS.failed);
  const myGeneration = generation;
  showingSolution = true;
  controls();
  el('promotion').hidden = true;
  timeline = solutionFrames(session, Chess);
  viewIndex = 0;
  renderMoves();
  try {
    await board.setPosition(timeline[0].fen, false);
    if (myGeneration !== generation) return;
    highlightLastMove(board, MARKER_TYPE, timeline[0].uci);
    message('Показываю эталонное решение…');
    for (let index = 1; index < timeline.length; index++) {
      await pause(650);
      if (myGeneration !== generation) return;
      viewIndex = index;
      await board.setPosition(timeline[index].fen, true);
      if (myGeneration !== generation) return;
      highlightLastMove(board, MARKER_TYPE, timeline[index].uci);
      renderMoves();
    }
    if (myGeneration === generation) message('Решение показано. Теперь можно листать все ходы.');
  } finally {
    if (myGeneration === generation) { showingSolution = false; controls(); }
  }
}
function resetPosition() {
  generation++;
  session = null;
  timeline = [];
  viewIndex = 0;
  hintedAt = null;
  showingSolution = false;
  el('promotion').hidden = true;
  board?.disableMoveInput();
  clearSelection(board, MARKER_TYPE);
  highlightHint(board, MARKER_TYPE, null);
  highlightLastMove(board, MARKER_TYPE, null);
  renderMoves();
  renderStatus();
}

async function showQueuedPuzzle() {
  if (queueIndex + 1 >= queue.length) return;
  const entry = queue[++queueIndex];
  const candidate = attachTrainingContext(entry.session, {
    userId: activeUserId, mixId: selectedMixId, selectedTheme: entry.theme, moveCount: entry.moveCount
  });
  session = candidate;
  timeline = candidate.frames;
  viewIndex = 0;
  await board.setOrientation(candidate.playerColor === 'w' ? COLOR.white : COLOR.black);
  await board.setPosition(candidate.fen, false);
  candidate.startedAt = Date.now(); // Do not count the batch's preflight time.
  highlightLastMove(board, MARKER_TYPE, lastMoveOf(candidate));
  board.enableMoveInput(onMove, candidate.playerColor === 'w' ? COLOR.white : COLOR.black);
  message('Твой ход. Найди лучший ход.');
  renderMoves();
  renderStatus();
}

async function nextPuzzle() {
  if (!ready || busy || navigating || showingSolution || queueIndex + 1 >= queue.length) return;
  if (session && !session.result) finish(RESULTS.skipped);
  busy = true;
  resetPosition();
  try {
    await showQueuedPuzzle();
  } catch (error) {
    resetPosition();
    message(`Не удалось показать задачу: ${error.message}`, 'error');
  } finally {
    busy = false;
    controls();
  }
}

async function loadCatalog() {
  const response = await fetch(mixDataUrl('catalog.json'), {cache: 'no-store'});
  if (!response.ok) throw new Error('Каталог солянок недоступен. Сгенерируй и опубликуй солянки.');
  const entries = await response.json();
  if (!Array.isArray(entries)) throw new Error('Некорректный каталог солянок.');
  catalog = entries.filter(entry => typeof entry?.mixId === 'string'
    && /^[0-9]+-[a-zA-Z0-9_-]+$/.test(entry.mixId)
    && entry.file === entry.mixId + '.json' && typeof entry.name === 'string');
  el('mix').replaceChildren();
  for (const entry of catalog) {
    const option = document.createElement('option');
    option.value = entry.mixId;
    option.textContent = entry.mixId.split('-')[0] + '. ' + entry.name;
    el('mix').appendChild(option);
  }
  if (!catalog.length) throw new Error('Нет сгенерированных JSON. Запусти chess-generate.bat.');
  selectedMixId = catalog[0].mixId;
  el('mix').value = selectedMixId;
}

async function newBatch() {
  if (!ready || busy || navigating || showingSolution || !selectedMixId) return;
  if ([...trainings.values()].some(item => item.training.isRateLimited())) {
    message('Лимит Lichess API. Повтори подбор через минуту.', 'error');
    return;
  }
  if (session && !session.result) finish(RESULTS.skipped);
  busy = true;
  queue = []; queueIndex = -1; queueTarget = 0; queueNotice = '';
  resetPosition();
  message('Загружаю солянку…');
  try {
    const trainingKey = JSON.stringify([activeUserId, selectedMixId]);
    let item = trainings.get(trainingKey);
    if (!item) {
      const entry = catalog.find(value => value.mixId === selectedMixId);
      if (!entry) throw new Error('Солянка отсутствует в каталоге.');
      const response = await fetch(mixDataUrl(entry.file), {cache: 'no-store'});
      if (!response.ok) throw new Error('JSON солянки недоступен. Перегенерируй её.');
      const data = await response.json();
      if (data.mixId !== selectedMixId) throw new Error('Неверный ID солянки.');
      item = {data, training: createMixTraining(data, {
        selectionState: readSelectionState(localStorage, activeUserId, selectedMixId)
      })};
      trainings.set(trainingKey, item);
    }
    queueTarget = item.data.puzzlesPerClick;
    const result = await item.training.buildQueue({
      prepare: (apiData, details) => createMixSession(apiData, details, Chess),
      onProgress: (approved, total, attempts) =>
        message(`Подобрано ${approved} из ${total}. Проверяется кандидат ${attempts}…`)
    });
    queue = result.entries;
    queueNotice = result.reason || '';
    try {
      saveSelectionState(localStorage, activeUserId, selectedMixId, item.training.selectionState());
    } catch (_error) {
      queueNotice += (queueNotice ? ' ' : '') + 'История выбора не сохранена в браузере.';
    }
    if (!queue.length) {
      message(queueNotice || 'Нет подходящих задач.', 'error');
      return;
    }
    await showQueuedPuzzle();
  } catch (error) {
    resetPosition();
    message(`Не удалось сформировать подборку: ${error.message}`, 'error');
  } finally {
    busy = false;
    controls();
  }
}

async function init() {
  const savedUser = localStorage.getItem('chessboard:user:v1');
  activeUserId = savedUser === 'lekha' ? 'lekha' : 'papa';
  el('user').value = activeUserId;
  el('user').addEventListener('change', () => {
    if (busy || navigating || showingSolution) { el('user').value = activeUserId; return; }
    const nextUser = el('user').value;
    if (nextUser === activeUserId) return;
    if (session && !session.result) finish(RESULTS.skipped);
    activeUserId = nextUser;
    queue = []; queueIndex = -1; queueTarget = 0; queueNotice = '';
    resetPosition();
    try { localStorage.setItem('chessboard:user:v1', activeUserId); } catch (_error) {}
    renderHistory();
    message('Игрок изменён. Нажми «Новая подборка».');
  });
  el('next').addEventListener('click', () => void nextPuzzle());
  el('new-batch').addEventListener('click', () => void newBatch());
  el('mix').addEventListener('change', () => {
    if (busy || navigating || showingSolution) return;
    if (session && !session.result) finish(RESULTS.skipped);
    selectedMixId = el('mix').value;
    queue = []; queueIndex = -1; queueTarget = 0; queueNotice = '';
    resetPosition();
    message('Выбрана солянка. Нажми «Новая подборка».');
  });
  el('hint').addEventListener('click', showHint);
  el('prev-move').addEventListener('click', () => void navigateTo(viewIndex - 1));
  el('next-move').addEventListener('click', () => void navigateTo(viewIndex + 1));
  el('live-move').addEventListener('click', () => void navigateTo(timeline.length - 1));
  el('move-list').addEventListener('click', event => {
    const button = event.target.closest('button[data-index]');
    if (button) void navigateTo(Number(button.dataset.index));
  });
  el('skip').addEventListener('click', () => { finish(RESULTS.skipped); });
  el('resign').addEventListener('click', () => { finish(RESULTS.failed); });
  el('solution').addEventListener('click', () => void showSolution());
  el('promotion').addEventListener('click', event => {
    const choice = event.target.closest('button[data-piece]');
    if (!choice) return;
    const {from, to} = el('promotion').dataset;
    el('promotion').hidden = true;
    void userMove(from, to, choice.dataset.piece);
  });
  el('cancel-promotion').addEventListener('click', () => { el('promotion').hidden = true; });
  setInterval(() => { if (session) renderStatus(); }, 1000);
  renderHistory();
  try {
    const [chessModule, boardModule, markerModule] = await Promise.all([
      import('https://cdn.jsdelivr.net/npm/chess.js@1.4.0/dist/esm/chess.js'),
      import('https://cdn.jsdelivr.net/npm/cm-chessboard@8.15.7/src/Chessboard.js'),
      import('https://cdn.jsdelivr.net/npm/cm-chessboard@8.15.7/src/extensions/markers/Markers.js')
    ]);
    Chess = chessModule.Chess;
    ({Chessboard, COLOR, INPUT_EVENT_TYPE} = boardModule);
    const {Markers} = markerModule;
    MARKER_TYPE = markerModule.MARKER_TYPE;
    board = new Chessboard(el('board'), {
      position: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', orientation: COLOR.white,
      assetsUrl: 'https://cdn.jsdelivr.net/npm/cm-chessboard@8.15.7/assets/',
      style: {pieces: {file: 'pieces/standard.svg'}, animationDuration: 220},
      extensions: [{class: Markers, props: {autoMarkers: null}}]
    });
    await loadCatalog();
    renderHistory();
    ready = true;
    busy = false;
    controls();
    message('Выбери солянку и нажми «Новая подборка».');
  } catch (error) {
    message(`Не удалось запустить доску: ${error.message}`, 'error');
  }
}
controls();
void init();
