(function () {
// Unity consumes a single response. Bound and retry the HTTP transfers underneath it, and keep
// every completed range in IndexedDB so a reload continues instead of downloading everything again.
// The page is served over plain HTTP, where Cache Storage is unavailable but IndexedDB works.
const DB_NAME = "zanthalar-webgl";
const STORE = "ranges";
let dbPromise = null;

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(resolve => {
        try {
            const request = indexedDB.open(DB_NAME, 1);
            request.onupgradeneeded = () => request.result.createObjectStore(STORE);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => resolve(null);
            request.onblocked = () => resolve(null);
        } catch (error) {
            resolve(null);
        }
    });
    return dbPromise;
}

async function idb(mode, action) {
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(STORE, mode);
            const request = action(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(request ? request.result : null);
            tx.onerror = tx.onabort = () => resolve(null);
        } catch (error) {
            resolve(null);
        }
    });
}

const cacheGet = key => idb("readonly", store => store.get(key));
const cachePut = (key, value) => idb("readwrite", store => store.put(value, key));

// Remove ranges kept for older releases of the same file, or, with keepCurrent false,
// everything kept for this file.
function cacheForget(id, keepCurrent) {
    const path = new URL(id).pathname;
    return idb("readwrite", store => {
        const request = store.openCursor();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const owner = String(cursor.key).split("|")[0];
            let ownerPath = null;
            try { ownerPath = new URL(owner).pathname; } catch (error) { }
            if (ownerPath === path && (!keepCurrent || owner !== id)) cursor.delete();
            cursor.continue();
        };
        return null;
    });
}

// Download status under Unity's bar, so a slow connection does not look like a frozen page.
const progress = { total: 0, done: 0, cached: 0, files: new Set(), timer: null };

function showProgress() {
    const bar = document.querySelector("#unity-loading-bar");
    if (!bar) return;
    let label = document.querySelector("#zanthalar-download-status");
    if (!label) {
        label = document.createElement("div");
        label.id = "zanthalar-download-status";
        label.style.cssText = "position:absolute;top:100%;left:50%;transform:translateX(-50%);margin-top:10px;color:#d8c89a;" +
            "font:14px/1.4 Georgia,serif;text-shadow:0 1px 2px #000;white-space:nowrap";
        bar.appendChild(label);
    }
    const mb = value => (value / 1048576).toFixed(1);
    label.textContent = progress.total
        ? "Downloading game files: " + mb(progress.done) + " / " + mb(progress.total) + " MB" +
          (progress.cached ? " (" + mb(progress.cached) + " MB saved from an earlier visit)" : "")
        : "Connecting to the game server...";
    if (!progress.timer) {
        progress.timer = setInterval(() => {
            if (getComputedStyle(bar).display === "none") {
                label.remove();
                clearInterval(progress.timer);
            }
        }, 1000);
    }
}

function trackFile(id, fileLength) {
    if (progress.files.has(id)) return;
    progress.files.add(id);
    progress.total += fileLength;
    showProgress();
}

function trackBytes(count, fromCache) {
    progress.done += count;
    if (fromCache) progress.cached += count;
    showProgress();
}

