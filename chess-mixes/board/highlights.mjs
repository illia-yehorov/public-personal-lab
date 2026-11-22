/** Marker helpers independent from the chessboard UI. */
const UCI_MOVE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

export function highlightLastMove(board, markerTypes, uci) {
  if (!board || !markerTypes) return;
  board.removeMarkers(markerTypes.square);
  if (!UCI_MOVE.test(uci || '')) return;
  board.addMarker(markerTypes.square, uci.slice(0, 2));
  board.addMarker(markerTypes.square, uci.slice(2, 4));
}

export function clearSelection(board, markerTypes) {
  if (!board || !markerTypes) return;
  board.removeMarkers(markerTypes.framePrimary);
  board.removeLegalMovesMarkers();
}

export function highlightSelection(board, markerTypes, square, moves) {
  if (!board || !markerTypes) return false;
  clearSelection(board, markerTypes);
  if (!Array.isArray(moves) || !moves.length) return false;
  board.addMarker(markerTypes.framePrimary, square);
  board.addLegalMovesMarkers(moves);
  return true;
}

/** Separate from the selected-piece frame, and only reveals the origin. */
export function highlightHint(board, markerTypes, square) {
  if (!board || !markerTypes) return;
  board.removeMarkers(markerTypes.circlePrimary);
  if (/^[a-h][1-8]$/.test(square || '')) {
    board.addMarker(markerTypes.circlePrimary, square);
  }
}
