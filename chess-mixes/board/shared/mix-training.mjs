// Shared batch planning/validation adapter for sequential board training.
import {createMixEngine} from './mix-engine.mjs';
import {createPuzzleValidator} from './puzzle-validator.mjs';

export function createMixTraining(appData, options = {}) {
  if (!appData || typeof appData.mixId !== 'string' || !Array.isArray(appData.themes)
      || !appData.puzzles || !appData.validationData || !appData.puzzleDetails
      || !appData.themeWeights || !appData.moveWeights
      || !Number.isSafeInteger(appData.puzzlesPerClick) || appData.puzzlesPerClick < 1) {
    throw new Error('Некорректные данные солянки. Перегенерируй её.');
  }
  const engine = createMixEngine(appData);
  const globalFilters = engine.defaultFilters(), themeOverrides = {};
  const selectedThemes = new Set(engine.themes);
  const {filteredPools} = engine.filterPools(globalFilters, themeOverrides, selectedThemes);
  const state = {selectedThemes, filteredPools, globalFilters, themeOverrides};
  // Selection history is independent of attempt records and quota signatures.
  const saved = options.selectionState;
  const move = engine.moveBalance(state, saved?.moveBalance);
  const theme = engine.themeBalance(state, saved?.themeBalance);
  const used = new Set(Array.isArray(saved?.usedIds)
    ? saved.usedIds.filter(id => typeof id === 'string' && /^[A-Za-z0-9]{5,8}$/.test(id)) : []);
  const validator = createPuzzleValidator(appData, options);
  const selector = engine.selection({...state, activeMoveCounts: move.activeMoveCounts,
    themeUsage: theme.counts, used});
  let running = false;

  // prepare checks board compatibility before approval and returns the prepared session.
  // The queue is built from successful API responses only; no second fetch is needed.
  async function buildQueue({prepare, signal, onProgress = () => {}}) {
    if (running) throw new Error('Подбор уже выполняется.');
    if (validator.isRateLimited()) return {entries: [], reason: 'Лимит Lichess: повтори позже', attempts: 0};
    if (!move.activeMoveCounts.length) return {entries: [], reason: 'Нет подходящих задач.', attempts: 0};
    running = true;
    const plan = selector.planBatch(appData.puzzlesPerClick, move.counts);
    const {order, ranges, assignments, approved, rejected, maxAttempts} = plan;
    let attempts = 0, reason = '';
    try {
      for (let slot = 0; slot < order.length;) {
        if (signal?.aborted) { reason = 'Подбор остановлен.'; break; }
        if (attempts >= maxAttempts) { reason = 'Достигнут предел проверок API.'; break; }
        const candidate = selector.nextCandidate(plan, slot);
        if (!candidate) { reason = 'Не осталось подходящих уникальных кандидатов.'; break; }
        const {id, theme: selectedTheme} = candidate;
        attempts++;
        onProgress(slot, order.length, attempts);
        const check = await validator.inspectCandidate(id, selectedTheme, ranges[selectedTheme], signal);
        if (signal?.aborted) { reason = 'Подбор остановлен.'; break; }
        if (check.stop) { reason = check.message; break; }
        if (check.status === 'ok') {
          try {
            const session = prepare(check.data, appData.puzzleDetails[id]);
            assignments[slot] = selectedTheme;
            approved[slot] = {id, theme: selectedTheme, session, moveCount: order[slot]};
            slot++;
            continue;
          } catch (_error) {
            // A malformed or illegal board position is not a usable candidate.
          }
        }
        rejected.add(selectedTheme + ':' + id);
      }
      return {entries: approved.filter(Boolean), reason, attempts};
    } finally {
      engine.recordApproved({approved, order, pools: filteredPools, used,
        moveUsage: move.counts, themeUsage: theme.counts});
      running = false;
    }
  }
  function selectionState() {
    return {schemaVersion: 1, usedIds: [...used],
      moveBalance: {signature: move.signature, counts: {...move.counts}},
      themeBalance: {signature: theme.signature, counts: {...theme.counts}}};
  }
  return {buildQueue, selectionState, isRateLimited: validator.isRateLimited};
}