async function fetchInRanges(url, options, chunkSize) {
    const concurrency = 6;
    const id = new URL(url, window.location.href).href;
    showProgress();

    async function readRange(start, end, expected) {
        for (let attempt = 0; ; attempt++) {
            const headers = new Headers(options.headers);
            headers.set("Range", "bytes=" + start + "-" + end);
            if (expected) headers.set("If-Range", expected.etag);
            // Give up on a range only when nothing arrives, not merely because the link is slow.
            const stall = new AbortController();
            let stallTimer = 0;
            const alive = () => {
                clearTimeout(stallTimer);
                stallTimer = setTimeout(() => stall.abort(), 45000);
            };
            alive();
            const signal = options.signal ? AbortSignal.any([stall.signal, options.signal]) : stall.signal;
            let counted = 0;
            try {
                const response = await fetch(url, { ...options, headers, cache: "no-store", signal });
                if (!expected && response.status === 200) return { response };

                const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
                const fileLength = range && Number(range[3]);
                const etag = response.headers.get("ETag");
                if (expected && (response.status === 200 || (etag && etag !== expected.etag))) {
                    // If-Range failed: the server now has different bytes for this file.
                    await response.body?.cancel();
                    await cacheForget(id, false);
                    throw Object.assign(new Error("The game was updated while loading. Reload the page."),
                        { fatal: true });
                }
                if (response.status !== 206 || !range || !etag || etag.startsWith("W/") ||
                    response.headers.get("Content-Encoding") || Number(range[1]) !== start ||
                    Number(range[2]) !== Math.min(end, fileLength - 1) ||
                    !Number.isSafeInteger(fileLength) || fileLength <= start ||
                    (expected && fileLength !== expected.fileLength)) {
                    await response.body?.cancel();
                    throw new Error("Unexpected WebGL asset range for byte " + start);
                }

                trackFile(id, fileLength);
                const bytes = new Uint8Array(Number(range[2]) - start + 1);
                const reader = response.body.getReader();
                for (;;) {
                    alive();
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (counted + value.length > bytes.length) throw new Error("Oversized WebGL asset range");
                    bytes.set(value, counted);
                    counted += value.length;
                    trackBytes(value.length, false);
                }
                if (counted !== bytes.length) {
                    throw new Error("Incomplete WebGL asset range for byte " + start);
                }
                return { bytes, fileLength, etag };
            } catch (error) {
                trackBytes(-counted, false);
                if (error.fatal || attempt === 5 || options.signal?.aborted) throw error;
                await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
            } finally {
                clearTimeout(stallTimer);
            }
        }
    }

    async function readChunk(start, meta) {
        const end = Math.min(start + chunkSize, meta.fileLength) - 1;
        const kept = await cacheGet(id + "|" + start);
        if (kept instanceof Uint8Array && kept.length === end - start + 1) {
            trackBytes(kept.length, true);
            return kept;
        }
        const fetched = await readRange(start, end, meta);
        await cachePut(id + "|" + start, fetched.bytes);
        return fetched.bytes;
    }

    let meta = await cacheGet(id + "|meta");
    let firstBytes;
    if (!meta || meta.chunkSize !== chunkSize || !Number.isSafeInteger(meta.fileLength) || !meta.etag) {
        await cacheForget(id, false);
        const first = await readRange(0, chunkSize - 1);
        if (first.response) return first.response;
        meta = { fileLength: first.fileLength, etag: first.etag, chunkSize };
        await cachePut(id + "|0", first.bytes);
        await cachePut(id + "|meta", meta);
        firstBytes = first.bytes;
    } else {
        trackFile(id, meta.fileLength);
        firstBytes = await readChunk(0, meta);
    }
    cacheForget(id, true);

    let next = chunkSize;
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(firstBytes);
            if (next >= meta.fileLength) controller.close();
        },
        async pull(controller) {
            try {
                const downloads = [];
                while (downloads.length < concurrency && next < meta.fileLength) {
                    downloads.push(readChunk(next, meta));
                    next += chunkSize;
                }
                for (const chunk of await Promise.all(downloads)) controller.enqueue(chunk);
                if (next >= meta.fileLength) controller.close();
            } catch (error) {
                controller.error(error);
            }
        },
    });
    return new Response(stream, {
        headers: {
            "Content-Length": String(meta.fileLength),
            "Content-Type": "application/octet-stream",
        },
    });
}

window.zanthalarFetchData = (url, options) => fetchInRanges(url, options, 256 * 1024);

window.zanthalarFetchWasm = async function (url, options) {
    if (typeof DecompressionStream !== "function") return fetch(url, options);
    const packedUrl = new URL(url, window.location.href);
    packedUrl.pathname += ".pack";
    const packed = await fetchInRanges(packedUrl.href, options, 256 * 1024);
    return new Response(packed.body.pipeThrough(new DecompressionStream("gzip")), {
        headers: { "Content-Type": "application/wasm" },
    });
};
})();
