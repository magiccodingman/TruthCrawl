(() => {
  if (window.JSTNodePopup?.showPopup) {
    console.log("[JSTNode] ✅ Reusing existing showPopup()");
    window.JSTNodePopup.showPopup();
    return;
  }

  console.log("[JSTNode] ⬇️ Injecting sayouSeoExtension.js...");
  const existingScript = document.getElementById("sayouSeoScript");
  if (existingScript) {
    console.log("[JSTNode] 🗑 Removing old script tag...");
    existingScript.remove();
  }
  
  const script = document.createElement("script");
  script.id = "sayouSeoScript"; // ← static ID
  script.src = chrome.runtime.getURL("seoTools/sayouSeoExtension.js") + `?v=${Date.now()}`;
  script.type = "module";
  
  script.setAttribute("data-jstnode-loaded", "true");

  script.onload = () => {
    console.log("[JSTNode] ✅ Script loaded via injection.");
    // 🚫 Don’t manually call showPopup — the script itself will run it
  };

  script.onerror = () => {
    console.error("❌ Failed to load sayouSeoExtension.js");
  };

  document.head.appendChild(script);
})();
