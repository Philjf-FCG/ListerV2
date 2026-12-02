// Fills the Vinted "new item" form from a Lister listing. NEVER clicks the final
// "Upload"/"Post" button - only fills fields and, if present, clicks an explicit
// "save as draft" control. Vinted's DOM changes over time; adjust SELECTORS below
// if fields stop being found (check the console for warnings).
// The Lister server address and password come from the extension's options page; this
// script only names API paths and the background worker (background.js) does the fetching.
const SELECTORS = {
  title: 'input[name="title"], input[data-testid="title-input"]',
  description: 'textarea[name="description"], textarea[data-testid="description-input"]',
  price: 'input[name="price"], input[data-testid="price-input"]',
  photoInput: 'input[type="file"][accept*="image"], input[type="file"]',
  saveDraftButton: 'button[data-testid="save-draft-button"]',
  // Deliberately NOT targeting the publish/upload button - we never click it.
  // Shown only while the form has no photos, so its disappearance means Vinted took them.
  photoEmptyState: '[data-testid="media-upload-empty-state"]',
  photoDropzone: '[data-testid="dropzone"]',
};

const FORBIDDEN_BUTTON_TEXT = /\b(upload|publish|post item|list it)\b/i;

function setNativeValue(el, value) {
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter ? setter.call(el, value) : (el.value = value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function showBanner(text, { sticky = false, color = "#2f855a" } = {}) {
  const banner = document.createElement("div");
  banner.textContent = text;
  Object.assign(banner.style, {
    position: "fixed", top: "10px", right: "10px", zIndex: 999999,
    background: color, color: "white", padding: "10px 14px",
    borderRadius: "6px", fontFamily: "sans-serif", fontSize: "13px",
    boxShadow: "0 2px 8px rgba(0,0,0,0.2)", maxWidth: "320px",
  });
  banner.title = "Click to dismiss";
  banner.addEventListener?.("click", () => banner.remove());
  document.body.appendChild(banner);
  if (!sticky) setTimeout(() => banner.remove(), 8000);
}

function waitForElement(selector, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(selector);
    if (existing) return resolve(existing);
    const observer = new MutationObserver(() => {
      const el = document.querySelector(selector);
      if (el) {
        observer.disconnect();
        resolve(el);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Timed out waiting for ${selector}`));
    }, timeoutMs);
  });
}

function fetchPhotoAsFile(path, filename) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: "LISTER_FETCH_PHOTO", path }, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response?.ok) return reject(new Error(response?.error || "photo fetch failed"));
      const bytes = Uint8Array.from(atob(response.base64), (c) => c.charCodeAt(0));
      resolve(new File([bytes], filename, { type: response.mime || "image/jpeg" }));
    });
  });
}

async function waitUntil(predicate, timeoutMs, stepMs = 250) {
  for (let waited = 0; waited < timeoutMs; waited += stepMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

// Returns { ok, message } - the caller shows it, so a failure is never silent.
async function uploadPhotos(listing) {
  const expected = listing.photo_items?.length ?? 0;
  if (!expected) return { ok: false, message: "this listing has no photos saved in Lister" };

  let input;
  try {
    input = await waitForElement(SELECTORS.photoInput, 10000);
  } catch {
    return { ok: false, message: "Vinted's photo upload box wasn't found" };
  }

  const files = [];
  let fetchError = "";
  for (let i = 0; i < expected; i++) {
    try {
      files.push(await fetchPhotoAsFile(`/listings/${listing.id}/photos/${i}`, `photo-${i + 1}.jpg`));
    } catch (err) {
      fetchError = err.message || String(err);
      console.warn(`[Lister] couldn't fetch photo ${i + 1} for upload:`, err);
    }
  }
  if (!files.length) return { ok: false, message: `couldn't get them from Lister (${fetchError})` };

  const dataTransfer = new DataTransfer();
  files.forEach((file) => dataTransfer.items.add(file));
  const wasEmpty = !!document.querySelector(SELECTORS.photoEmptyState);
  const accepted = () => !document.querySelector(SELECTORS.photoEmptyState);
  input.files = dataTransfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  input.dispatchEvent(new Event("input", { bubbles: true }));

  if (wasEmpty && !(await waitUntil(accepted, 8000))) {
    // The file input was ignored - try dropping the files onto the photo area instead.
    console.warn("[Lister] file input ignored, trying drag and drop");
    const zone = document.querySelector(SELECTORS.photoDropzone);
    if (zone) {
      for (const type of ["dragenter", "dragover", "drop"]) {
        zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      }
    }
    if (!zone || !(await waitUntil(accepted, 8000))) {
      return { ok: false, message: "Vinted didn't accept them" };
    }
  }

  if (files.length < expected) {
    return { ok: false, message: `only ${files.length} of ${expected} could be fetched (${fetchError})` };
  }
  return { ok: true, message: `${files.length} photo(s)` };
}

async function fillFromPendingListing() {
  const key = "lister_pending_vinted";
  const stored = await chrome.storage.local.get(key);
  const listing = stored[key];
  
  if (!listing) {
    console.error("[Lister] No pending Vinted listing in storage - popup may not have stashed data");
    showBanner("No pending listing found. Try clicking 'Open Vinted & fill draft' again.");
    return;
  }

  console.log("[Lister] fillFromPendingListing started, title:", listing.title);

  // Vinted uses client-side rendering - wait for page to fully hydrate
  if (document.readyState !== "complete") {
    await new Promise(r => window.addEventListener("load", r));
  }
  console.log("[Lister] Page loaded, waiting for form fields...");
  await new Promise(r => setTimeout(r, 2000));

  try {
    const titleEl = await waitForElement(SELECTORS.title, 15000);
    console.log("[Lister] Found title field:", titleEl.tagName, titleEl.name || titleEl.getAttribute("data-testid"));
    setNativeValue(titleEl, listing.title ?? "");
    // React may replace DOM after input events; brief pause then re-query
    await new Promise(r => setTimeout(r, 300));

    const descEl = await waitForElement(SELECTORS.description, 15000);
    console.log("[Lister] Found description field:", descEl.tagName);
    setNativeValue(descEl, listing.description ?? "");
    await new Promise(r => setTimeout(r, 300));

    if (listing.price) {
      try {
        const priceEl = await waitForElement(SELECTORS.price, 10000);
        console.log("[Lister] Found price field:", priceEl.tagName);
        setNativeValue(priceEl, listing.price);
        console.log("[Lister] Price value set to:", priceEl.value);
      } catch {
        console.warn("[Lister] price field not found, skipping");
      }
    } else {
      console.log("[Lister] No price to fill");
    }

    const photos = await uploadPhotos(listing);
    const version = chrome.runtime.getManifest().version;
    if (photos.ok) {
      showBanner(`Lister ${version}: filled the text and ${photos.message}. Check them, then save it yourself.`);
    } else {
      showBanner(
        `Lister ${version}: PHOTOS NOT ADDED - ${photos.message}. Add them by hand, or retry from the popup.`,
        { sticky: true, color: "#c53030" }
      );
    }

    const draftBtn = document.querySelector(SELECTORS.saveDraftButton);
    if (photos.ok && draftBtn && !FORBIDDEN_BUTTON_TEXT.test(draftBtn.textContent || "")) {
      draftBtn.click();
      chrome.runtime.sendMessage({ type: "LISTER_MARK_POSTED", id: listing.id });
      showBanner("Saved as draft on Vinted.");
    } else {
      console.warn("[Lister] Not saving automatically - save the draft yourself");
    }
  } catch (err) {
    // More specific error message to help diagnose
    const missing = [];
    for (const [name, sel] of Object.entries(SELECTORS)) {
      if (name !== "photoInput" && !document.querySelector(sel)) {
        missing.push(name);
      }
    }
    if (missing.length > 0) {
      console.error(`[Lister] Fields not found after timeout: ${missing.join(", ")}`);
      showBanner(`Lister couldn't find fields on Vinted: ${missing.join(", ")}. Selectors may need updating.`);
    } else {
      console.warn("[Lister] Could not fill Vinted form:", err);
      showBanner("Lister couldn't find the Vinted form fields - selectors may need updating.");
    }
  } finally {
    await chrome.storage.local.remove(key);
  }
}

// Wardrobe rotation: when the popup opens the ORIGINAL listing of an item being refreshed,
// say so. This only shows a banner - Lister never clicks Delete; the user does that.
async function showRotationBannerIfOriginal() {
  const match = location.pathname.match(/\/items\/(\d+)/);
  if (!match) return false;
  const stored = await chrome.storage.local.get("lister_rotation_original");
  const original = stored.lister_rotation_original;
  if (!original || original.vintedId !== match[1]) return false;
  showBanner(
    "Lister: this is the ORIGINAL listing being refreshed. Once the new one is live, delete this one " +
      "yourself (item menu > Delete), then tick it off in the Lister popup. Lister will not delete it for you.",
    { sticky: true, color: "#c05621" }
  );
  return true;
}

showRotationBannerIfOriginal().then((isOriginal) => {
  if (!isOriginal) fillFromPendingListing();
});

// --- Scraping the user's own Vinted listings page (for the Vinted<->eBay sync
// feature) - triggered on-demand from the popup, not run automatically. Vinted's
// DOM changes over time; adjust these heuristics if scraping stops finding items.
function scrapeVintedListings() {
  const seen = new Set();
  const items = [];
  
  // First, log the full structure of a sample item to understand Vinted's DOM
  console.log("[Lister] === DOM STRUCTURE DEBUG ===");
  const sampleAnchor = document.querySelector('a[href*="/items/"]');
  if (sampleAnchor) {
    const container = sampleAnchor.closest("li, article, div[data-testid*='item'], div[class*='feed-grid'], div[class*='item-box'], div[class*='closet'], div[class*='grid__item']") ||
                     sampleAnchor.parentElement ||
                     sampleAnchor;
    
    console.log("[Lister] Sample container:", container);
    console.log("[Lister] Container outerHTML (first 2000 chars):", container.outerHTML.substring(0, 2000));
  }
  
  document.querySelectorAll('a[href*="/items/"]').forEach((anchor) => {
    const href = anchor.href;
    if (seen.has(href) || !/\/items\/\d+/.test(href)) return;
    seen.add(href);
    const container =
      anchor.closest("li, article, div[data-testid*='item'], div[class*='feed-grid'], div[class*='item-box'], div[class*='closet'], div[class*='grid__item']") ||
      anchor.parentElement ||
      anchor;
    
    // Debug: Log container structure to understand Vinted's DOM
    console.log(`[Lister] Container type: ${container.tagName}, class: ${container.className}`);
    
    // Check if this is a carousel/grid item with multiple images
    const carousel = container.querySelector('[class*="carousel"], [class*="gallery"], [class*="slider"]');
    
    // Log the full container HTML for debugging (first 3000 chars)
    console.log(`[Lister] Container outerHTML preview:`, container.outerHTML.substring(0, 3000));
    
    let photo_urls = [];
    // Check for embedded JSON data that might contain multiple photos
    let jsonPhotos = [];
    const metaJson = document.querySelector('script[type="application/json"][id*="initial-state"], script[data-ssr]');
    if (metaJson) {
      try {
        const jsonData = JSON.parse(metaJson.textContent);
        console.log(`[Lister] Found embedded JSON for ${href}`, jsonData);
      } catch (e) {
        // No valid JSON
      }
    }
    
    // Also check data attributes on container itself
    if (container.dataset && container.dataset.json) {
      try {
        const jsonData = JSON.parse(container.dataset.json);
        console.log(`[Lister] Container has JSON data:`, jsonData);
        if (jsonData.photos && Array.isArray(jsonData.photos)) {
          jsonPhotos = jsonData.photos.map(p => p.url || p).filter(u => u);
        }
      } catch (e) {
        // No valid JSON
      }
    }
    
    if (carousel) {
      console.log(`[Lister] Found carousel/slider in container for ${href}`);
      // Try to extract all image URLs from carousel items
      const carouselImages = carousel.querySelectorAll('img, [data-image]');
      console.log(`[Lister] Carousel has ${carouselImages.length} image elements`);
      carouselImages.forEach((img, idx) => {
        let url = img.src || img.getAttribute("data-src") || img.getAttribute("data-lazy-src");
        if (url && !photo_urls.includes(url)) {
          url = url.replace(/\.webp(\?.*)?$/, ".jpg$1");
          photo_urls.push(url);
          console.log(`[Lister] Carousel image ${idx}: ${url.substring(0, 60)}...`);
        }
      });
    }
    
    // Collect ALL images in the container (not just img tags - also check for background-image)
    const allImages = Array.from(container.querySelectorAll("img"));
    console.log(`[Lister] Container has ${allImages.length} img elements total`);
    
    for (const img of allImages) {
      // Check multiple attributes that might contain image URLs
      let url = img.src || 
                img.getAttribute("data-src") || 
                img.getAttribute("data-lazy-src") ||
                img.getAttribute("srcset")?.split(",")[0]?.trim().split(" ")[0] ||
                null;
      
      // If srcset exists, get highest resolution
      if (img.srcset && !url) {
        const srcsetEntries = img.srcset.split(",").map(entry => entry.trim());
        url = srcsetEntries.sort((a, b) => {
          const wA = parseInt(a.match(/(\d+)w$/)?.[1] || "0");
          const wB = parseInt(b.match(/(\d+)w$/)?.[1] || "0");
          return wB - wA;
        })[0]?.split(" ")[0] || null;
      }
      
      // Check data attributes for more image URLs
      if (!url) {
        for (const key in img.dataset) {
          const val = img.dataset[key];
          if (val && /https?:\/\/.*\.(jpg|jpeg|png|webp)/i.test(val)) {
            url = val;
            break;
          }
        }
      }
      
      if (url && !photo_urls.includes(url)) {
        // Normalize URL - Vinted uses webp, convert to jpg for consistency
        url = url.replace(/\.webp(\?.*)?$/, ".jpg$1");
        photo_urls.push(url);
        console.log(`[Lister] Found image: ${url.substring(0, 60)}...`);
      }
    }
    
    // Also check for background images in the container
    const bgImages = Array.from(container.querySelectorAll("[style*='background-image'], [data-background*='url']"))
      .map(el => {
        let style = el.getAttribute("style");
        let url = null;
        
        if (style) {
          const match = style.match(/url\(['"]?([^'")]+)['"]?\)/);
          if (match) url = match[1];
        }
        
        // Check data-background attribute
        if (!url) {
          const bgData = el.getAttribute("data-background");
          if (bgData) {
            const match = bgData.match(/url\(['"]?([^'")]+)['"]?\)/);
            if (match) url = match[1];
          }
        }
        
        return url;
      })
      .filter(url => url && !photo_urls.includes(url))
      // Normalize background image URLs
      .map(url => url.replace(/\.webp(\?.*)?$/, ".jpg$1"));
    
    console.log(`[Lister] Background images found:`, bgImages);
    photo_urls.push(...bgImages);
    
    console.log(`[Lister] Total photos found for ${href}: ${photo_urls.length}`);
    
    let title = container.querySelector("img")?.alt || anchor.getAttribute("title") || anchor.getAttribute("aria-label") || "";
    if (!title || title.length < 2) {
      const titleEl = container.querySelector("[data-testid*='title'], [class*='title'], p, span");
      title = titleEl?.textContent?.trim() || anchor.textContent?.trim() || "";
    }
    if (!title) title = "Untitled Vinted item";
    
    let price = null;
    const priceMatch = (container.textContent || "").match(/[£$€]\s?\d+([.,]\d{2})?/);
    if (priceMatch) {
      price = priceMatch[0].replace(/[£$€]\s?/, "");
    } else {
      // Fallback: try to extract from title
      const titlePrice = title.match(/[£$€]\s?\d+([.,]\d{2})?/);
      if (titlePrice) {
        price = titlePrice[0].replace(/[£$€]\s?/, "");
      }
    }
    
    // Pass all photo URLs so the backend can download them all
    items.push({ url: href, title: title.slice(0, 120), price, photo_urls });
  });
  return items;
}

// Scrolls the profile page until no more items load, so a wardrobe scan sees every live item.
async function scrollWardrobeToEnd() {
  const countItems = () =>
    new Set(
      [...document.querySelectorAll('a[href*="/items/"]')]
        .map((a) => a.href.match(/\/items\/(\d+)/)?.[1])
        .filter(Boolean)
    ).size;
  let last = -1;
  let stable = 0;
  for (let i = 0; i < 80 && stable < 3; i++) {
    window.scrollTo(0, document.body.scrollHeight);
    await new Promise((r) => setTimeout(r, 1200));
    const n = countItems();
    stable = n === last ? stable + 1 : 0;
    last = n;
  }
  window.scrollTo(0, 0);
  return last;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "LISTER_SCAN_WARDROBE") {
    scrollWardrobeToEnd()
      .then(() => sendResponse({ items: scrapeVintedListings() }))
      .catch((err) => sendResponse({ items: [], error: String(err) }));
    return true;
  }
  if (message?.type === "LISTER_SCRAPE_VINTED") {
    console.log("[Lister] Received LISTER_SCRAPE_VINTED message");
    const items = scrapeVintedListings();
    console.log(`[Lister] Returning ${items.length} items`, items);
    sendResponse({ items: items });
    return true;
  }
  return false;
});
