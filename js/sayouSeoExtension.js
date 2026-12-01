import { showPopup } from './popupMenu.js';

// This bundle is injected directly into the extension's ISOLATED world.
// Re-evaluating it reopens the existing per-tab controller; it never starts a crawl.
showPopup();
