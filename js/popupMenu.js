import { createLogger } from './helpers/logTools.js';
import { siteMapSearch, crawlSiteLinks } from './helpers/siteCrawl.js';

export async function showPopup() {
  console.log("[JSTNode] Showing popup");

  const existing = document.getElementById("jstnode-overlay");
  if (existing) {
    console.log("⚠️ Removing stale overlay.");
    existing.remove(); // 💣 forcefully remove anything left hanging
  }
  

  const overlay = document.createElement("div");
  overlay.id = "jstnode-overlay";
  overlay.style = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    background: rgba(0,0,0,0.7);
    z-index: 999999;
    display: flex;
    align-items: center;
    justify-content: center;
  `;

  const panel = document.createElement("div");
  panel.style = `
    background: white;
    border-radius: 8px;
    padding: 20px;
    width: 500px;
    max-height: 80vh;
    overflow-y: auto;
    font-family: sans-serif;
    box-shadow: 0 0 30px rgba(0,0,0,0.5);
    position: relative;
  `;

  const closeBtn = document.createElement("button");
  closeBtn.innerText = "✖";
  closeBtn.style = `
    position: absolute;
    top: 10px;
    right: 10px;
    border: none;
    background: transparent;
    font-size: 18px;
    cursor: pointer;
  `;
  closeBtn.onclick = () => {
    const overlay = document.getElementById("jstnode-overlay");
    if (overlay) {
      overlay.remove();
      console.log("[JSTNode] Scan canceled by user.");
    }
  
    const oldScript = document.getElementById("sayouSeoScript");
    if (oldScript) {
      oldScript.remove();
      console.log("[JSTNode] Script tag removed so it can be reloaded next time.");
    }
  
    // Optionally, you could also clear the global assignment:
    delete window.JSTNodePopup;
  };
  

  const title = document.createElement("h2");
  title.innerText = "🔍 JSTNode SEO Scanner Running...";
  title.style = "margin-top: 0;";

  const logBox = document.createElement("div");
  logBox.id = "jstnode-log";
  logBox.style = `
    font-size: 14px;
    background: #f6f6f6;
    border: 1px solid #ccc;
    padding: 10px;
    margin-top: 10px;
    max-height: 300px;
    overflow-y: auto;
    white-space: pre-wrap;
  `;

  panel.appendChild(closeBtn);
  panel.appendChild(title);
  panel.appendChild(logBox);
  overlay.appendChild(panel);
  document.body.appendChild(overlay);

  // Start the crawl
  const log = createLogger(logBox);
  log("🌐 Starting crawl... Checking for sitemap...");
  
  const urls = await siteMapSearch(log);
  log(`✅ Found ${urls.length} URLs from sitemap!`);
  
  const startTime = performance.now();
  
  const results = await crawlSiteLinks(log, 25, 6, urls);
  
  const endTime = performance.now();
  const duration = ((endTime - startTime) / 1000).toFixed(2);
  

  log(`✅ Crawled ${results} URLs successfully!`);
  log(`⏱️ Crawl completed in ${duration} seconds.`);
}
