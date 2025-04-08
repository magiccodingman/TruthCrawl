import { showPopup } from './popupMenu.js';

(() => {
  console.log("[JSTNode] Showing popup");

  // Assign to global window directly
  window.JSTNodePopup = { showPopup };

  // 🟢 Trigger immediately
  showPopup();
})();
