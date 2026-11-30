// Shared selection logic for a prepared mix payload. No browser or network APIs.
// The caller owns settings, used-ID history and balance counts. Selection methods
// read explicit state; selectNextPuzzle and recordApproved mutate caller-owned state.
export function createMixEngine(appData) {
    const { puzzles, themeWeights, moveWeights, validationData } = appData;
    const themes = Object.keys(themeWeights).filter(
        theme => (themeWeights[theme] || 0) > 0
    );

    // Exclude move counts without puzzles in positive-weight themes.
    const moveCounts = Object.keys(moveWeights)
        .map(Number)
        .filter(count => moveWeights[count] > 0
            && themes.some(theme =>
                (puzzles[theme]?.[count] || []).length > 0
            )
        );

    const themeById = new Map(appData.themes.map(theme => [theme.id, theme]));
    const ratingOf = theme => theme.rating || {min: appData.ratingMin, max: appData.ratingMax};
    const movesOf = theme => theme.moves || {min: Math.min(...moveCounts), max: Math.max(...moveCounts)};
    const allMoves = [...moveCounts].sort((a, b) => a - b);
    const globalRatingBounds = {
        min: Math.min(...appData.themes.map(theme => ratingOf(theme).min)),
        max: Math.max(...appData.themes.map(theme => ratingOf(theme).max))
    };
    const filterSignature = JSON.stringify({
        themes: appData.themes.map(theme => [theme.id, theme.weight, ratingOf(theme), movesOf(theme)]),
        moves: allMoves.map(count => [count, moveWeights[count]])
    });
    const defaultFilters = () => ({
        weight: null, rating: {...globalRatingBounds}, moves: [...allMoves]
    });
    function allowedMoves(theme) {
        const bounds = movesOf(theme);
        return allMoves.filter(count => count >= bounds.min && count <= bounds.max);
    }
    function isWeight(value) {
        return typeof value === "number" && Number.isFinite(value)
            && value >= 0.1 && value <= 5 && Math.abs(value * 10 - Math.round(value * 10)) < 1e-8;
    }
    function isRange(value, bounds) {
        return value && Number.isInteger(value.min) && Number.isInteger(value.max)
            && value.min <= value.max && value.min >= bounds.min && value.max <= bounds.max;
    }
    function isMoves(value, allowed) {
        return Array.isArray(value)
            && value.every(item => Number.isInteger(item) && allowed.includes(item));
    }
    function validOverride(value, theme) {
        return value && typeof value.enabled === "boolean" && isWeight(value.weight)
            && isRange(value.rating, ratingOf(theme))
            && isMoves(value.moves, allowedMoves(theme));
    }
    function validSavedFilters(saved) {
        return Boolean(saved?.signature === filterSignature && saved.global
            && (saved.global.weight === null || isWeight(saved.global.weight))
            && isRange(saved.global.rating, globalRatingBounds)
            && isMoves(saved.global.moves, allMoves)
            && saved.overrides && typeof saved.overrides === "object"
            && !Array.isArray(saved.overrides)
            && Object.entries(saved.overrides).every(([id, value]) =>
                themeById.has(id) && validOverride(value, themeById.get(id))));
    }
    function defaultOverride(theme) {
        return {
            enabled: false,
            weight: Math.min(5, Math.max(0.1, Number(theme.weight) || 1)),
            rating: {...ratingOf(theme)},
            moves: allowedMoves(theme)
        };
    }
    function resolveFilters(themeId, globalFilters, themeOverrides) {
        const theme = themeById.get(themeId);
        const override = themeOverrides[themeId];
        if (override?.enabled) return override;
        const bounds = ratingOf(theme);
        return {
            weight: globalFilters.weight === null ? theme.weight : globalFilters.weight,
            rating: {
                min: Math.max(bounds.min, globalFilters.rating.min),
                max: Math.min(bounds.max, globalFilters.rating.max)
            },
            moves: globalFilters.moves.filter(count => allowedMoves(theme).includes(count))
        };
    }
    function poolIds(themeId, filteredPools) {
        return allMoves.flatMap(count => filteredPools[themeId]?.[count] || []);
    }
    function filterPools(globalFilters, themeOverrides, selectedThemes) {
        const unique = new Set();
        const filteredPools = {};
        for (const theme of appData.themes) {
            const filters = resolveFilters(theme.id, globalFilters, themeOverrides);
            filteredPools[theme.id] = {};
            for (const count of allMoves) {
                const ids = (puzzles[theme.id]?.[count] || []).filter(id => {
                    const rating = validationData?.[id]?.[0];
                    return filters.moves.includes(count) && Number.isFinite(rating)
                        && rating >= filters.rating.min && rating <= filters.rating.max;
                });
                filteredPools[theme.id][count] = ids;
                if (selectedThemes.has(theme.id)) ids.forEach(id => unique.add(id));
            }
        }
        return { filteredPools, unique };
    }

    function relativeWeights(selectedThemes, filteredPools, globalFilters, themeOverrides) {
        const shareWeights = appData.themes.map(theme => {
            const weight = resolveFilters(theme.id, globalFilters, themeOverrides).weight;
            return selectedThemes.has(theme.id) && poolIds(theme.id, filteredPools).length > 0
                && weight > 0 ? weight : 0;
        });
        const shareTotal = shareWeights.reduce((sum, weight) => sum + weight, 0);
        return { shareWeights, shareTotal };
    }

    function restoreCounts(keys, signature, saved) {
        if (saved?.signature === signature && keys.every(key =>
            Number.isSafeInteger(saved.counts?.[key]) && saved.counts[key] >= 0)) {
            return { ...saved.counts };
        }
        return Object.fromEntries(keys.map(key => [key, 0]));
    }

    function moveBalance({ selectedThemes, filteredPools, globalFilters, themeOverrides }, saved) {
        const activeThemes = themes.filter(theme => selectedThemes.has(theme));
        const activeMoveCounts = allMoves.filter(count => activeThemes.some(theme =>
            (filteredPools[theme]?.[count] || []).length > 0
        ));
        const signature = JSON.stringify({
            themes: activeThemes,
            moves: activeMoveCounts.map(count => [count, moveWeights[count]]),
            globalFilters, themeOverrides
        });
        return { activeMoveCounts, signature, counts: restoreCounts(activeMoveCounts, signature, saved) };
    }

    function themeBalance({ selectedThemes, filteredPools, globalFilters, themeOverrides }, saved) {
        const active = themes.filter(theme => selectedThemes.has(theme)
            && poolIds(theme, filteredPools).length > 0
            && resolveFilters(theme, globalFilters, themeOverrides).weight > 0);
        const signature = JSON.stringify(active.map(theme =>
            [theme, resolveFilters(theme, globalFilters, themeOverrides).weight]));
        return { signature, counts: restoreCounts(active, signature, saved) };
    }

    // Commit approved slots only. Null balance objects mean settings changed mid-batch.
    function recordApproved({ approved, order, pools, used, moveUsage, themeUsage }) {
        const selected = approved.filter(Boolean);
        const previouslyUsed = new Set(used);
        approved.forEach((entry, slot) => {
            if (!entry || !previouslyUsed.has(entry.id)) return;
            for (const id of pools[entry.theme]?.[order[slot]] || []) used.delete(id);
        });
        selected.forEach(entry => used.add(entry.id));
        if (moveUsage) approved.forEach((entry, slot) => {
            if (entry) moveUsage[order[slot]]++;
        });
        if (themeUsage) selected.forEach(entry => {
            if (Object.hasOwn(themeUsage, entry.theme)) themeUsage[entry.theme]++;
        });
        return selected;
    }

    function selection({ selectedThemes, filteredPools, globalFilters, themeOverrides,
        activeMoveCounts, themeUsage, used }) {
        const effectiveFilters = theme => resolveFilters(theme, globalFilters, themeOverrides);
        const candidateIds = theme => poolIds(theme, filteredPools);
        function randomItem(array) {
            return array[
                Math.floor(
                    Math.random()
                    * array.length
                )
            ];
        }

        // Give each slot to the move count furthest behind its ideal cumulative
        // weighted share. Break ties randomly; quotas remain integer and balanced.
        function buildMoveQuota(batchSize, previousUsage) {
            const counts = { ...previousUsage };
            const quota = Object.fromEntries(
                activeMoveCounts.map(count => [count, 0])
            );
            const totalWeight = activeMoveCounts.reduce(
                (sum, count) => sum + moveWeights[count], 0
            );
            let total = activeMoveCounts.reduce(
                (sum, count) => sum + counts[count], 0
            );

            for (let slot = 0; slot < batchSize; slot++) {
                const nextTotal = total + 1;
                const deficits = activeMoveCounts.map(count => ({
                    count,
                    value: nextTotal * moveWeights[count] / totalWeight
                        - counts[count]
                }));
                const largest = Math.max(
                    ...deficits.map(item => item.value)
                );
                const candidates = deficits.filter(
                    item => Math.abs(item.value - largest) < 1e-9
                );
                const chosen = randomItem(candidates).count;
                counts[chosen]++;
                quota[chosen]++;
                total++;
            }
            return quota;
        }

        function shuffleMoveQuota(quota) {
            const order = [];
            for (const count of activeMoveCounts) {
                for (let i = 0; i < quota[count]; i++) {
                    order.push(count);
                }
            }
            // Fisher-Yates: fixed counts, unpredictable positions.
            for (let i = order.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [order[i], order[j]] = [order[j], order[i]];
            }
            return order;
        }


        function shuffleItems(items) {
            const result = [...items];
            for (let i = result.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [result[i], result[j]] = [result[j], result[i]];
            }
            return result;
        }

        // For every theme, allocate floor(batchSize * weight / totalWeight) tasks.
        // The remaining tasks use systematic random rounding: a fractional share
        // of 0.5 gets one extra task with probability 50%, while totals stay exact.
        function buildThemeQuota(batchSize) {
            const active = themes.filter(theme => selectedThemes.has(theme)
                && effectiveFilters(theme).weight > 0 && candidateIds(theme).length > 0);
            const quota = Object.fromEntries(active.map(theme => [theme, 0]));
            const totalWeight = active.reduce(
                (sum, theme) => sum + effectiveFilters(theme).weight, 0
            );
            if (!totalWeight) return quota;
            // Across one-puzzle clicks, keep the cumulative theme proportions balanced.
            // A 10% theme gets one task over ten consecutive single requests.
            if (batchSize === 1) {
                const nextTotal = active.reduce(
                    (sum, theme) => sum + (themeUsage[theme] || 0), 0
                ) + 1;
                const deficits = active.map(theme => ({
                    theme, value: nextTotal * effectiveFilters(theme).weight / totalWeight
                        - (themeUsage[theme] || 0)
                }));
                const maxDeficit = Math.max(...deficits.map(entry => entry.value));
                const mostBehind = deficits.filter(entry =>
                    Math.abs(entry.value - maxDeficit) < 1e-9
                );
                quota[randomItem(mostBehind).theme] = 1;
                return quota;
            }
            let carry = Math.random();
            for (const theme of active) {
                let expected = batchSize * effectiveFilters(theme).weight / totalWeight;
                // Avoid 0.9999999999999999 becoming zero guaranteed tasks.
                if (Math.abs(expected - Math.round(expected)) < 1e-9) {
                    expected = Math.round(expected);
                }
                const guaranteed = Math.floor(expected);
                const fractional = expected - guaranteed;
                quota[theme] = guaranteed;
                carry += fractional;
                if (carry >= 1 - 1e-9) {
                    quota[theme]++;
                    carry -= 1;
                }
            }
            return quota;
        }

        // Match theme-quota "tickets" to the required move lengths. Augmenting
        // paths reserve scarce lengths instead of letting flexible themes consume
        // them first. If the two sets of quotas conflict, fill the remaining slots
        // with themes that actually have puzzles for those move lengths.
        function assignThemesToMoves(order, themeQuota) {
            const tickets = Object.entries(themeQuota).flatMap(([theme, count]) =>
                Array(count).fill(theme)
            );
            const assignedSlot = Array(tickets.length).fill(-1);
            const assignments = Array(order.length).fill(null);
            const candidates = order.map((moveCount, index) => ({
                index,
                options: tickets.reduce((total, theme) =>
                    total + Number((filteredPools[theme]?.[moveCount] || []).length > 0), 0)
            })).sort((a, b) => a.options - b.options);

            function match(slot, seen) {
                for (const ticketIndex of shuffleItems(tickets.map((_, index) => index))) {
                    const theme = tickets[ticketIndex];
                    if (seen.has(ticketIndex)
                        || !(filteredPools[theme]?.[order[slot]] || []).length) continue;
                    seen.add(ticketIndex);
                    const otherSlot = assignedSlot[ticketIndex];
                    if (otherSlot === -1 || match(otherSlot, seen)) {
                        assignedSlot[ticketIndex] = slot;
                        assignments[slot] = theme;
                        return true;
                    }
                }
                return false;
            }

            for (const { index } of candidates) match(index, new Set());
            const counts = Object.fromEntries(themes.map(theme => [theme, 0]));
            assignments.filter(Boolean).forEach(theme => counts[theme]++);
            for (let index = 0; index < assignments.length; index++) {
                if (assignments[index]) continue;
                const eligible = themes.filter(theme => selectedThemes.has(theme)
                    && effectiveFilters(theme).weight > 0
                    && (filteredPools[theme]?.[order[index]] || []).length > 0);
                if (!eligible.length) continue;
                // First minimize missing target quotas, then prefer higher weights.
                const deficit = Math.max(...eligible.map(theme =>
                    (themeQuota[theme] || 0) - counts[theme]
                ));
                const best = eligible.filter(theme =>
                    (themeQuota[theme] || 0) - counts[theme] === deficit
                );
                const chosen = weightedRandomBucket(best.map(theme => ({
                    theme, weight: effectiveFilters(theme).weight
                }))).theme;
                assignments[index] = chosen;
                counts[chosen]++;
            }
            return assignments;
        }

        // Match concrete puzzle IDs to all planned slots so overlapping themes do
        // not cause duplicate puzzles. Prefer IDs not used in previous batches.
        // Reserve approved IDs and avoid rejected theme/ID pairs. Replan remaining
        // slots together so overlapping pools stay unique and quotas remain fixed.
        function assignUniquePuzzleIds(order, assignments, rejected = new Set(),
            approved = [], pools = filteredPools) {
            const ids = Array(order.length).fill(null);
            const ownerById = new Map();
            approved.forEach((id, index) => {
                if (id) {
                    ids[index] = id;
                    ownerById.set(id, index);
                }
            });
            const sortedSlots = order.map((moveCount, index) => ({
                index, size: (pools[assignments[index]]?.[moveCount] || []).length
            })).filter(item => !approved[item.index]).sort((a, b) => a.size - b.size);

            function match(slot, seen) {
                const theme = assignments[slot];
                const pool = pools[theme]?.[order[slot]] || [];
                if (!pool.length) return false;
                const start = Math.floor(Math.random() * pool.length);
                for (let pass = 0; pass < 2; pass++) {
                    for (let offset = 0; offset < pool.length; offset++) {
                        const id = pool[(start + offset) % pool.length];
                        if (rejected.has(theme + ":" + id)
                            || seen.has(id) || Number(used.has(id)) !== pass) continue;
                        seen.add(id);
                        const previousSlot = ownerById.get(id);
                        if (previousSlot === undefined
                            || (!approved[previousSlot] && match(previousSlot, seen))) {
                            ownerById.set(id, slot);
                            ids[slot] = id;
                            return true;
                        }
                    }
                }
                return false;
            }

            for (const { index } of sortedSlots) {
                if (!match(index, new Set())) return null;
            }
            return ids;
        }

        function getAvailableBuckets(moveCount, selectedThisClick) {
            const buckets = [];
            for (const theme of themes) {
                if (!selectedThemes.has(theme)) continue;
                const available = (filteredPools[theme]?.[moveCount] || [])
                    .filter(id => !used.has(id) && !selectedThisClick.has(id));
                if (available.length > 0) {
                    buckets.push({
                        theme,
                        available,
                        weight: effectiveFilters(theme).weight
                    });
                }
            }
            return buckets;
        }

        function weightedRandomBucket(buckets) {
            const totalWeight = buckets.reduce(
                (sum, bucket) => sum + bucket.weight, 0
            );
            let value = Math.random() * totalWeight;
            for (const bucket of buckets) {
                value -= bucket.weight;
                if (value < 0) {
                    return bucket;
                }
            }
            return buckets[buckets.length - 1];
        }

        function selectNextPuzzle(moveCount, selectedThisClick, preferredTheme = null) {
            let buckets = getAvailableBuckets(moveCount, selectedThisClick);
            if (preferredTheme) buckets = buckets.filter(bucket => bucket.theme === preferredTheme);
            if (buckets.length === 0) {
                // Restart the used-ID cycle when the required move count runs out.
                // IDs already selected in this click still cannot repeat.
                const hasCandidate = themes.some(theme =>
                    selectedThemes.has(theme)
                    && (!preferredTheme || theme === preferredTheme)
                    && (filteredPools[theme]?.[moveCount] || [])
                        .some(id => !selectedThisClick.has(id))
                );
                if (!hasCandidate) {
                    return null;
                }
                // Reset only the exhausted active buckets, not unrelated history.
                for (const theme of themes) {
                    if (!selectedThemes.has(theme) || (preferredTheme && theme !== preferredTheme)) continue;
                    for (const id of filteredPools[theme]?.[moveCount] || []) {
                        used.delete(id);
                    }
                }
                buckets = getAvailableBuckets(moveCount, selectedThisClick);
                if (preferredTheme) buckets = buckets.filter(bucket => bucket.theme === preferredTheme);
            }
            if (buckets.length === 0) {
                return null;
            }
            const bucket = weightedRandomBucket(buckets);
            const id = randomItem(bucket.available);
            used.add(id);
            selectedThisClick.add(id);
            return { id, theme: bucket.theme,
                ratingRange: {...effectiveFilters(bucket.theme).rating} };
        }

        // Used only when there are too few distinct IDs for the global matching plan.
        // Prefer the planned theme and unused IDs, keeping the original move length.
        function fallbackCandidate(moveCount, preferredTheme, approved, rejected, pools, weights) {
            const acceptedIds = new Set(approved.filter(Boolean).map(entry => entry.id));
            function choices(theme) {
                return (pools[theme]?.[moveCount] || []).filter(id =>
                    !acceptedIds.has(id) && !rejected.has(theme + ":" + id)
                );
            }
            const preferred = preferredTheme && choices(preferredTheme).length
                ? [preferredTheme]
                : Object.keys(weights).filter(theme => weights[theme] > 0
                    && choices(theme).length);
            if (!preferred.length) return null;
            let buckets = preferred.map(theme => ({
                theme, weight: weights[theme], available: choices(theme)
            }));
            const unused = buckets.map(bucket => ({
                ...bucket, available: bucket.available.filter(id => !used.has(id))
            })).filter(bucket => bucket.available.length);
            if (unused.length) buckets = unused;
            const bucket = weightedRandomBucket(buckets);
            return { id: randomItem(bucket.available), theme: bucket.theme };
        }
        // Both interfaces use the same batch plan and candidate replacement.
        function planBatch(batchSize, moveUsage) {
            const order = shuffleMoveQuota(buildMoveQuota(batchSize, moveUsage));
            const themeQuota = buildThemeQuota(batchSize);
            const weights = Object.fromEntries(Object.keys(themeQuota).map(theme =>
                [theme, effectiveFilters(theme).weight]));
            const ranges = Object.fromEntries(Object.keys(themeQuota).map(theme =>
                [theme, {...effectiveFilters(theme).rating}]));
            const assignments = assignThemesToMoves(order, themeQuota);
            return { order, weights, ranges, assignments,
                approved: Array(order.length).fill(null), rejected: new Set(),
                maxAttempts: Math.max(10, Math.min(100, batchSize * 10)) };
        }

        function nextCandidate(plan, slot) {
            const {order, assignments, approved, rejected, weights} = plan;
            const planned = assignUniquePuzzleIds(order, assignments, rejected,
                approved.map(entry => entry?.id || null), filteredPools);
            return planned && planned[slot]
                ? {id: planned[slot], theme: assignments[slot]}
                : fallbackCandidate(order[slot], assignments[slot], approved,
                    rejected, filteredPools, weights);
        }

        return { buildMoveQuota, shuffleMoveQuota, buildThemeQuota, assignThemesToMoves,
            assignUniquePuzzleIds, selectNextPuzzle, fallbackCandidate, planBatch, nextCandidate };
    }

    return { themes, moveCounts, themeById, ratingOf, movesOf, allMoves, globalRatingBounds,
        filterSignature, defaultFilters, allowedMoves, validSavedFilters, defaultOverride,
        effectiveFilters: resolveFilters, candidateIds: poolIds, filterPools, relativeWeights,
        moveBalance, themeBalance, recordApproved, selection };
}
