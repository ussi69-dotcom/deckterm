// Keeps a terminal's view on its newest output when the page's own layout
// changes the terminal's size: the answer chips or the "needs you" card
// coming and going, the extra keys, the on-screen keyboard, a rotation, a
// tile resized by IDE mode or by a second tile.
//
// Why the page needs this: xterm.js shows its lines in a scrolling box and
// reads the box's scroll position as the person's own scrolling. When the box
// grows before the terminal is fitted to it again (the chips go, the keyboard
// closes), the browser moves the scroll position to fit the new height, and
// xterm.js takes that move for the person scrolling up a few lines (xterm.js
// 5.3: Viewport._handleScroll asks for scrollLines with a negative count,
// which sets isUserScrolling). From then on the view stayed a few lines above
// the bottom and never followed the output again.
//
// "Following" here means: the view showed the newest screen (the buffer's
// viewportY is at its baseY) the last time the person or the output moved it
// while the terminal's size was settled. A size change the layout causes
// never changes it, and after the terminal is fitted again a following view
// goes back to the bottom. A person who scrolled up on purpose is not
// following and stays where they are, as before.
//
// app.js owns the wiring (TerminalManager.trackViewFollowing and
// keepViewFollowing); this file holds the pure decisions and is used at
// runtime through window.ViewFollow.

// The view shows the newest screen. A missing buffer counts as the bottom.
function isViewAtBottom(buffer) {
  if (!buffer) return true;
  return Number(buffer.viewportY) >= Number(buffer.baseY);
}

// The size of xterm.js's scrolling box (.xterm-viewport), or null.
function readBoxSize(box) {
  if (!box) return null;
  return {
    width: Number(box.offsetWidth) || 0,
    height: Number(box.offsetHeight) || 0,
  };
}

function sameSize(a, b) {
  return Boolean(a && b) && a.width === b.width && a.height === b.height;
}

// Whether a move of the view now comes from the person or the output (true),
// or from the browser fitting the scroll position to a new size (false): the
// box is not the size the terminal was last fitted to, or the frame right
// after that fit has not run yet.
function isLayoutSettled({ size = null, fittedSize = null, settling = false } = {}) {
  return !settling && sameSize(size, fittedSize);
}

// The view moved (a scroll of xterm.js's box). Is it following now? While the
// layout settles, the answer from before the size change stands.
function followingAfterMove({
  following = true,
  atBottom = true,
  size = null,
  fittedSize = null,
  settling = false,
} = {}) {
  if (!isLayoutSettled({ size, fittedSize, settling })) return following !== false;
  return Boolean(atBottom);
}

// After the terminal was fitted to its new size: does the view go back to the
// bottom? Only a following view that the size change left above it.
function shouldReturnToBottom({ following = true, atBottom = true } = {}) {
  return following !== false && !atBottom;
}

const ViewFollow = {
  isViewAtBottom,
  readBoxSize,
  isLayoutSettled,
  followingAfterMove,
  shouldReturnToBottom,
};

if (typeof window !== "undefined") {
  window.ViewFollow = ViewFollow;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = ViewFollow;
}
