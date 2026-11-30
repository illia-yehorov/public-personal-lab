// Shared Lichess transport and CSV snapshot validation. No DOM, storage or UI.
// Use one validator per training session to preserve the API cooldown.
// fetchPuzzle returns "loaded" for a retrieved response, not an approved task.
// inspectCandidate returns the original validation status and, on success,
// the full API response (game and puzzle) for immediate use by the board.
export function createPuzzleValidator(appData, {
    fetchPuzzleResponse = (...args) => globalThis.fetch(...args),
    now = () => Date.now()
} = {}) {
    const validationData = appData.validationData;
    let rateLimitedUntil = 0;

    function isRateLimited() {
        return now() < rateLimitedUntil;
    }

    // The Lichess API intentionally omits the generic "mate" tag, but keeps
    // its specific mateIn1..mateIn5 tags. Other themes must match exactly.
    function matchesExpectedTheme(expectedTheme, themes) {
        return themes.includes(expectedTheme)
            || (expectedTheme === "mate"
                && themes.some(theme => /^mateIn[1-5]$/.test(theme)));
    }

    // Compare the live API response with the CSV snapshot generated into this HTML.
    function comparePuzzle(id, expectedTheme, response, selectedRatingRange = null) {
        const expected = validationData?.[id];
        if (!expected) {
            return { status: "unknown", message: "Нет исходных данных для сравнения" };
        }
        const [originalRating, originalGame, originalLastMove, originalSolution] = expected;
        const puzzle = response?.puzzle;
        if (!puzzle || !Number.isFinite(puzzle.rating)
            || !Array.isArray(puzzle.solution) || !Array.isArray(puzzle.themes)) {
            return { status: "unknown", message: "Lichess вернул неполные данные" };
        }
        const problems = [];
        if (puzzle.id !== id) problems.push("другой ID");
        if (originalGame && response?.game?.id !== originalGame) {
            problems.push("изменилась исходная партия");
        }
        if (puzzle.lastMove != null && puzzle.lastMove !== originalLastMove) {
            problems.push("изменился начальный ход");
        }
        if (puzzle.solution.join(" ") !== originalSolution) {
            problems.push("изменилось решение");
        }
        if (!matchesExpectedTheme(expectedTheme, puzzle.themes)) {
            problems.push("нет ожидаемой темы " + expectedTheme);
        }
        const ratingRange = selectedRatingRange || appData.themes.find(
            theme => theme.id === expectedTheme
        )?.rating || { min: appData.ratingMin, max: appData.ratingMax };
        if (puzzle.rating < ratingRange.min || puzzle.rating > ratingRange.max) {
            problems.push("вне диапазона "
                + ratingRange.min + "–" + ratingRange.max);
        }
        const distance = puzzle.rating < ratingRange.min
            ? puzzle.rating - ratingRange.min
            : puzzle.rating > ratingRange.max ? puzzle.rating - ratingRange.max : 0;
        // A different puzzle ID cannot supply a valid rating for the requested one.
        const ratingCheck = puzzle.id === id ? {
            relation: distance < 0 ? "below" : distance > 0 ? "above" : "inside",
            deviation: distance
        } : null;
        const delta = puzzle.rating - originalRating;
        const ratingText = "рейтинг " + originalRating + " → " + puzzle.rating
            + " (" + (delta > 0 ? "+" : "") + delta + ")";
        if (problems.length > 0) {
            return { status: "invalid", message: ratingText + "; " + problems.join("; "), ratingCheck };
        }
        if (delta !== 0) {
            return { status: "ok", message: "Подходит; " + ratingText, ratingCheck };
        }
        return { status: "ok", message: "Совпадает с базой; " + ratingText, ratingCheck };
    }

    // Transport only: successful JSON retrieval is not yet puzzle approval.
    async function fetchPuzzle(id, signal) {
        if (signal?.aborted) {
            return { status: "unknown", message: "Настройки изменены; подбор остановлен", stop: true };
        }
        if (isRateLimited()) {
            return { status: "unknown", message: "Лимит Lichess: повтори позже", stop: true };
        }
        try {
            const result = await fetchPuzzleResponse(
                "https://lichess.org/api/puzzle/" + encodeURIComponent(id),
                { signal, credentials: "omit", cache: "no-store" }
            );
            if (signal?.aborted) {
                return { status: "unknown", message: "Настройки изменены; подбор остановлен", stop: true };
            }
            if (result.status === 429) {
                rateLimitedUntil = now() + 60000;
                return { status: "unknown", message: "Лимит Lichess (HTTP 429); подбор остановлен", stop: true };
            }
            if (result.status === 404) {
                return { status: "invalid", message: "Задача недоступна (HTTP 404)" };
            }
            if (!result.ok) {
                return { status: "unknown", message: "Ошибка API (HTTP " + result.status + "); подбор остановлен", stop: true };
            }
            const data = await result.json();
            if (signal?.aborted) {
                return { status: "unknown", message: "Настройки изменены; подбор остановлен", stop: true };
            }
            return { status: "loaded", data };
        } catch (_error) {
            return { status: "unknown", message: signal?.aborted
                ? "Настройки изменены; подбор остановлен"
                : "Нет ответа API (сеть или CORS); подбор остановлен", stop: true };
        }
    }

    async function inspectCandidate(id, theme, ratingRange, signal) {
        const loaded = await fetchPuzzle(id, signal);
        // Cancellation may happen between the transport and validation steps.
        if (signal?.aborted) {
            return { status: "unknown", message: "Настройки изменены; подбор остановлен", stop: true };
        }
        if (loaded.status !== "loaded") return loaded;
        const check = comparePuzzle(id, theme, loaded.data, ratingRange);
        return check.status === "ok" ? { ...check, data: loaded.data } : check;
    }

    return { fetchPuzzle, comparePuzzle, inspectCandidate, isRateLimited };
}
